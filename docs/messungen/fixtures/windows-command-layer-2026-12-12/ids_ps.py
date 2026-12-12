# What a PowerShell default shell does to psmux IDs and other fixed words in a
# line. sshd's form `powershell.exe -c "<line>"` is rebuilt on the host with
# ProcessStartInfo, under cmd as the default shell; HKLM stays untouched.
import sys, os, json, base64
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import harness as h
TOKENS = ["$16", "'$16'", "@1", "'@1'", "%1", "=s1", "12345", "aidevbridge-1a2b", "-t", "#{pane_id}", "'#{pane_id}'"]
for tok in TOKENS:
    line = f"{h.PYTHON} {h.ECHO} {tok} end"
    script = ("$ProgressPreference='SilentlyContinue';$psi=New-Object Diagnostics.ProcessStartInfo;"
              "$psi.FileName=\"$env:SystemRoot\\System32\\WindowsPowerShell\\v1.0\\powershell.exe\";"
              f"$psi.Arguments='-c \"' + {h.ps_quote(line)} + '\"';"
              "$psi.UseShellExecute=$false;$psi.RedirectStandardOutput=$true;$psi.RedirectStandardError=$true;"
              "$p=[Diagnostics.Process]::Start($psi);$o=$p.StandardOutput.ReadToEnd();$e=$p.StandardError.ReadToEnd();$p.WaitForExit();"
              "\"$($p.ExitCode)|$($o.Trim())|$(($e -split \"`n\")[0])\"")
    code, out, err, _ = h.ssh(h.ps_line(script))
    f = out.decode("utf-8", "replace").strip().split("|", 2)
    argv = None
    try:
        argv = json.loads(base64.b64decode(f[1]).decode("utf-8"))
    except Exception:
        pass
    print(json.dumps({"token": tok, "exit": f[0] if f else None, "argv": argv,
                      "stderr": (f[2][:100] if len(f) > 2 else "")}, ensure_ascii=False), flush=True)
