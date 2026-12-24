import ctypes
from ctypes import wintypes
import os
from pathlib import Path
import subprocess
import sys
import unittest
from stop_audit_tree import descendants


class AuditShutdown(unittest.TestCase):
    def test_selects_only_descendants_in_child_first_order(self):
        self.assertEqual(descendants(10,{10:1,11:10,12:11,22:20}),[12,11,10])
        self.assertEqual(descendants(10,{10:12,11:10,12:11}),[12,11,10])

    @unittest.skipUnless(os.name=='nt','Native Windows process contract')
    def test_stops_owned_tree_and_preserves_separate_sentinel(self):
        flags=subprocess.CREATE_NO_WINDOW
        sentinel=subprocess.Popen([sys.executable,'-c','import time; time.sleep(120)'],creationflags=flags)
        root=subprocess.Popen([sys.executable,'-u','-c',
            "import subprocess,sys,time; p=subprocess.Popen([sys.executable,'-c','import time; time.sleep(120)']); print(p.pid,flush=True); time.sleep(120)"],stdout=subprocess.PIPE,text=True,creationflags=flags)
        k=ctypes.WinDLL('kernel32');k.OpenProcess.restype=wintypes.HANDLE
        k.GetExitCodeProcess.argtypes=[wintypes.HANDLE,ctypes.POINTER(wintypes.DWORD)]
        k.TerminateProcess.argtypes=[wintypes.HANDLE,wintypes.UINT];k.CloseHandle.argtypes=[wintypes.HANDLE]
        handle=None
        try:
            child=int(root.stdout.readline());handle=k.OpenProcess(0x1001,False,child)
            result=subprocess.run([sys.executable,str(Path(__file__).with_name('stop_audit_tree.py')),str(root.pid)],capture_output=True,text=True,timeout=10,creationflags=flags)
            self.assertEqual(result.returncode,0,result.stderr);root.wait(timeout=5)
            code=wintypes.DWORD();self.assertTrue(k.GetExitCodeProcess(handle,ctypes.byref(code)))
            self.assertNotEqual(code.value,259);self.assertIsNone(sentinel.poll())
        finally:
            if root.poll() is None:root.kill()
            if handle:k.TerminateProcess(handle,1);k.CloseHandle(handle)
            root.wait(timeout=5);root.stdout.close();sentinel.kill();sentinel.wait(timeout=5)


if __name__=='__main__':unittest.main()
