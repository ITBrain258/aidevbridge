param($reader)
# The host shell of a Windows host: it starts programs for the app and nothing
# else. `$reader` is the host's `$input` enumerator: under Windows PowerShell
# 5.1 over Win32-OpenSSH, [Console]::OpenStandardInput() sees only the first
# line. One request per line on stdin and one answer per line on stdout, both
# base64 of UTF-8 JSON, so no code page, BOM or line ending can change them.
#
# Request: {"id":n,"file":"<program>","args":"<command line>","ms":<deadline>}
# Answer:  {"id":n,"code":<exit code>,"out":"<b64>","err":"<b64>","fault":<f>}
# `fault` is null, or the worker's own reason: "missing" (no such program as
# an .exe on the PATH), "start" (it could not be started) or "deadline" (the
# deadline ended it).
$writer = New-Object IO.StreamWriter([Console]::OpenStandardOutput(), [Text.Encoding]::ASCII)
$writer.AutoFlush = $true
$programs = @{}
$none = New-Object byte[] 0

function Find-Program([string]$name) {
  if (-not $programs.ContainsKey($name)) {
    # Only an .exe: a .cmd or .bat shim would bring cmd and its parsing back.
    $found = Get-Command -Name $name -CommandType Application -ErrorAction SilentlyContinue |
      Where-Object { $_.Extension -eq '.exe' } | Select-Object -First 1
    $programs[$name] = if ($found) { $found.Source } else { $null }
  }
  $programs[$name]
}

function Send-Answer($id, [int]$code, [byte[]]$out, [byte[]]$err, $fault) {
  $answer = @{
    id = $id; code = $code; fault = $fault
    out = [Convert]::ToBase64String($out); err = [Convert]::ToBase64String($err)
  } | ConvertTo-Json -Compress
  $writer.WriteLine([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($answer)))
}

$writer.WriteLine('READY')
while ($reader.MoveNext()) {
  $id = $null
  try {
    $req = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($reader.Current)) | ConvertFrom-Json
    $id = $req.id
    $path = Find-Program $req.file
    if (-not $path) { Send-Answer $id 0 $none $none 'missing'; continue }
    $psi = New-Object Diagnostics.ProcessStartInfo
    $psi.FileName = $path
    $psi.Arguments = $req.args
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    $psi.RedirectStandardInput = $true
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    try { $p = [Diagnostics.Process]::Start($psi) }
    catch {
      Send-Answer $id 0 $none ([Text.Encoding]::UTF8.GetBytes($_.Exception.Message)) 'start'
      continue
    }
    $p.StandardInput.Close()
    $ob = New-Object IO.MemoryStream
    $eb = New-Object IO.MemoryStream
    $ot = $p.StandardOutput.BaseStream.CopyToAsync($ob)
    $et = $p.StandardError.BaseStream.CopyToAsync($eb)
    $fault = $null
    if ($p.WaitForExit([int]$req.ms)) { $p.WaitForExit(); $code = $p.ExitCode }
    else { try { $p.Kill() } catch {}; $code = 0; $fault = 'deadline' }
    [void]$ot.Wait(2000); [void]$et.Wait(2000)
    Send-Answer $id $code $ob.ToArray() $eb.ToArray() $fault
  } catch {
    Send-Answer $id 0 $none ([Text.Encoding]::UTF8.GetBytes($_.Exception.Message)) 'start'
  }
}
