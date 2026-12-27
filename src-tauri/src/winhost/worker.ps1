# The host shell of a Windows host: it starts programs for the app and nothing
# else. The app sends this text as it is to `powershell -Command -`, which
# runs standard input statement by statement: first this script as one block,
# then one line `Invoke-Request '<request>'` per request. An empty line would
# end the block early, so the app leaves empty lines out. After the block the
# app sends a line that ends the shell when `$ready` is not true: PowerShell or
# the virus protection refused this script, or its last statement failed. The
# shell would otherwise wait for more input. One answer per line on stdout.
# Requests and answers are base64 of UTF-8 JSON: no code page, BOM or line
# ending can change them, and no value is ever parsed as code.
#
# Request: {"id":n,"file":"<program>","args":"<command line>","ms":<deadline>}
#      or: {"id":n,"op":"processes"}
#      or: {"id":n,"op":"interrupts"}
#      or: {"id":n,"op":"folders","path":"<folder or empty>","hidden":<bool>}
#      or: {"id":n,"op":"drives"}
#      or: {"id":n,"op":"mkdir","parent":"<folder>","name":"<name>"}
# Answer:  {"id":n,"code":<exit code>,"out":"<b64>","err":"<b64>","fault":<f>}
# `fault` is null, or the worker's own reason: "missing" (no such program as
# an .exe on the PATH), "start" (it could not be started or the request
# failed), "deadline" (the deadline ended it) or "output" (it started but
# the worker could not collect the result).
#
# "processes" lists every process as "pid|parent pid|program" lines from a
# Toolhelp snapshot. WMI refuses an account without admin rights over SSH;
# Toolhelp does not. Add-Type compiles the type once, on the first request.
#
# "interrupts" lets the programs this shell starts from then on hear Ctrl+C.
# sshd starts a command with Ctrl+C ignored, every child inherits that, and
# psmux 3.4.0 hands it on to each program of a session.
#
# "folders", "drives" and "mkdir" answer in the line protocol of the folder
# scripts for POSIX hosts (`remote::dirs`), so the app reads both alike:
# "OK <path>" and one folder name per line, "OK", or "ERR <reason>". An empty
# path means the profile folder. Without "hidden", folders with the Hidden
# or System attribute are left out. "drives" lists the ready drives as
# "C:/": a name with a slash, which no folder of a POSIX host can have.
#
# Every program the worker starts inherits PSMUX_NO_WARM=1. Without it, a
# new session leaves psmux's standby server ("__warm__") running for good in
# the namespace, with two shells whose folder is the folder of the session
# that spawned it: that folder cannot be removed, and an account without
# admin rights cannot end the standby over SSH (measured with psmux 3.4.0).
# A session then also starts in its own folder instead of getting a `cd`
# typed into a waiting shell. Progress records have no reader here.
$env:PSMUX_NO_WARM = '1'
$ProgressPreference = 'SilentlyContinue'
$writer = New-Object IO.StreamWriter([Console]::OpenStandardOutput(), [Text.Encoding]::ASCII)
$writer.AutoFlush = $true
$programs = @{}
$registry = @{ path = $null }
$toolhelp = @{ loaded = $false }
$none = New-Object byte[] 0
$toolhelpSource = @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public static class AidevbridgeToolhelp {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct Entry {
    public uint size; public uint usage; public uint pid; public IntPtr heap;
    public uint module; public uint threads; public uint ppid; public int priority;
    public uint flags;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string exe;
  }
  [DllImport("kernel32.dll")] static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint pid);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern bool Process32FirstW(IntPtr h, ref Entry e);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern bool Process32NextW(IntPtr h, ref Entry e);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  [DllImport("kernel32.dll")] static extern bool SetConsoleCtrlHandler(IntPtr handler, bool add);
  public static bool HearCtrlC() { return SetConsoleCtrlHandler(IntPtr.Zero, false); }
  public static string All() {
    var rows = new List<string>();
    IntPtr h = CreateToolhelp32Snapshot(2, 0);
    if (h == new IntPtr(-1)) { throw new InvalidOperationException("no process snapshot"); }
    try {
      var e = new Entry();
      e.size = (uint)Marshal.SizeOf(typeof(Entry));
      if (Process32FirstW(h, ref e)) {
        do { rows.Add(e.pid + "|" + e.ppid + "|" + e.exe); } while (Process32NextW(h, ref e));
      }
    } finally { CloseHandle(h); }
    return string.Join("\n", rows);
  }
}
'@

function Import-Toolhelp {
  if ($toolhelp.loaded) { return }
  Add-Type -TypeDefinition $toolhelpSource
  $toolhelp.loaded = $true
}

function Search-Path([string]$file) {
  foreach ($folder in $env:PATH.Split(';')) {
    $folder = $folder.Trim().Trim('"')
    try {
      if ($folder -and [IO.Path]::IsPathRooted($folder)) {
        $path = [IO.Path]::Combine($folder, $file)
        if ([IO.File]::Exists($path)) { return $path }
      }
    } catch {}
  }
  $null
}

# Adds the folders the registry names by now to this shell's PATH, after the
# ones it has. The programs it starts inherit them. False when the registry
# names the same folders as at the last look.
function Update-Path {
  $now = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' +
    [Environment]::GetEnvironmentVariable('Path', 'User')
  if ($now -ceq $registry.path) { return $false }
  $registry.path = $now
  $have = @{}
  foreach ($folder in $env:PATH.Split(';')) { $have[$folder.Trim().Trim('"').TrimEnd('\')] = $true }
  foreach ($folder in $now.Split(';')) {
    $folder = $folder.Trim()
    $key = $folder.Trim('"').TrimEnd('\')
    if ($key -and -not $have.ContainsKey($key)) { $have[$key] = $true; $env:PATH += ";$folder" }
  }
  $true
}

function Find-Program([string]$name) {
  $known = $programs[$name]
  if ($known -and [IO.File]::Exists($known)) { return $known }
  # Only an .exe: a .cmd or .bat shim would bring cmd and its parsing back.
  $file = if ($name.EndsWith('.exe', [StringComparison]::OrdinalIgnoreCase)) { $name } else { "$name.exe" }
  $found = Search-Path $file
  if (-not $found) {
    # A miss is not kept: the user may install the program and ask again on
    # the same connection. This shell's PATH is the one sshd gave it at its
    # start; a program installed since is on the registry's PATH only.
    $changed = $false
    try { $changed = Update-Path } catch {}
    if ($changed) { $found = Search-Path $file }
  }
  $programs[$name] = $found
  $found
}

function Get-Reason($exception) {
  for ($x = $exception; $x; $x = $x.InnerException) {
    if ($x -is [UnauthorizedAccessException] -or $x -is [Security.SecurityException]) { return 'denied' }
  }
  'failed'
}

function Get-Folders([string]$path, [bool]$hidden) {
  if (-not $path) { $path = [Environment]::GetFolderPath('UserProfile') }
  if (-not [IO.Directory]::Exists($path)) {
    if ([IO.File]::Exists($path)) { return "ERR notdir`n" }
    return "ERR notfound`n"
  }
  $skip = [IO.FileAttributes]::Hidden -bor [IO.FileAttributes]::System
  try {
    $folder = New-Object IO.DirectoryInfo($path)
    $rows = New-Object Collections.Generic.List[string]
    $rows.Add('OK ' + $folder.FullName)
    foreach ($child in $folder.EnumerateDirectories()) {
      if (-not $hidden -and ($child.Attributes -band $skip)) { continue }
      $rows.Add($child.Name)
    }
    ($rows -join "`n") + "`n"
  } catch { "ERR $(Get-Reason $_.Exception)`n" }
}

function Get-Drives {
  $rows = New-Object Collections.Generic.List[string]
  $rows.Add('OK /')
  foreach ($drive in [IO.DriveInfo]::GetDrives()) {
    if ($drive.IsReady) { $rows.Add($drive.Name.Substring(0, 2) + '/') }
  }
  ($rows -join "`n") + "`n"
}

function New-Folder([string]$parent, [string]$name) {
  if (-not [IO.Directory]::Exists($parent)) {
    if ([IO.File]::Exists($parent)) { return "ERR notdir`n" }
    return "ERR notfound`n"
  }
  $target = [IO.Path]::Combine($parent, $name)
  if ([IO.Directory]::Exists($target) -or [IO.File]::Exists($target)) { return "ERR exists`n" }
  try { [void][IO.Directory]::CreateDirectory($target); "OK`n" }
  catch {
    if ([IO.Directory]::Exists($target)) { return "ERR exists`n" }
    "ERR $(Get-Reason $_.Exception)`n"
  }
}

function Send-Text($id, [string]$text) {
  Send-Answer $id 0 ([Text.Encoding]::UTF8.GetBytes($text)) $none $null
}

function Send-Answer($id, [int]$code, [byte[]]$out, [byte[]]$err, $fault) {
  $answer = @{
    id = $id; code = $code; fault = $fault
    out = [Convert]::ToBase64String($out); err = [Convert]::ToBase64String($err)
  } | ConvertTo-Json -Compress
  $writer.WriteLine([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($answer)))
}

function Invoke-Request([string]$request) {
  $id = $null
  $failure = 'start'
  try {
    $req = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($request)) | ConvertFrom-Json
    $id = $req.id
    if ($req.op -eq 'processes') {
      Import-Toolhelp
      Send-Text $id ([AidevbridgeToolhelp]::All())
      return
    }
    if ($req.op -eq 'interrupts') {
      Import-Toolhelp
      Send-Text $id "$([AidevbridgeToolhelp]::HearCtrlC())"
      return
    }
    if ($req.op -eq 'folders') { Send-Text $id (Get-Folders $req.path ([bool]$req.hidden)); return }
    if ($req.op -eq 'drives') { Send-Text $id (Get-Drives); return }
    if ($req.op -eq 'mkdir') { Send-Text $id (New-Folder $req.parent $req.name); return }
    $path = Find-Program $req.file
    if (-not $path) { Send-Answer $id 0 $none $none 'missing'; return }
    $psi = New-Object Diagnostics.ProcessStartInfo
    $psi.FileName = $path
    $psi.Arguments = $req.args
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    $psi.RedirectStandardInput = $true
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $p = [Diagnostics.Process]::Start($psi)
    # From here on even a failed request may already have changed a session.
    $failure = 'output'
    $p.StandardInput.Close()
    $ob = New-Object IO.MemoryStream
    $eb = New-Object IO.MemoryStream
    $ot = $p.StandardOutput.BaseStream.CopyToAsync($ob)
    $et = $p.StandardError.BaseStream.CopyToAsync($eb)
    $fault = $null
    if ($p.WaitForExit([int]$req.ms)) { $p.WaitForExit(); $code = $p.ExitCode }
    else { try { $p.Kill() } catch {}; $code = 0; $fault = 'deadline' }
    # Both together: a child of the program that lives on keeps both open,
    # and the app waits three seconds past the deadline for this answer.
    [void][Threading.Tasks.Task]::WaitAll([Threading.Tasks.Task[]]@($ot, $et), 2000)
    Send-Answer $id $code $ob.ToArray() $eb.ToArray() $fault
  } catch {
    Send-Answer $id 0 $none ([Text.Encoding]::UTF8.GetBytes($_.Exception.Message)) $failure
  }
}

$writer.WriteLine('READY')
$ready = $?
