$ProgressPreference = 'SilentlyContinue'
$env:PSMUX_NO_WARM = '1'
$ns = 'abtest_w_m2'
$base = $env:USERPROFILE
$exe = (Get-Command psmux).Source
function Invoke-Psmux([string[]]$argv) {
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $exe
  $psi.Arguments = ($argv | ForEach-Object { '"' + $_ + '"' }) -join ' '
  $psi.UseShellExecute = $false
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $p = [System.Diagnostics.Process]::Start($psi)
  $o = $p.StandardOutput.ReadToEnd(); $e = $p.StandardError.ReadToEnd(); $p.WaitForExit()
  "rc=$($p.ExitCode) out=[$($o.Trim())] err=[$($e.Trim())]"
}
'whoami: ' + (whoami)
'psmux: ' + $exe
Invoke-Psmux @('-V')
$names = @('abtest_cwd_#(mkdir abtest_pwn_hash)', 'abtest_cwd_#{session_name}', 'abtest_cwd_semi;', 'abtest_cwd_plain')
foreach ($n in $names) { New-Item -ItemType Directory -Path (Join-Path $base $n) -Force | Out-Null }
$i = 0
foreach ($n in $names) {
  $i++
  "== new abtest_c$i -c $n"
  Invoke-Psmux @('-L', $ns, 'new-session', '-d', '-s', "abtest_c$i", '-c', (Join-Path $base $n), '-x', '120', '-y', '30', '-P', '-F', '#{session_id}')
}
Start-Sleep 3
'== list'
Invoke-Psmux @('-L', $ns, 'list-sessions', '-F', '#{session_id}|#{session_name}|#{pane_current_path}')
'== marker'
'profile marker: ' + (Test-Path (Join-Path $base 'abtest_pwn_hash'))
Get-ChildItem -Path $base -Directory -Recurse -Depth 3 -Filter 'abtest_pwn_hash' -ErrorAction SilentlyContinue | ForEach-Object { 'found: ' + $_.FullName }
'== shell cwd per session (cd then capture)'
foreach ($k in 1..4) {
  Invoke-Psmux @('-L', $ns, 'send-keys', '-t', "=abtest_c$k", 'cd', 'Enter') | Out-Null
}
Start-Sleep 2
foreach ($k in 1..4) {
  "-- abtest_c$k"
  Invoke-Psmux @('-L', $ns, 'capture-pane', '-p', '-t', "=abtest_c$k")
}
'== targets'
$id = ''
$line = Invoke-Psmux @('-L', $ns, 'list-sessions', '-F', '#{session_id} #{session_name}')
$line
foreach ($t in @('=abtest_c4', 'abtest_c4', '=abtest_c4:', '$3')) {
  "capture -t $t : " + ((Invoke-Psmux @('-L', $ns, 'capture-pane', '-p', '-t', $t, '-S', '-1')) -replace "`r?`n", ' / ')
  "display -t $t : " + (Invoke-Psmux @('-L', $ns, 'display-message', '-p', '-t', $t, '#{session_name} #{pane_id}'))
}
'list-clients: ' + (Invoke-Psmux @('-L', $ns, 'list-clients', '-F', '#{client_pid}|#{client_tty}|#{client_uid}|#{client_flags}|#{session_name}'))
'== kill by $id and by name'
'kill $3: ' + (Invoke-Psmux @('-L', $ns, 'kill-session', '-t', '$3'))
foreach ($k in 1..4) { "kill =abtest_c$k : " + (Invoke-Psmux @('-L', $ns, 'kill-session', '-t', "=abtest_c$k")) }
Start-Sleep 2
'after: ' + (Invoke-Psmux @('-L', $ns, 'list-sessions'))
'== cleanup'
foreach ($n in $names) { Remove-Item -LiteralPath (Join-Path $base $n) -Recurse -Force -ErrorAction SilentlyContinue; 'left ' + $n + ': ' + (Test-Path -LiteralPath (Join-Path $base $n)) }
Get-ChildItem -Path $base -Directory -Recurse -Depth 3 -Filter 'abtest_pwn_hash' -ErrorAction SilentlyContinue | ForEach-Object { Remove-Item -LiteralPath $_.FullName -Recurse -Force; 'removed ' + $_.FullName }
'psmux processes of this namespace: ' + @(Get-CimInstance Win32_Process -Filter "Name='psmux.exe'" | Where-Object { $_.CommandLine -like '*abtest_w_m2*' }).Count
