# What can differ for an account without admin rights: who runs the
# commands, whether a psmux server outlives the connection that started it,
# and what the process table shows (the PPid lookup under a pane).
import sys, os, json, time
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import harness as h
NS = h.NS


def q(line):
    code, out, err, _ = h.ssh(line)
    return code, out.decode("utf-8", "replace").strip(), err.decode("utf-8", "replace").strip()[:200]


def ps(script):
    code, out, err, _ = h.ssh(h.ps_line("$ProgressPreference='SilentlyContinue';" + script))
    return out.decode("utf-8", "replace").strip()


level = [l.split("  ")[0] for l in q("whoami /groups")[1].splitlines() if "Mandatory Level" in l]
admin = [l.split()[0] for l in q("whoami /groups")[1].splitlines() if "S-1-5-32-544" in l]
print(json.dumps({"whoami": q("whoami")[1], "level": level, "administrators_group": admin}), flush=True)

# A psmux server outlives the connection that started it.
q(f"psmux -L {NS} kill-session -t =surv")
made = q(f"psmux -L {NS} new-session -d -s surv -x 120 -y 30")
time.sleep(5)
has = q(f"psmux -L {NS} has-session -t =surv")
ids = q(f'psmux -L {NS} display-message -p -t =surv "#{{pid}} #{{pane_pid}} #{{pane_current_command}}"')
print(json.dumps({"new-session": made, "has-session after 5 s in a new connection": has[0],
                  "server pid, pane pid, command": ids[1]}), flush=True)
server_pid, pane_pid = (ids[1].split() + ["0", "0"])[:2]

# A child under the pane: is it found through the process table?
q(f'psmux -L {NS} send-keys -t =surv "ping -n 40 127.0.0.1" Enter')
time.sleep(3)
tree = ps(
    "$all=@(Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,Name,CommandLine);"
    "$by=@{};foreach($p in $all){$by[[int]$p.ProcessId]=$p};"
    f"$root={int(pane_pid)};$kids=@($all|Where-Object{{$_.ParentProcessId -eq $root}});"
    "$rows=@();foreach($k in $kids){$rows+=\"$($k.ProcessId) $($k.Name) cmdline=$([bool]$k.CommandLine)\";"
    "foreach($g in @($all|Where-Object{$_.ParentProcessId -eq $k.ProcessId})){$rows+=\"  $($g.ProcessId) $($g.Name) cmdline=$([bool]$g.CommandLine)\"}};"
    f"$srv=$by[{int(server_pid)}];"
    "\"server: $($srv.Name) parent=$($srv.ParentProcessId) cmdline=$([bool]$srv.CommandLine)\";"
    "\"pane: $($by[$root].Name) parent=$($by[$root].ParentProcessId) cmdline=$([bool]$by[$root].CommandLine)\";"
    "$rows")
print(json.dumps({"tree under the pane": tree.splitlines()}), flush=True)

# What the whole table shows to this account.
seen = ps(
    "$sw=[Diagnostics.Stopwatch]::StartNew();"
    "$all=@(Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,Name,CommandLine,ExecutablePath);"
    "$ms=$sw.ElapsedMilliseconds;"
    "\"total=$($all.Count) with_parent=$(@($all|Where-Object{$_.ParentProcessId -ne $null}).Count) "
    "with_cmdline=$(@($all|Where-Object{$_.CommandLine}).Count) with_path=$(@($all|Where-Object{$_.ExecutablePath}).Count) "
    f"own_psmux_with_cmdline=$(@($all|Where-Object{{$_.Name -eq 'psmux.exe' -and $_.CommandLine -like '*{NS}*'}}).Count) ms=$ms\"")
print(json.dumps({"process table": seen}), flush=True)
others = ps(
    "$s=@(Get-CimInstance Win32_Process -Filter \"Name='sshd.exe' or Name='lsass.exe' or Name='explorer.exe'\");"
    "$s|ForEach-Object{\"$($_.Name) pid=$($_.ProcessId) cmdline=$([bool]$_.CommandLine) path=$([bool]$_.ExecutablePath)\"}")
print(json.dumps({"other users' processes": others.splitlines()}), flush=True)

q(f"psmux -L {NS} send-keys -t =surv C-c")
end = q(f"psmux -L {NS} kill-session -t =surv")
print(json.dumps({"kill-session surv": end[0]}), flush=True)
