param([int]$Seconds = 10, [double]$Every = 1.0, [string]$Label = '')
$env:Path = [Environment]::GetEnvironmentVariable('Path','User') + ';' + $env:Path
$t0 = Get-Date
$last = $null
while (((Get-Date) - $t0).TotalSeconds -lt $Seconds) {
  $row = (& psmux -L abtest_win display-message -p -t cc '#{pane_title}|#{pane_current_command}|#{alternate_on}' 2>&1 | Out-String).Trim()
  if ($row -ne $last) {
    "{0,5:N1}s {1} {2}" -f ((Get-Date) - $t0).TotalSeconds, $Label, $row
    $last = $row
  }
  Start-Sleep -Milliseconds ([int]($Every * 1000))
}
"--- screen (non-empty lines, last 14):"
& psmux -L abtest_win capture-pane -p -t cc 2>&1 | Where-Object { $_ -match '\S' } | Select-Object -Last 14
