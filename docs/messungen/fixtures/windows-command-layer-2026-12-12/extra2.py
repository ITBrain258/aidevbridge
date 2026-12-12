import subprocess, sys, os, time, json
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import harness as h
old_boot = ("$r=New-Object IO.StreamReader([Console]::OpenStandardInput(),"
            "[Text.Encoding]::ASCII);$s=$r.ReadLine();"
            "& ([ScriptBlock]::Create([Text.Encoding]::UTF8.GetString("
            "[Convert]::FromBase64String($s)))) $r")
marker = h.encoded(old_boot)[:60]
_, out, _, _ = h.ssh(h.ps_line(
    "Get-CimInstance Win32_Process -Filter \"Name='powershell.exe'\" | "
    f"Where-Object {{ $_.CommandLine -like '*{marker}*' }} | "
    "ForEach-Object { Stop-Process -Id $_.ProcessId -Force; $_.ProcessId }"))
print(json.dumps({"stopped old workers": out.decode().split()}), flush=True)
time.sleep(1)
_, out, _, _ = h.ssh(h.ps_line(
    f"@(Get-CimInstance Win32_Process -Filter \"Name='powershell.exe'\" | Where-Object {{ $_.CommandLine -like '*{marker}*' }}).Count"))
print(json.dumps({"old workers left": out.decode().strip()}), flush=True)

for n in (1, 4, 8):
    calls = [f'-L {h.NS} list-sessions -F "{h.LIST_FORMAT}"'] + [f'-L {h.NS} list-panes -s -t =s{i} -F "{h.PANES_FORMAT}"' for i in range(1, n + 1)]
    arr = "$a=@(" + ",".join(h.ps_quote(c) for c in calls) + ");"
    run1 = ("function S($x){$psi=New-Object Diagnostics.ProcessStartInfo;$psi.FileName='psmux';$psi.Arguments=$x;"
            "$psi.UseShellExecute=$false;$psi.RedirectStandardOutput=$true;$p=[Diagnostics.Process]::Start($psi);"
            ",@($p,$p.StandardOutput.BaseStream.CopyToAsync((New-Object IO.MemoryStream)))};"
            "function Seq{foreach($x in $a){$r=S $x;$r[0].WaitForExit();[void]$r[1].Wait(2000)}};"
            "function Par{$all=@(foreach($x in $a){,(S $x)});foreach($r in $all){$r[0].WaitForExit();[void]$r[1].Wait(2000)}};"
            "Seq;Par;"
            "$sw=[Diagnostics.Stopwatch]::StartNew();Seq;$s=$sw.ElapsedMilliseconds;"
            "$sw.Restart();Par;$c=$sw.ElapsedMilliseconds;\"$s $c\"")
    line = h.ps_line("$ProgressPreference='SilentlyContinue';" + arr + run1)
    res = []
    for _ in range(3):
        _, out, err, _ = h.ssh(line)
        res.append(out.decode().strip())
    print(json.dumps({f"inside one warm powershell, {n + 1} psmux calls: sequential_ms concurrent_ms": res, "line_chars": len(line)}), flush=True)
