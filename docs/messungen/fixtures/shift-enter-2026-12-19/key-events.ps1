# Writes each key event the console delivers to a file, one line a key:
# Key|Modifiers|code of KeyChar. Runs inside a psmux pane.
$f = Join-Path $env:USERPROFILE 'abtest-se-keys.txt'
Set-Content -Path $f -Value 'start'
while ($true) {
  $k = [Console]::ReadKey($true)
  Add-Content -Path $f -Value ('{0}|{1}|{2}' -f $k.Key, $k.Modifiers, [int]$k.KeyChar)
}
