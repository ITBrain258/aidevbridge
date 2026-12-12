# The process tree without WMI: CreateToolhelp32Snapshot through Add-Type.
# Finds the children of a pane's process, as the PPid lookup would.
import sys, os, json, time
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import harness as h
NS = h.NS

CS = ("using System;using System.Runtime.InteropServices;using System.Collections.Generic;"
      "public static class TH{[StructLayout(LayoutKind.Sequential,CharSet=CharSet.Unicode)]"
      "public struct PE{public uint dwSize;public uint cntUsage;public uint pid;public IntPtr heap;"
      "public uint mod;public uint threads;public uint ppid;public int prio;public uint flags;"
      "[MarshalAs(UnmanagedType.ByValTStr,SizeConst=260)]public string exe;}"
      "[DllImport(\"kernel32.dll\")]static extern IntPtr CreateToolhelp32Snapshot(uint f,uint p);"
      "[DllImport(\"kernel32.dll\",CharSet=CharSet.Unicode)]static extern bool Process32FirstW(IntPtr h,ref PE e);"
      "[DllImport(\"kernel32.dll\",CharSet=CharSet.Unicode)]static extern bool Process32NextW(IntPtr h,ref PE e);"
      "[DllImport(\"kernel32.dll\")]static extern bool CloseHandle(IntPtr h);"
      "public static List<string> All(){var r=new List<string>();IntPtr h=CreateToolhelp32Snapshot(2,0);"
      "var e=new PE();e.dwSize=(uint)Marshal.SizeOf(typeof(PE));"
      "if(Process32FirstW(h,ref e)){do{r.Add(e.pid+\"|\"+e.ppid+\"|\"+e.exe);}while(Process32NextW(h,ref e));}"
      "CloseHandle(h);return r;}}")


def q(line):
    code, out, err, _ = h.ssh(line)
    return code, out.decode("utf-8", "replace").strip(), err.decode("utf-8", "replace").strip()[:200]


q(f"psmux -L {NS} kill-session -t =th1")
q(f"psmux -L {NS} new-session -d -s th1 -x 120 -y 30")
pane = q(f'psmux -L {NS} display-message -p -t =th1 "#{{pane_pid}}"')[1]
q(f'psmux -L {NS} send-keys -t =th1 "ping -n 40 127.0.0.1" Enter')
time.sleep(3)
script = ("$ProgressPreference='SilentlyContinue';$sw=[Diagnostics.Stopwatch]::StartNew();"
          f"Add-Type -TypeDefinition {h.ps_quote(CS)};$c=$sw.ElapsedMilliseconds;$sw.Restart();"
          "$rows=[TH]::All();$t=$sw.ElapsedMilliseconds;$sw.Restart();$rows=[TH]::All();$t2=$sw.ElapsedMilliseconds;"
          "\"compile_ms=$c first_snapshot_ms=$t second_snapshot_ms=$t2 count=$($rows.Count)\";"
          "$all=@(foreach($r in $rows){$f=$r.Split('|');,@([int]$f[0],[int]$f[1],$f[2])});"
          f"$root={int(pane or 0)};"
          "foreach($k in @($all|Where-Object{$_[1] -eq $root})){\"child $($k[0]) $($k[2])\";"
          "foreach($g in @($all|Where-Object{$_[1] -eq $k[0]})){\"  grandchild $($g[0]) $($g[2])\"}}")
print(json.dumps({"script_chars": len(script)}), flush=True)
code, out, err, took = h.ssh(h.ps_line(script))
print(json.dumps({"pane_pid": pane, "exit": code, "took_s": round(took, 3),
                  "out": out.decode("utf-8", "replace").strip().splitlines(),
                  "err": err.decode("utf-8", "replace").strip()[:300]}), flush=True)
q(f"psmux -L {NS} send-keys -t =th1 C-c")
print(json.dumps({"kill-session th1": q(f"psmux -L {NS} kill-session -t =th1")[0]}), flush=True)
