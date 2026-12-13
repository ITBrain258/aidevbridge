param($reader)
# `$reader` is the host's `$input` enumerator: under PowerShell 5.1 over
# Win32-OpenSSH, [Console]::OpenStandardInput() sees only the first line.
# One request per line on stdin, one answer per line on stdout, both base64
# of UTF-8 JSON: no code page, BOM or line ending can change them.
# Request: {"id":n,"file":"...","args":"<command line>","ms":<timeout>}
# Answer:  {"id":n,"code":<exit or -1 on timeout>,"out":"<b64>","err":"<b64>"}
$out = [Console]::OpenStandardOutput()
$writer = New-Object IO.StreamWriter($out, [Text.Encoding]::ASCII)
$writer.AutoFlush = $true
$writer.WriteLine('READY')
while ($reader.MoveNext()) {
  $line = $reader.Current
  $req = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($line)) | ConvertFrom-Json
  $psi = New-Object Diagnostics.ProcessStartInfo
  $psi.FileName = $req.file
  $psi.Arguments = $req.args
  $psi.UseShellExecute = $false
  $psi.CreateNoWindow = $true
  $psi.RedirectStandardInput = $true
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $code = $null
  try {
    $p = [Diagnostics.Process]::Start($psi)
    $p.StandardInput.Close()
    $ob = New-Object IO.MemoryStream
    $eb = New-Object IO.MemoryStream
    $ot = $p.StandardOutput.BaseStream.CopyToAsync($ob)
    $et = $p.StandardError.BaseStream.CopyToAsync($eb)
    if ($p.WaitForExit([int]$req.ms)) { $p.WaitForExit(); $code = $p.ExitCode }
    else { try { $p.Kill() } catch {}; $code = -1 }
    [void]$ot.Wait(2000); [void]$et.Wait(2000)
    $o = [Convert]::ToBase64String($ob.ToArray())
    $e = [Convert]::ToBase64String($eb.ToArray())
  } catch {
    $code = -2; $o = ''
    $e = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($_.Exception.Message))
  }
  $resp = @{ id = $req.id; code = $code; out = $o; err = $e } | ConvertTo-Json -Compress
  $writer.WriteLine([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($resp)))
}
