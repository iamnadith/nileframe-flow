"""Stop only a caller-owned Windows process tree, without WMI/taskkill."""
import ctypes
from ctypes import wintypes as w
import json
import os
import sys


def descendants(root, parents):
    result=[];seen={root}
    def visit(pid):
        for child,parent in parents.items():
            if parent==pid and child not in seen:
                seen.add(child);result.append(child);visit(child)
    visit(root)
    return list(reversed(result))+[root]


def stop(root, expected_creation=None):
    if root<=0 or root==os.getpid():raise ValueError('Invalid audit PID')
    k=ctypes.WinDLL('kernel32',use_last_error=True)
    k.OpenProcess.restype=w.HANDLE;k.CreateToolhelp32Snapshot.restype=w.HANDLE
    k.CloseHandle.argtypes=[w.HANDLE];k.TerminateProcess.argtypes=[w.HANDLE,w.UINT]
    k.GetProcessTimes.argtypes=[w.HANDLE,*[ctypes.POINTER(ctypes.c_ulonglong)]*4]
    def created(handle):
        values=[ctypes.c_ulonglong() for _ in range(4)]
        if not k.GetProcessTimes(handle,*[ctypes.byref(v) for v in values]):return None
        return values[0].value
    handle=k.OpenProcess(0x1001,False,root)
    if not handle:return []
    held=[handle]
    try:
        born=created(handle)
        if born is None or expected_creation is not None and born!=expected_creation:raise ValueError('Audit process identity changed')
        class Entry(ctypes.Structure):
            _fields_=[('size',w.DWORD),('usage',w.DWORD),('pid',w.DWORD),('heap',ctypes.c_size_t),('module',w.DWORD),('threads',w.DWORD),('parent',w.DWORD),('priority',w.LONG),('flags',w.DWORD),('exe',w.WCHAR*260)]
        snapshot=k.CreateToolhelp32Snapshot(2,0)
        if snapshot==w.HANDLE(-1).value:raise OSError('Cannot inspect audit children')
        parents={}
        try:
            entry=Entry();entry.size=ctypes.sizeof(entry)
            k.Process32FirstW.argtypes=[w.HANDLE,ctypes.POINTER(Entry)];k.Process32NextW.argtypes=k.Process32FirstW.argtypes
            ok=k.Process32FirstW(snapshot,ctypes.byref(entry))
            while ok:
                parents[entry.pid]=entry.parent;ok=k.Process32NextW(snapshot,ctypes.byref(entry))
        finally:k.CloseHandle(snapshot)
        excluded=set();pid=os.getpid()
        while pid and pid!=root and pid not in excluded:
            excluded.add(pid);pid=parents.get(pid,0)
        targets=[]
        for pid in descendants(root,parents):
            if pid in excluded:continue
            target=handle if pid==root else k.OpenProcess(0x1001,False,pid)
            if not target:continue
            if target!=handle:held.append(target)
            when=created(target)
            if when is not None and when>=born:targets.append((pid,target))
        stopped=[]
        for pid,target in targets:
            if k.TerminateProcess(target,1):stopped.append(pid)
        return stopped
    finally:
        for target in held:k.CloseHandle(target)


if __name__=='__main__':
    print(json.dumps({'stopped':stop(int(sys.argv[1]),int(sys.argv[2]) if len(sys.argv)>2 else None)}))
