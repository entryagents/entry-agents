import unittest
from systemd_observation import Release, Unknown, observe, PROPERTIES

R = Release("a"*40, 3005)

class Host:
    def __init__(self):
        self.state = dict(Id=R.unit,LoadState="loaded",ActiveState="active",
                          SubState="running",MainPID="100",ControlGroup=R.cgroup,
                          WorkingDirectory=str(R.cwd),FragmentPath="/etc/systemd/system/"+R.unit,
                          User="entryapp",KillMode="control-group")
        self.lines = ["LISTEN 0 511 127.0.0.1:3005 0.0.0.0:* users:((\"next-server\",pid=101,fd=21))"]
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
                       process_check=lambda p,r:p in self.valid_pids,
                       empty_check=lambda r:self.empty)
    def stopped(self):
        self.state.update(ActiveState="inactive",SubState="dead",MainPID="0",ControlGroup="")
        self.lines=[]
        self.empty=True

class Test(unittest.TestCase):
    def test_serving_real_child_listener_layout(self):
        h=Host()
        r=h.obs()
        self.assertEqual(r["state"],"serving-local")
        self.assertEqual(r["listener_pids"],[101])

    def test_stopped(self):
        h=Host();h.stopped()
        self.assertEqual(h.obs()["state"],"stopped-local")
    def test_stopped_with_listener_or_descendants_is_unknown(self):
        h=Host();h.stopped();h.empty=False
        with self.assertRaises(Unknown): h.obs()
        h.empty=True;h.lines=["LISTEN 0 511 127.0.0.1:3005 0.0.0.0:* users:((\"other\",pid=99,fd=21))"]
        with self.assertRaises(Unknown): h.obs()
    def test_wrong_release_or_runtime_user_is_unknown(self):
        for field,value in ("WorkingDirectory","/tmp/other"),("ControlGroup","/system.slice/other"),("User","root"):
            h=Host();h.state[field]=value
            with self.subTest(field=field),self.assertRaises(Unknown):h.obs()
    def test_wrong_pid_or_wildcard_or_hidden_pid_is_unknown(self):
        for line in (
            "LISTEN 0 511 127.0.0.1:3005 0.0.0.0:* users:((\"unknown\",pid=99,fd=21))",
            "LISTEN 0 511 0.0.0.0:3005 0.0.0.0:* users:((\"next\",pid=101,fd=21))",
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
    def test_binding_input(self):
        for sha,port in (("a"*7,3005),("a"*40,True),("a"*40,80),("z"*40,3005)):
            with self.assertRaises(ValueError):Release(sha,port)
