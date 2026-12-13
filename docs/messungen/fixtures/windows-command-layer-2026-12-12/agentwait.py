# Is a Claude in a psmux pane listed by `claude agents --json` over SSH, and
# when? Captures the pane's screen and the rows at 12 s and 30 s.
import sys, os, json, time
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import harness as h
NS = h.NS


def q(line, stdin=None):
    code, out, err, _ = h.ssh(line, stdin=stdin)
    return code, out.decode("utf-8", "replace").rstrip(), err.decode("utf-8", "replace").strip()[:200]


def show(key, value):
    print(json.dumps({key: value}, ensure_ascii=False), flush=True)


AGENTS = ("$ProgressPreference='SilentlyContinue';$env:DISABLE_AUTOUPDATER='1';"
          "$j=& claude agents --json 2>&1 | Out-String;\"exit=$LASTEXITCODE\";"
          "foreach($r in @($j|ConvertFrom-Json)){\"row: kind=$($r.kind) status=$($r.status) waitingFor=$($r.waitingFor) pid=$($r.pid)\"}\nexit\n")
q(f"psmux -L {NS} kill-session -t =ag2")
q(f"psmux -L {NS} new-session -d -s ag2 -x 120 -y 30")
time.sleep(2)
q(f'psmux -L {NS} send-keys -t =ag2 "set DISABLE_AUTOUPDATER=1&& claude" Enter')
start = time.time()
for at in (12, 30):
    time.sleep(max(0, at - (time.time() - start)))
    screen = q(f"psmux -L {NS} capture-pane -p -t =ag2")[1]
    show(f"screen_{at}s", [l for l in screen.splitlines() if l.strip()][:14])
    show(f"agents_{at}s", q("powershell -NoProfile -NonInteractive -Command -",
                            stdin=AGENTS.encode())[1].splitlines())
    show(f"claude_pids_{at}s", q("powershell -NoProfile -NonInteractive -Command \"(Get-Process claude | ForEach-Object { [string]$_.Id + '/s' + $_.SessionId }) -join ' '\"")[1])
show("kill-session", q(f"psmux -L {NS} kill-session -t =ag2")[0])
time.sleep(4)
show("claude_pids_after", q("powershell -NoProfile -NonInteractive -Command \"(Get-Process claude | ForEach-Object { [string]$_.Id + '/s' + $_.SessionId }) -join ' '\"")[1])
