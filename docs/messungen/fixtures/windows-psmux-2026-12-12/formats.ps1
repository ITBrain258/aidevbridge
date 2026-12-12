$ErrorActionPreference = 'Continue'
$px = (Get-Command psmux).Source
function T([string]$label, [string[]]$a) {
  $out = & $px -L abtest_win @a 2>&1 | Out-String
  "[$label] rc=$LASTEXITCODE`n  " + ($out.TrimEnd() -replace "`r?`n", "`n  ")
}
$sid = (& $px -L abtest_win display-message -p -t m1 '#{session_id}').Trim()
$pane = (& $px -L abtest_win display-message -p -t m1 '#{pane_id}').Trim()
"session m1 = $sid, pane = $pane"
T 'BEGIN display-message' @('display-message', '-p', 'B|#{pid}|#{start_time}')
T 'version/socket' @('display-message', '-p', 'V|#{version}|#{socket_path}')
T 'LIST_FORMAT' @('list-sessions', '-F', 'L|#{pid}|#{start_time}|#{session_id}|#{session_name}')
T 'SESSIONS' @('list-sessions', '-F', 'Q|#{session_id}|#{session_windows}')
T 'RESOLVE_FORMAT' @('list-windows', '-t', $sid, '-F', 'R|#{pid}|#{start_time}|#{session_id}|#{window_id}|#{pane_id}|#{pane_pid}|#{window_active}|#{session_windows}')
T 'PANES' @('list-panes', '-a', '-F', 'P|#{session_id}|#{window_id}|#{pane_id}|#{pane_pid}|#{window_active}|#{pane_active}|#{pane_dead}|#{alternate_on}|#{session_attached}|#{window_activity}|#{window_bell_flag}|#{window_panes}')
T 'pane_title/current_command' @('list-panes', '-a', '-F', 'T|#{pane_id}|#{pane_title}|#{pane_current_command}')
T 'list-commands guard (expect empty)' @('list-commands', '-F', '#{?#{==:#{command_list_name},display-message},AB_M1_REJECT,}')
T 'if-shell -F true branch' @('if-shell', '-F', '-t', $sid, "#{==:#{session_id},$sid}", 'display-message -p GUARD_TRUE', 'display-message -p GUARD_FALSE')
T 'if-shell -F false branch' @('if-shell', '-F', '-t', $sid, '#{==:#{session_id},$999}', 'display-message -p GUARD_TRUE', 'display-message -p GUARD_FALSE')
T 'chain with ;' @('display-message', '-p', 'ONE', ';', 'display-message', '-p', 'TWO')
T '-u flag' @('-u', 'display-message', '-p', 'U_OK')
T 'set exit-empty/history/overrides' @('set', '-g', 'exit-empty', 'off', ';', 'set', '-g', 'history-limit', '12345', ';', 'set', '-ga', 'terminal-overrides', ',*:smcup@:rmcup@', ';', 'show', '-g', 'history-limit')
T 'new-session -P -F CREATE' @('new-session', '-d', '-s', 'm3', '-c', $env:USERPROFILE, '-P', '-F', 'C|#{pid}|#{start_time}|#{session_id}|#{window_id}|#{pane_id}|#{pane_pid}')
T 'user option @x' @('set', '-t', 'm3', '@x', 'hello', ';', 'display-message', '-p', '-t', 'm3', 'X|#{@x}')
T 'exact target =m3' @('has-session', '-t', '=m3')
T 'capture-pane' @('capture-pane', '-p', '-e', '-J', '-S', '-5000', '-E', '-1', '-t', $pane)
T 'list-clients J' @('list-clients', '-F', 'J|#{client_pid}|#{client_created}|#{client_tty}|#{client_uid}|#{client_flags}|#{client_readonly}|#{client_control_mode}')
T 'resize-window' @('resize-window', '-t', 'm3', '-x', '100', '-y', '30')
T 'kill-session m3' @('kill-session', '-t', 'm3')
