import subprocess, sys, os, time, json, base64
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import harness as h

# 1. New injection cases.
h.CASES[:] = ["\u2018;echo INJECTED;\u2019", "with space\\", "two words\\\\", "\u201c&echo INJECTED&\u201d"]
h.section_inject()

# 2. Old workers that read console stdin, and other PowerShell processes of these runs.
old_boot = ("$r=New-Object IO.StreamReader([Console]::OpenStandardInput(),"
            "[Text.Encoding]::ASCII);$s=$r.ReadLine();"
            "& ([ScriptBlock]::Create([Text.Encoding]::UTF8.GetString("
            "[Convert]::FromBase64String($s)))) $r")
markers = {"old worker boot": h.encoded(old_boot)[:60], "new worker boot": h.encoded(h.Worker.BOOT)[:60]}
for name, marker in markers.items():
    _, out, _, _ = h.ssh(h.ps_line(
        "Get-CimInstance Win32_Process -Filter \"Name='powershell.exe'\" | "
        f"Where-Object {{ $_.CommandLine -like '*{marker}*' }} | "
        "ForEach-Object { \"$($_.ProcessId) $($_.CreationDate.ToString('HH:mm:ss'))\" }"))
    print(json.dumps({name: out.decode().split()}), flush=True)

# 3. N psmux calls started at once inside one PowerShell (time inside the script).
for n in (1, 4, 8):
    calls = [f'-L {h.NS} list-sessions -F "{h.LIST_FORMAT}"'] + [f'-L {h.NS} list-panes -s -t =s{i} -F "{h.PANES_FORMAT}"' for i in range(1, n + 1)]
    body = "$sw=[Diagnostics.Stopwatch]::StartNew();$ps=@();"
    for c in calls:
        body += ("$psi=New-Object Diagnostics.ProcessStartInfo;$psi.FileName='psmux';"
                 f"$psi.Arguments={h.ps_quote(c)};$psi.UseShellExecute=$false;$psi.RedirectStandardOutput=$true;"
                 "$p=[Diagnostics.Process]::Start($psi);$ps+=,@($p,$p.StandardOutput.BaseStream.CopyToAsync((New-Object IO.MemoryStream)));")
    body += "foreach($x in $ps){$x[0].WaitForExit();[void]$x[1].Wait(2000)};$par=$sw.ElapsedMilliseconds;"
    body += "$sw.Restart();"
    for c in calls:
        body += ("$psi=New-Object Diagnostics.ProcessStartInfo;$psi.FileName='psmux';"
                 f"$psi.Arguments={h.ps_quote(c)};$psi.UseShellExecute=$false;$psi.RedirectStandardOutput=$true;"
                 "$p=[Diagnostics.Process]::Start($psi);$m=New-Object IO.MemoryStream;$p.StandardOutput.BaseStream.CopyTo($m);$p.WaitForExit();")
    body += "\"$par $($sw.ElapsedMilliseconds)\""
    line = h.ps_line("$ProgressPreference='SilentlyContinue';" + body)
    if len(line) > 8000:
        print(json.dumps({f"n{n}": f"line {len(line)} chars, over cmd's limit"}), flush=True)
        continue
    res = []
    for _ in range(3):
        _, out, err, _ = h.ssh(line)
        res.append(out.decode().strip())
    print(json.dumps({f"inside one powershell, {n + 1} psmux calls: concurrent_ms sequential_ms": res}), flush=True)
