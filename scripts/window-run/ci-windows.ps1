# Run only on the disposable machine of windows-hosts.yml. The runner is
# elevated. WebView2 ignores the user data folder and DevTools arguments
# in that context, so the client runs as a separate standard user.
# https://learn.microsoft.com/microsoft-edge/webview2/concepts/security
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
if ($env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or $env:RUNNER_OS -ne 'Windows' -or
    $env:AIDEVBRIDGE_TEST_WINDOWS_HOST -ne '127.0.0.1' -or $env:AIDEVBRIDGE_TEST_WINDOWS_USER -ne 'abstandard') {
    throw 'This check requires the disposable Windows SSH fixture'
}

$random = [Security.Cryptography.RandomNumberGenerator]::GetBytes(32)
$password = ConvertTo-SecureString ('aA1!' + [Convert]::ToBase64String($random)) -AsPlainText -Force
New-LocalUser -Name abview -Password $password | Out-Null
Add-LocalGroupMember -SID 'S-1-5-32-545' -Member abview
$credential = [pscredential]::new("$env:COMPUTERNAME\abview", $password)

# The client needs only the debug binary, Node and the window scripts. It
# gets a new key for abstandard, never the key that also signs in as admin.
$stage = 'C:\ab-window'
New-Item -ItemType Directory -Path $stage | Out-Null
icacls.exe $stage /inheritance:r /grant '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' 'abview:(OI)(CI)RX' | Out-Null
New-Item -ItemType Directory -Path "$stage\logs", "$stage\window-run" | Out-Null
icacls.exe "$stage\logs" /grant 'abview:(OI)(CI)M' | Out-Null
Copy-Item -LiteralPath (Get-Command node.exe).Source, 'target\debug\aidevbridge.exe', 'scripts\headless-browser.mjs' -Destination $stage
Copy-Item -Path 'scripts\window-run\*.mjs' -Destination "$stage\window-run"
Set-Content -LiteralPath "$stage\host.pub" -Value $env:AIDEVBRIDGE_TEST_WINDOWS_HOST_KEY -Encoding ascii

# Process credentials change the token. Set the profile paths explicitly
# as well, so Node and the native client agree on the key and temp folder.
$client = {
    param([switch]$Prepare)
    $ErrorActionPreference = 'Stop'
    $PSNativeCommandUseErrorActionPreference = $true
    try {
        $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
        $principal = [Security.Principal.WindowsPrincipal]::new($identity)
        if ($principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
            throw 'The window check needs a standard user'
        }
        # The runner passes its own AppData folders to Start-Process.
        # Resolve the profile from the loaded account before starting Node.
        $sid = $identity.User.Value
        $entry = "HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\ProfileList\$sid"
        $profileDir = Get-ItemPropertyValue -LiteralPath $entry -Name ProfileImagePath
        if ((Split-Path -Leaf $profileDir) -ne 'abview') { throw 'Unexpected client profile' }
        $env:USERNAME = 'abview'
        $env:USERPROFILE = $env:HOME = $profileDir
        $env:HOMEDRIVE = Split-Path -Qualifier $profileDir
        $env:HOMEPATH = Split-Path -NoQualifier $profileDir
        $env:APPDATA = Join-Path $profileDir 'AppData\Roaming'
        $env:LOCALAPPDATA = Join-Path $profileDir 'AppData\Local'
        $env:TEMP = $env:TMP = Join-Path $env:LOCALAPPDATA 'Temp'
        $keys = Join-Path $env:USERPROFILE '.ssh'
        New-Item -ItemType Directory -Force -Path $keys, $env:TEMP | Out-Null
        $key = Join-Path $keys 'id_ed25519'
        if ($Prepare) {
            & "$env:SystemRoot\System32\OpenSSH\ssh-keygen.exe" -q -t ed25519 -N '' -f $key
            Copy-Item -LiteralPath "$key.pub" -Destination '.\logs\client.pub'
            exit 0
        }
        $env:AIDEVBRIDGE_TEST_WINDOWS_HOST = '127.0.0.1'
        $env:AIDEVBRIDGE_TEST_WINDOWS_USER = 'abstandard'
        $env:AIDEVBRIDGE_TEST_WINDOWS_KEY = $key
        $env:AIDEVBRIDGE_TEST_WINDOWS_HOST_KEY = Get-Content -LiteralPath '.\host.pub'
        & .\node.exe .\window-run\run.mjs --windows-host .\aidevbridge.exe *> .\logs\window.txt
    } catch {
        $_ | Out-String | Add-Content -LiteralPath '.\logs\window.txt'
        exit 1
    }
}
Set-Content -LiteralPath "$stage\client.ps1" -Value $client.ToString()
function Invoke-WindowClient([switch]$Prepare) {
    $arguments = @('-NoProfile', '-File', "$stage\client.ps1")
    if ($Prepare) { $arguments += '-Prepare' }
    $process = Start-Process -FilePath "$PSHOME\pwsh.exe" -WorkingDirectory $stage -Credential $credential `
        -LoadUserProfile -WindowStyle Hidden -Wait -PassThru -ArgumentList $arguments
    if (Test-Path -LiteralPath "$stage\logs\window.txt") { Get-Content -LiteralPath "$stage\logs\window.txt" }
    if ($process.ExitCode -ne 0) { throw "Window test process failed ($($process.ExitCode))" }
}
Invoke-WindowClient -Prepare
Get-Content -LiteralPath "$stage\logs\client.pub" | Add-Content -Encoding ascii "$env:ProgramData\ssh\abstandard_authorized_keys"
Invoke-WindowClient
if (-not (Select-String -Quiet -LiteralPath "$stage\logs\window.txt" -Pattern '^passed$')) {
    throw 'The Windows window run did not complete all steps'
}
