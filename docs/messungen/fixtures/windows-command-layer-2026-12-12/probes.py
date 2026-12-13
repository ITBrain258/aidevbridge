# The app's two detection lines and a few markers of the default shell, as
# raw exec lines, each over a new connection.
import sys, os, json
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import harness as h

LINES = ["uname -sr", "cmd.exe /c ver", "cmd /c ver", "ver", "exit 0", "exit 3",
         "echo %OS%", "echo $PSVersionTable.PSVersion", "psmux -V"]
for line in LINES:
    code, out, err, took = h.ssh(line)
    print(json.dumps({"line": line, "exit": code, "took_s": round(took, 3),
                      "out": out.decode("utf-8", "replace").strip()[:160],
                      "err": err.decode("utf-8", "replace").strip()[:160]}, ensure_ascii=False), flush=True)
if os.environ.get("WCL_ADMIN", "0") == "1":
    who = ("$me=Get-CimInstance Win32_Process -Filter \"ProcessId=$PID\";"
           "$p=Get-CimInstance Win32_Process -Filter \"ProcessId=$($me.ParentProcessId)\";"
           "$c=$p.CommandLine;if($c.Length -gt 120){$c=$c.Substring(0,120)+'...'};"
           "\"parent=$($p.Name) cmdline=$c\"")
    code, out, err, took = h.ssh(h.ps_line(who))
    print(json.dumps({"shell_of_the_exec": out.decode("utf-8", "replace").strip(),
                      "exit": code, "err": err.decode("utf-8", "replace").strip()[:160]}), flush=True)
