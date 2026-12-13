# The same after the home folder's trust dialog is answered with Yes, which
# Claude keeps for this session only: rows, pane pid and the row's parent.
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
q(f"psmux -L {NS} kill-session -t =ag3")
q(f"psmux -L {NS} new-session -d -s ag3 -x 120 -y 30")
time.sleep(2)
q(f'psmux -L {NS} send-keys -t =ag3 "set DISABLE_AUTOUPDATER=1&& claude" Enter')
start = time.time()
time.sleep(10)
q(f'psmux -L {NS} send-keys -t =ag3 Down')
time.sleep(1)
q(f'psmux -L {NS} send-keys -t =ag3 Enter')
show('pane', q(f'psmux -L {NS} display-message -p -t =ag3 "#{{pane_pid}}|#{{pane_current_command}}|#{{pane_title}}"')[1])
for at in (20, 35):
    time.sleep(max(0, at - (time.time() - start)))
    screen = q(f"psmux -L {NS} capture-pane -p -t =ag3")[1]
    show(f"screen_{at}s", [l for l in screen.splitlines() if l.strip()][:14])
    show(f"agents_{at}s", q("powershell -NoProfile -NonInteractive -Command -",
                            stdin=AGENTS.encode())[1].splitlines())
    show(f"claude_parents_{at}s", q("powershell -NoProfile -NonInteractive -Command -", stdin=b"(Get-CimInstance Win32_Process -Filter \"Name='claude.exe'\" | ForEach-Object { [string]$_.ProcessId + '<-' + $_.ParentProcessId + '/s' + $_.SessionId }) -join ' '\nexit\n")[1])
show("kill-session", q(f"psmux -L {NS} kill-session -t =ag3")[0])
time.sleep(4)
show("claude_pids_after", q("powershell -NoProfile -NonInteractive -Command \"(Get-Process claude | ForEach-Object { [string]$_.Id + '/s' + $_.SessionId }) -join ' '\"")[1])
