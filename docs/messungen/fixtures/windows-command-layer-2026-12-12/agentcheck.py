# The agent of a pane without WMI, as the logged-in account: Toolhelp for pid,
# parent pid and file name, QueryFullProcessImageNameW for the full path and
# NtQueryInformationProcess (class 60) for the command line.
# Usage: python agentcheck.py claude|ping
import sys, os, json, time
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import harness as h
NS = h.NS
PROG = sys.argv[1] if len(sys.argv) > 1 else "ping"

CS = ("using System;using System.Runtime.InteropServices;using System.Collections.Generic;using System.Text;"
      "public static class TH3{[StructLayout(LayoutKind.Sequential,CharSet=CharSet.Unicode)]"
      "public struct PE{public uint dwSize;public uint cntUsage;public uint pid;public IntPtr heap;"
      "public uint mod;public uint threads;public uint ppid;public int prio;public uint flags;"
      "[MarshalAs(UnmanagedType.ByValTStr,SizeConst=260)]public string exe;}"
      "[DllImport(\"kernel32.dll\")]static extern IntPtr CreateToolhelp32Snapshot(uint f,uint p);"
      "[DllImport(\"kernel32.dll\",CharSet=CharSet.Unicode)]static extern bool Process32FirstW(IntPtr h,ref PE e);"
      "[DllImport(\"kernel32.dll\",CharSet=CharSet.Unicode)]static extern bool Process32NextW(IntPtr h,ref PE e);"
      "[DllImport(\"kernel32.dll\")]static extern bool CloseHandle(IntPtr h);"
      "[DllImport(\"kernel32.dll\",SetLastError=true)]static extern IntPtr OpenProcess(uint a,bool i,uint p);"
      "[DllImport(\"kernel32.dll\",CharSet=CharSet.Unicode,SetLastError=true)]static extern bool QueryFullProcessImageNameW(IntPtr h,uint f,StringBuilder b,ref uint n);"
      "[DllImport(\"ntdll.dll\")]static extern int NtQueryInformationProcess(IntPtr h,int c,IntPtr b,int n,out int r);"
      "public static List<string> All(){var r=new List<string>();IntPtr h=CreateToolhelp32Snapshot(2,0);"
      "var e=new PE();e.dwSize=(uint)Marshal.SizeOf(typeof(PE));"
      "if(Process32FirstW(h,ref e)){do{r.Add(e.pid+\"|\"+e.ppid+\"|\"+e.exe);}while(Process32NextW(h,ref e));}"
      "CloseHandle(h);return r;}"
      "public static string Path(uint pid){IntPtr h=OpenProcess(0x1000,false,pid);"
      "if(h==IntPtr.Zero)return \"ERR open \"+Marshal.GetLastWin32Error();"
      "try{var b=new StringBuilder(32768);uint n=(uint)b.Capacity;"
      "if(!QueryFullProcessImageNameW(h,0,b,ref n))return \"ERR query \"+Marshal.GetLastWin32Error();"
      "return b.ToString();}finally{CloseHandle(h);}}"
      "public static string Cmd(uint pid){IntPtr h=OpenProcess(0x1000,false,pid);"
      "if(h==IntPtr.Zero)return \"ERR open \"+Marshal.GetLastWin32Error();"
      "try{int r;int s=NtQueryInformationProcess(h,60,IntPtr.Zero,0,out r);"
      "if(r<=0)return \"ERR size 0x\"+s.ToString(\"x8\");IntPtr b=Marshal.AllocHGlobal(r);"
      "try{s=NtQueryInformationProcess(h,60,b,r,out r);if(s!=0)return \"ERR query 0x\"+s.ToString(\"x8\");"
      "int len=(ushort)Marshal.ReadInt16(b);IntPtr p=Marshal.ReadIntPtr(b,IntPtr.Size);"
      "return Marshal.PtrToStringUni(p,len/2);}finally{Marshal.FreeHGlobal(b);}}finally{CloseHandle(h);}}}")


def q(line):
    code, out, err, _ = h.ssh(line)
    return code, out.decode("utf-8", "replace").strip(), err.decode("utf-8", "replace").strip()[:200]


def show(key, value):
    print(json.dumps({key: value}, ensure_ascii=False), flush=True)


q(f"psmux -L {NS} kill-session -t =ag1")
show("new-session", q(f"psmux -L {NS} new-session -d -s ag1 -x 120 -y 30")[0])
time.sleep(2)
fmt = "#{pane_pid}|#{pane_current_command}|#{pane_title}"
first = q(f'psmux -L {NS} display-message -p -t =ag1 "{fmt}"')[1]
show("pane_before", first)
pane = int(first.split("|")[0] or 0)
shell = first.split("|")[1].lower() if "|" in first else ""
if PROG == "claude":
    keys = ("$env:DISABLE_AUTOUPDATER=1; claude" if "pwsh" in shell or "powershell" in shell
            else "set DISABLE_AUTOUPDATER=1&& claude")
    wait = 12
else:
    keys, wait = "ping -n 60 127.0.0.1", 3
show("send-keys", q(f'psmux -L {NS} send-keys -t =ag1 "{keys}" Enter')[0])
time.sleep(wait)
show("pane_after", q(f'psmux -L {NS} display-message -p -t =ag1 "{fmt}"')[1])

script = ("$ProgressPreference='SilentlyContinue';$sw=[Diagnostics.Stopwatch]::StartNew();"
          f"Add-Type -TypeDefinition {h.ps_quote(CS)};$c=$sw.ElapsedMilliseconds;$sw.Restart();"
          "$rows=[TH3]::All();$t=$sw.ElapsedMilliseconds;"
          "\"compile_ms=$c snapshot_ms=$t count=$($rows.Count) lang=$($ExecutionContext.SessionState.LanguageMode)\";"
          "$all=@(foreach($r in $rows){$f=$r.Split('|');,@([uint32]$f[0],[uint32]$f[1],$f[2])});"
          f"$root={pane};$kids=@();"
          "foreach($k in @($all|Where-Object{$_[1] -eq $root})){$kids+=,@('child',$k);"
          "foreach($g in @($all|Where-Object{$_[1] -eq $k[0]})){$kids+=,@('grandchild',$g)}}"
          "foreach($x in $kids){$p=$x[1];$sw.Restart();$path=[TH3]::Path($p[0]);$cmd=[TH3]::Cmd($p[0]);$q=$sw.ElapsedMilliseconds;"
          "if($cmd.Length -gt 200){$cmd=$cmd.Substring(0,200)+'...'};"
          "\"$($x[0]) pid=$($p[0]) ppid=$($p[1]) name=$($p[2]) | path=$path | cmd=$cmd | path+cmd_ms=$q\"}")
code, out, err, took = h.ssh("powershell -NoProfile -NonInteractive -Command -", stdin=(script + "\nexit\n").encode("utf-8"))
lines = out.decode("utf-8", "replace").strip().splitlines()
show("tree", {"pane_pid": pane, "exit": code, "took_s": round(took, 3), "out": lines,
              "err": err.decode("utf-8", "replace").strip()[:300]})
agent_pids = [l.split("pid=")[1].split()[0] for l in lines
              if f"name={PROG}.exe" in l.lower() or f"name={PROG}" in l.lower()]
show("agent_pids", agent_pids)

if PROG == "claude":
    cl = ("$ProgressPreference='SilentlyContinue';$env:DISABLE_AUTOUPDATER='1';"
          "$sw=[Diagnostics.Stopwatch]::StartNew();$j=& claude agents --json 2>&1 | Out-String;$ms=$sw.ElapsedMilliseconds;"
          "\"exit=$LASTEXITCODE ms=$ms\";try{$d=$j|ConvertFrom-Json;$rows=@($d);"
          "\"rows=$($rows.Count)\";foreach($r in $rows){"
          f"if(@({','.join(agent_pids) or '0'}) -contains [int]$r.pid){{\"pane row: kind=$($r.kind) status=$($r.status) waitingFor=$($r.waitingFor) pid=$($r.pid)\"}}"
          "else{\"other row: kind=$($r.kind) pid=$($r.pid)\"}}}catch{\"parse error: \"+$j.Substring(0,[Math]::Min(300,$j.Length))}")
    code, out, err, took = h.ssh(h.ps_line(cl))
    show("claude agents --json", {"exit": code, "took_s": round(took, 3),
                                  "out": out.decode("utf-8", "replace").strip().splitlines()[:12],
                                  "err": err.decode("utf-8", "replace").strip()[:300]})

show("kill-session", q(f"psmux -L {NS} kill-session -t =ag1")[0])
time.sleep(4)
if agent_pids:
    ids = ",".join(agent_pids)
    left = q(h.ps_line(f"@(Get-Process -Id {ids} -ErrorAction SilentlyContinue).Count"))[1]
    show("agent processes left after kill-session", left)
