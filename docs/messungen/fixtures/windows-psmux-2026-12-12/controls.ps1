$env:Path = [Environment]::GetEnvironmentVariable('Path','User') + ';' + $env:Path
function P { & psmux -L abtest_win @args 2>&1 }
$null = P new-session -d -s c1 -x 120 -y 30
Start-Sleep -Seconds 2
$pane = (P display-message -p -t c1 '#{pane_id}' | Out-String).Trim()
"c1 pane = $pane"
$null = P send-keys -t c1 'for /L %i in (1,1,200) do @echo LINE_%i' Enter
Start-Sleep -Seconds 4
function Nums($lines) { @($lines | ForEach-Object { if ($_ -match '^LINE_(\d+)\s*$') { [int]$Matches[1] } }) }
foreach ($t in @('c1', $pane)) {
  $hist = Nums (P capture-pane -p -e -J -S -5000 -E -1 -t $t)
  $vis = Nums (P capture-pane -p -t $t)
  "target $t : history LINE_{0}..LINE_{1} ({2} lines), visible LINE_{3}..LINE_{4} ({5} lines)" -f `
    ($hist | Select-Object -First 1), ($hist | Select-Object -Last 1), $hist.Count, `
    ($vis | Select-Object -First 1), ($vis | Select-Object -Last 1), $vis.Count
}
$null = P has-session -t '=c1'; "has-session =c1 rc=$LASTEXITCODE"
$null = P has-session -t '=does_not_exist'; "has-session =does_not_exist rc=$LASTEXITCODE"
"size before: " + (P display-message -p -t c1 '#{window_width}x#{window_height}')
$null = P resize-window -t c1 -x 100 -y 25
"size after resize-window -x 100 -y 25: " + (P display-message -p -t c1 '#{window_width}x#{window_height}')
$null = P set -t c1 exit-empty off ';' set -t c1 status off ';' set -ga terminal-overrides ',*:smcup@:rmcup@'
"options read back: " + ((P show -g) | Select-String -Pattern '^(exit-empty|status |terminal-overrides|history-limit)' | ForEach-Object { $_.Line.Trim() }) -join ' | '
"session options of c1: " + ((P show -t c1) | Select-String -Pattern '^(exit-empty|status )' | ForEach-Object { $_.Line.Trim() }) -join ' | '
