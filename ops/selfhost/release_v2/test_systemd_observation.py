import os
import socket
import unittest
from pathlib import Path
from unittest.mock import patch
import systemd_observation as module
from systemd_observation import Release, Unknown, observe, PROPERTIES

R = Release("a"*40, 3005)

class Host:
    def __init__(self):
        self.state = dict(Id=R.unit,LoadState="loaded",ActiveState="active",
                          SubState="running",MainPID="100",ControlGroup=R.cgroup,
                          WorkingDirectory=str(R.cwd),FragmentPath="/etc/systemd/system/"+R.unit,
                          User="entryapp",KillMode="control-group",InvocationID="a"*32,Job="")
        self.lines = ["LISTEN 0 511 127.0.0.1:3005 0.0.0.0:* users:((\"next-server\",pid=101,fd=21)) ino:12345"]
        self.valid_pids = {100,101}
        self.empty = False
        self.calls = 0
    def run(self,args):
        self.calls+=1
        if args[0]=="/usr/bin/systemctl":
            return "\n".join(f"{k}={self.state[k]}" for k in PROPERTIES)
        if args[0]=="/usr/bin/ss":
            return "\n".join(self.lines)
        raise AssertionError("unexpected command")
    def obs(self):
        return observe(R,run=self.run,marker_check=lambda r:None,
                       process_check=lambda p,r:(p,1,2,3,4) if p in self.valid_pids else None,
                       empty_check=lambda r:self.empty,socket_check=lambda o:o==(101,21,12345))
    def stopped(self):
        self.state.update(ActiveState="inactive",SubState="dead",MainPID="0",ControlGroup="")
        self.lines=[]
        self.empty=True

class Test(unittest.TestCase):
    def test_serving_real_child_listener_layout(self):
        h=Host()
        r=h.obs()
        self.assertEqual(r["state"],"unit-local-listener-present")
        self.assertEqual(r["listener_pids"],[101])

    def test_stopped(self):
        h=Host();h.stopped()
        self.assertEqual(h.obs()["state"],"stopped-local")
    def test_stopped_with_queued_job_is_unknown(self):
        h=Host();h.stopped();h.state["Job"]="123"
        with self.assertRaises(Unknown): h.obs()
    def test_stopped_with_listener_or_descendants_is_unknown(self):
        h=Host();h.stopped();h.empty=False
        with self.assertRaises(Unknown): h.obs()
        h.empty=True;h.lines=["LISTEN 0 511 127.0.0.1:3005 0.0.0.0:* users:((\"other\",pid=99,fd=21)) ino:12345"]
        with self.assertRaises(Unknown): h.obs()
    def test_wrong_release_or_runtime_user_is_unknown(self):
        for field,value in ("WorkingDirectory","/tmp/other"),("ControlGroup","/system.slice/other"),("User","root"):
            h=Host();h.state[field]=value
            with self.subTest(field=field),self.assertRaises(Unknown):h.obs()
    def test_wrong_pid_or_wildcard_or_hidden_pid_is_unknown(self):
        for line in (
            "LISTEN 0 511 127.0.0.1:3005 0.0.0.0:* users:((\"unknown\",pid=99,fd=21)) ino:12345",
            "LISTEN 0 511 0.0.0.0:3005 0.0.0.0:* users:((\"next\",pid=101,fd=21)) ino:12345",
            "LISTEN 0 511 127.0.0.1:3005 0.0.0.0:*",
        ):
            h=Host();h.lines=[line]
            with self.subTest(line=line),self.assertRaises(Unknown):h.obs()
    def test_race_main_pid(self):
        h=Host();original=h.run
        def run(args):
            if h.calls==2:
                h.state["MainPID"]="102"
            return original(args)
        h.run=run
        with self.assertRaises(Unknown):h.obs()
    def test_real_socket_inode_on_own_process(self):
        with socket.socket() as sock:
            sock.bind(("127.0.0.1",0))
            sock.listen()
            fd=sock.fileno()
            inode=int(os.readlink(f"/proc/{os.getpid()}/fd/{fd}")[8:-1])
            self.assertTrue(module.socket_owned((os.getpid(),fd,inode)))
            self.assertFalse(module.socket_owned((os.getpid(),fd,inode+1)))

    def test_wrong_invocation_and_inode(self):
        h=Host();h.state["InvocationID"]=""
        with self.assertRaises(Unknown): h.obs()
        h=Host();h.lines=[h.lines[0].replace("ino:12345","ino:12346")]
        with self.assertRaises(Unknown): h.obs()

    def test_cgroup_recheck_and_process_recheck(self):
        h=Host();h.stopped()
        reads=iter([True,False])
        with self.assertRaises(Unknown):
            observe(R,run=h.run,marker_check=lambda r:None,empty_check=lambda r:next(reads))
        h=Host();seen={}
        def process(pid,release):
            n=seen.setdefault(pid,0)+1
            seen[pid]=n
            return (pid,n,2,3,4)
        with self.assertRaises(Unknown):
            observe(R,run=h.run,marker_check=lambda r:None,process_check=process,
                    socket_check=lambda o:True)

    def test_binding_input(self):
        for sha,port in (("a"*7,3005),("a"*40,True),("a"*40,80),("z"*40,3005)):
            with self.assertRaises(ValueError):Release(sha,port)
