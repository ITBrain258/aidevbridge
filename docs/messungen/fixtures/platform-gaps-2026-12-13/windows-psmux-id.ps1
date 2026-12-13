$env:PSMUX_NO_WARM = '1'
$ns = 'abtest_w_m3'
$id = (& psmux -L $ns new-session -d -s abtest_i1 -c $env:USERPROFILE -x 120 -y 30 -P -F '#{session_id}' 2>&1 | Out-String).Trim()
"id=$id"
Start-Sleep 2
foreach ($t in @($id, "=abtest_i1")) {
  "capture -t $t : rc=" + $(& psmux -L $ns capture-pane -p -t $t -S -2 2>&1 | Out-String).Trim().Length + " lastexit=$LASTEXITCODE"
  "display -t $t : " + (& psmux -L $ns display-message -p -t $t '#{session_id} #{session_name} #{pane_id}' 2>&1 | Out-String).Trim()
}
"kill -t $id : " + (& psmux -L $ns kill-session -t $id 2>&1 | Out-String).Trim() + " rc=$LASTEXITCODE"
Start-Sleep 1
"after: " + (& psmux -L $ns list-sessions 2>&1 | Out-String).Trim()
& psmux -L $ns kill-session -t =abtest_i1 2>&1 | Out-Null
