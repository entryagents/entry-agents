"""Disposable loopback processes on a single port; no provider or production data."""
import hashlib
import http.client
from pathlib import Path
import selectors
import socket
import subprocess
import sys
import tempfile
import unittest

from release_supervisor import Intent, Journal, Observation, Receipt, Refused, Supervisor
from test_release_supervisor import FakeHost

INTENT = Intent("same-host-fixture", "1"*40, "2"*40, "3"*64)
SERVICE = """
import http.server,sys
class Handler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200)
        self.end_headers()
        self.wfile.write(sys.argv[1].encode())
    def log_message(self,*args):
        pass
class Server(http.server.HTTPServer):
    allow_reuse_address=True
with Server(('127.0.0.1',int(sys.argv[2])), Handler) as server:
    print(server.server_port,flush=True)
    server.serve_forever()
"""

class Host(FakeHost):
    def __init__(self):
        super().__init__()
        self.processes = []
        self.blocker = None
        try:
            self.old, self.port = self.launch(INTENT.previous, 0)
            self.retained, self.retained_port = self.launch("retained-workflow", 0)
        except BaseException:
            self.close()
            raise
        self.new = None
        self.fenced = False
        self.crash_after_stop = False
        self.crash_after_retained_stop = False
        self.lose_retained_stop_ack = False
        self.lose_start_ack = False
        self.block_bind = False
        self.late_unresolved = False
        self.saved_prompts = ("saved-1", "saved-2", "saved-3")

    def launch(self, identity, port):
        proc = subprocess.Popen([sys.executable, "-c", SERVICE, identity, str(port)],
                                stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        self.processes.append(proc)
        with selectors.DefaultSelector() as sel:
            sel.register(proc.stdout, selectors.EVENT_READ)
            if not sel.select(3):
                raise RuntimeError("fixture startup timed out")
            line = proc.stdout.readline()
        if not line:
            proc.wait(timeout=3)
            raise RuntimeError("fixture failed to bind")
        proc.stdout.close()
        return proc, int(line)

    @staticmethod
    def health(port):
        c = http.client.HTTPConnection("127.0.0.1",port,timeout=.25)
        try:
            c.request("GET","/")
            r=c.getresponse()
            return r.read(128).decode() if r.status==200 else None
        except (OSError,http.client.HTTPException):
            return None
        finally:
            c.close()

    @staticmethod
    def listener_absent(port):
        try:
            with socket.create_connection(("127.0.0.1",port), timeout=.25):
                return False
        except ConnectionRefusedError:
            return True
        except OSError:
            return False

    def close(self):
        if self.blocker is not None:
            self.blocker.close()
        for proc in reversed(self.processes):
            if proc.poll() is None:
                proc.terminate()
                try:
                    proc.wait(timeout=3)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait(timeout=3)
            if proc.stdout is not None:
                proc.stdout.close()

    def legacy_absent(self):
        return (self.fenced and self.old.poll() is not None
                and self.retained.poll() is not None
                and self.listener_absent(self.port)
                and self.listener_absent(self.retained_port))

    def verify_authority(self, intent, generation, step):
        super().verify_authority(intent, generation, step)
        if (step in ("verify_legacy_disposition", "verify_backup", "migrate")
                and not self.legacy_absent()):
            raise Refused("fixture writer exclusion not held")
        if (step in ("verify_backup", "migrate")
                and self.late_unresolved):
            raise Refused("fixture durable disposition unresolved")

    def apply(self, intent, generation, step):
        if step == "close_admission":
            self.fenced = True
        if step in ("stop_predecessor_web", "stop_retained_writers",
                     "verify_legacy_disposition", "verify_backup", "migrate",
                     "start_candidate", "verify_candidate", "verify_public"):
            if not self.fenced:
                raise RuntimeError("fixture admission not fenced")
        if step == "stop_predecessor_web":
            self.calls.append(step)
            if self.old.poll() is not None or self.health(self.port) != intent.previous:
                raise RuntimeError("wrong predecessor")
            self.old.terminate()
            self.old.wait(timeout=3)
            if self.crash_after_stop:
                raise KeyboardInterrupt()
            return
        if step == "stop_retained_writers":
            self.calls.append(step)
            if (self.old.poll() is None or self.retained.poll() is not None
                    or self.health(self.retained_port) != "retained-workflow"):
                raise RuntimeError("wrong retained producer")
            self.retained.terminate()
            self.retained.wait(timeout=3)
            if self.crash_after_retained_stop:
                raise KeyboardInterrupt()
            if self.lose_retained_stop_ack:
                raise RuntimeError("fixture retained stop acknowledgement lost")
            return
        if step == "start_candidate":
            self.calls.append(step)
            if not self.legacy_absent() or self.late_unresolved:
                raise RuntimeError("legacy writer or disposition unverified")
            if self.block_bind:
                self.blocker = socket.socket()
                self.blocker.setsockopt(socket.SOL_SOCKET,socket.SO_REUSEADDR,1)
                self.blocker.bind(("127.0.0.1",self.port))
                self.blocker.listen()
            self.new, _ = self.launch(intent.target,self.port)
            if self.lose_start_ack:
                raise RuntimeError("fixture start acknowledgement lost")
            return
        if step == "reopen_admission":
            if self.new is None or self.new.poll() is not None or self.health(self.port)!=intent.target:
                raise RuntimeError("candidate is not serving")
            self.fenced = False
        super().apply(intent,generation,step)

    def observe(self, intent, generation, step):
        if step == "stop_predecessor_web":
            complete = self.fenced and self.old.poll() is not None and self.listener_absent(self.port)
        elif step == "stop_retained_writers":
            complete = self.legacy_absent()
        elif step in ("verify_legacy_disposition", "verify_backup"):
            complete = (self.legacy_absent() and not self.late_unresolved
                        and (intent, generation, step) in self.actual)
        elif step in ("start_candidate","verify_candidate","verify_public","reopen_admission"):
            complete = (self.new is not None and self.new.poll() is None
                        and self.health(self.port)==intent.target
                        and (not self.fenced if step=="reopen_admission" else self.fenced))
        else:
            return super().observe(intent,generation,step)
        return Receipt(intent,generation,step,Observation.COMPLETE if complete else Observation.UNKNOWN,
                       hashlib.sha256((step+":"+str(self.port)).encode()).hexdigest())

class ListenerTests(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.host=Host()
        self.addCleanup(self.host.close)
        self.j=Journal(Path(self.temp.name))
        self.supervisor=Supervisor(self.j,self.host)

    def test_interruption_after_old_web_stops_resume_and_lost_start_ack(self):
        h=self.host
        self.assertEqual(h.health(h.port),INTENT.previous)
        h.crash_after_stop = True
        with self.assertRaises(KeyboardInterrupt):
            self.supervisor.run(INTENT)
        self.assertEqual(self.j.read()["pending"],"stop_predecessor_web")
        self.assertIsNone(h.health(h.port))
        self.assertTrue(h.fenced)
        self.assertIsNone(h.retained.poll())
        self.assertEqual(h.health(h.retained_port),"retained-workflow")
        h.lose_start_ack=True
        self.assertEqual(self.supervisor.run(INTENT),"confirmed")
        self.assertEqual(h.health(h.port),INTENT.target)
        self.assertEqual(h.calls.count("stop_predecessor_web"),1)
        self.assertEqual(h.calls.count("stop_retained_writers"),1)
        self.assertEqual(h.calls.count("start_candidate"),1)
        self.assertIsNotNone(h.retained.poll())
        self.assertTrue(h.listener_absent(h.retained_port))
        self.assertFalse(h.fenced)

    def test_failed_stop_leaves_predecessor_serving_and_blocks_migration(self):
        h=self.host
        original=h.apply
        def failed_stop(intent,generation,step):
            if step=="stop_predecessor_web":
                h.calls.append(step)
                raise RuntimeError("fixture stop unavailable")
            original(intent,generation,step)
        h.apply=failed_stop
        with self.assertRaisesRegex(Refused,"phase not confirmed"):
            self.supervisor.run(INTENT)
        self.assertEqual(self.j.read()["pending"],"stop_predecessor_web")
        self.assertEqual(h.health(h.port),INTENT.previous)
        self.assertTrue(h.fenced)
        self.assertNotIn("migrate",h.calls)
        self.assertNotIn("start_candidate",h.calls)
        self.assertNotIn("reopen_admission",h.calls)
    
    def test_failed_bind_prohibits_reopen_and_replay(self):
        h=self.host
        h.block_bind=True
        with self.assertRaisesRegex(Refused,"phase not confirmed"):
            self.supervisor.run(INTENT)
        self.assertEqual(self.j.read()["pending"],"start_candidate")
        self.assertTrue(h.fenced)
        self.assertNotIn("reopen_admission", h.calls)
        h.blocker.close()
        h.blocker=None
        with self.assertRaisesRegex(Refused,"no replay"):
            self.supervisor.run(INTENT)
        self.assertEqual(h.calls.count("start_candidate"),1)
        self.assertTrue(h.listener_absent(h.retained_port))

    def test_failed_retained_stop_blocks_disposition_backup_and_migration(self):
        h = self.host
        original = h.apply
        def failed_stop(intent, generation, step):
            if step == "stop_retained_writers":
                h.calls.append(step)
                raise RuntimeError("fixture retained stop unavailable")
            original(intent, generation, step)
        h.apply = failed_stop
        with self.assertRaisesRegex(Refused, "no replay"):
            self.supervisor.run(INTENT)
        self.assertEqual(self.j.read()["pending"], "stop_retained_writers")
        self.assertEqual(h.health(h.retained_port), "retained-workflow")
        for step in ("verify_legacy_disposition", "verify_backup", "migrate"):
            self.assertNotIn(step, h.calls)

    def test_retained_stop_crash_resume_never_replays(self):
        h = self.host
        h.crash_after_retained_stop = True
        with self.assertRaises(KeyboardInterrupt):
            self.supervisor.run(INTENT)
        self.assertEqual(self.j.read()["pending"], "stop_retained_writers")
        self.assertTrue(h.legacy_absent())
        h.crash_after_retained_stop = False
        self.assertEqual(self.supervisor.run(INTENT), "confirmed")
        self.assertEqual(h.calls.count("stop_retained_writers"), 1)

    def test_retained_stop_lost_response_independently_confirmed(self):
        h = self.host
        h.lose_retained_stop_ack = True
        self.assertEqual(self.supervisor.run(INTENT), "confirmed")
        self.assertEqual(h.calls.count("stop_retained_writers"), 1)
        self.assertTrue(h.listener_absent(h.retained_port))
        self.assertEqual(h.saved_prompts, ("saved-1", "saved-2", "saved-3"))

    def test_late_durable_work_refuses_backup_after_all_legacy_stops(self):
        h = self.host
        h.late_unresolved = True
        saved = h.saved_prompts
        with self.assertRaisesRegex(Refused, "no replay"):
            self.supervisor.run(INTENT)
        self.assertEqual(self.j.read()["pending"], "verify_legacy_disposition")
        self.assertTrue(h.legacy_absent())
        self.assertTrue(h.late_unresolved)
        self.assertEqual(h.saved_prompts, saved)
        before = h.calls.copy()
        with self.assertRaisesRegex(Refused, "no replay"):
            self.supervisor.run(INTENT)
        self.assertEqual(h.calls, before)
        for step in ("verify_backup", "migrate", "start_candidate", "reopen_admission"):
            self.assertNotIn(step, h.calls)

    def test_writer_reactivation_after_backup_refuses_migration(self):
        h = self.host
        original = h.verify_authority
        def reactivate(intent, generation, step):
            if step == "migrate":
                h.retained, _ = h.launch("retained-workflow", h.retained_port)
            original(intent, generation, step)
        h.verify_authority = reactivate
        with self.assertRaisesRegex(Refused, "writer exclusion"):
            self.supervisor.run(INTENT)
        self.assertIsNone(self.j.read()["pending"])
        self.assertEqual(self.j.read()["confirmed"][-1]["step"], "verify_backup")
        self.assertNotIn("migrate", h.calls)
        self.assertEqual(h.health(h.retained_port), "retained-workflow")
        self.assertTrue(h.fenced)

if __name__=="__main__":
    unittest.main()
