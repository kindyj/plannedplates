# Puts an API key into the live app's settings on Azure (web app
# "plannedplates", resource group "plannedplates").
#
# Run it yourself, with PowerShell 7, as its own process:
#     pwsh -NoProfile -File D:\Projects\plannedplates\scripts\set-key.ps1 Anthropic
#     pwsh -NoProfile -File D:\Projects\plannedplates\scripts\set-key.ps1 Resend
# Its own process means nothing the script held is left in your session when
# it ends. Windows PowerShell 5.1 refuses to run script files on this machine.
#
# Anthropic sets ANTHROPIC_API_KEY (meal suggestions). Resend sets
# RESEND_API_KEY and MAIL_FROM (sign-up and password emails).
#
# The key is typed (or pasted) at a hidden prompt, so it never appears on
# screen, in a command line or in shell history. It reaches `az` through a
# file that only this Windows account can read, and that file is deleted
# before the script ends.
#
# What it does, in order:
#   1. Asks the provider whether the key works. A refused key is not uploaded.
#      Then refuses if a deploy is running or finished in the last 2 minutes.
#   2. Saves the setting. This restarts the app (about a minute).
#   3. Reads the setting back and compares it with what was typed, without
#      printing either.
#   4. Waits until the site answers again.
#
# Do NOT deploy for 5 minutes after this script saves the setting
# (docs/hosting.md).

param(
    [Parameter(Mandatory = $true, Position = 0)]
    [ValidateSet('Anthropic', 'Resend')]
    [string]$Provider,

    # Skips the check that no deploy is under way. Only for an emergency key
    # change while Kudu cannot be reached: a deploy running meanwhile is cut off.
    [switch]$SkipDeployCheck
)

$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$group = 'plannedplates'
$app = 'plannedplates'
# The app's own azurewebsites.net address answers 403 to everyone but
# Cloudflare, so the check goes through the public address.
$site = 'https://plannedplates.com/'

if ($Provider -eq 'Anthropic') {
    $setting = 'ANTHROPIC_API_KEY'
    $prefix = 'sk-ant-'
    $extra = @{}
} else {
    $setting = 'RESEND_API_KEY'
    $prefix = 're_'
    # The sending domain verified at Resend is mail.plannedplates.com.
    $extra = @{ MAIL_FROM = 'PlannedPlates <hello@mail.plannedplates.com>' }
}

# az is run as its own python.exe, which is all az.cmd does. PowerShell starts
# a .cmd through cmd /c with nested quotes, and a cmd AutoRun line in the
# registry can choke on those ("... was unexpected at this time").
$azCmd = (Get-Command az.cmd -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1).Source
if (-not $azCmd) { throw 'The Azure CLI (az) is not installed or not on PATH.' }
$azPython = Join-Path (Split-Path -Parent (Split-Path -Parent $azCmd)) 'python.exe'
if (-not (Test-Path $azPython)) { throw "Cannot find the Azure CLI's python.exe at $azPython." }
$env:AZ_INSTALLER = 'MSI'

# Runs az and returns its output with the key blanked out, so that nothing az
# says, an error included, can put the key on screen.
function Invoke-Az([string[]]$azArgs, [string]$secret) {
    $old = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'   # az writes warnings to stderr
    try {
        $all = @(& $azPython -IBm azure.cli @azArgs 2>&1)
        $code = $LASTEXITCODE
    } finally {
        $ErrorActionPreference = $old
    }
    # What az printed, apart from what it wrote to its error stream: a warning
    # there must not be mistaken for the answer.
    $out = ($all | Where-Object { $_ -isnot [System.Management.Automation.ErrorRecord] } | Out-String)
    if ($secret) { $out = $out.Replace($secret, '[the key]') }
    if ($code -ne 0) {
        $said = ($all | Out-String)
        if ($secret) {
            $said = $said.Replace($secret, '[the key]')
            # PowerShell can shorten a long line, leaving part of the key that
            # the replacement above no longer matches.
            $piece = [Math]::Min(8, $secret.Length)
            if ($said.Contains($secret.Substring(0, $piece)) -or $said.Contains($secret.Substring($secret.Length - $piece))) {
                $said = '[what az said is withheld: it held part of the key]'
            }
        }
        throw "az $($azArgs[0..2] -join ' ') failed:`n$said"
    }
    return $out
}

# Sends one request and returns its status and body. HttpClient does not throw
# on an error status. Invoke-RestMethod does, and on PowerShell 7 the error it
# records holds the request's headers, the key among them, where Get-Error
# prints them for as long as the session lives.
Add-Type -AssemblyName System.Net.Http
function Send-Probe([string]$uri, [hashtable]$headers) {
    $client = [System.Net.Http.HttpClient]::new()
    $client.Timeout = [TimeSpan]::FromSeconds(30)
    $request = [System.Net.Http.HttpRequestMessage]::new([System.Net.Http.HttpMethod]::Get, $uri)
    try {
        foreach ($name in $headers.Keys) { [void]$request.Headers.TryAddWithoutValidation($name, [string]$headers[$name]) }
        $response = $client.SendAsync($request).GetAwaiter().GetResult()
        return @{ Status = [int]$response.StatusCode; Body = $response.Content.ReadAsStringAsync().GetAwaiter().GetResult() }
    } finally {
        $request.Dispose()
        $client.Dispose()
    }
}

# --- Signed in to Azure? ---------------------------------------------------
Invoke-Az @('account', 'show', '--query', 'name', '-o', 'tsv') $null | Out-Null

# --- The key ---------------------------------------------------------------
$secure = Read-Host -Prompt "$Provider API key" -AsSecureString
$key = [System.Net.NetworkCredential]::new('', $secure).Password.Trim()
if (-not $key) { throw 'The key was empty. Nothing was changed.' }
if ($key -match '\s') { throw 'The key contains a space or line break. Nothing was changed.' }
if (-not $key.StartsWith($prefix, [StringComparison]::Ordinal)) {
    throw "That does not look like a $Provider key (it should start with $prefix). Nothing was changed."
}

# --- 1. Does the provider accept it? ---------------------------------------
Write-Host "Asking $Provider whether the key works..."
if ($Provider -eq 'Anthropic') {
    $answer = Send-Probe 'https://api.anthropic.com/v1/models?limit=1' @{ 'x-api-key' = $key; 'anthropic-version' = '2023-06-01' }
    if ($answer.Status -ne 200) {
        throw "Anthropic did not accept the key (HTTP $($answer.Status)). Nothing was changed."
    }
} else {
    # Listing domains: a full-access key gets 200. A key that may only send is
    # a real key that may not read, and Resend says so with 401 and the error
    # name restricted_api_key. A key Resend does not know gets neither.
    $answer = Send-Probe 'https://api.resend.com/domains' @{ Authorization = "Bearer $key" }
    $sendOnly = ($answer.Status -eq 401 -and $answer.Body -match 'restricted_api_key')
    if ($answer.Status -ne 200 -and -not $sendOnly) {
        throw "Resend did not accept the key (HTTP $($answer.Status)). Nothing was changed."
    }
}
Write-Host '  It works.'

# --- Is a deploy under way? ------------------------------------------------
# Saving a setting restarts Kudu, the build service, and a build running then
# is cut off and the site fails to start.
if ($SkipDeployCheck) {
    Write-Warning 'Not checking whether a deploy is under way (-SkipDeployCheck). If one is, saving the setting cuts it off, and the site is down until it is deployed again.'
} else {
    $tokenOut = Invoke-Az @('account', 'get-access-token', '--resource', 'https://appservice.azure.com',
                            '--query', 'accessToken', '-o', 'tsv') $null
    $kuduToken = $tokenOut -split "\r?\n" | Where-Object { $_ -match '^[A-Za-z0-9._-]{100,}$' } | Select-Object -Last 1
    $tokenOut = $null
    try {
        $deploys = Invoke-RestMethod -Uri "https://$app.scm.azurewebsites.net/api/deployments" `
            -Headers @{ Authorization = "Bearer $kuduToken" } -TimeoutSec 30
    } catch {
        throw 'Could not ask Kudu whether a deploy is under way. Nothing was changed. In an emergency, run again with -SkipDeployCheck.'
    } finally {
        $kuduToken = $null
    }
    # PowerShell 7 turns Kudu's times into DateTime values; 5.1 leaves them as text.
    function ConvertTo-Utc($when) {
        if ($when -is [DateTime]) { return $when.ToUniversalTime() }
        return [DateTimeOffset]::Parse([string]$when, [Globalization.CultureInfo]::InvariantCulture).UtcDateTime
    }
    $now = [DateTime]::UtcNow
    foreach ($d in @($deploys)) {
        $received = ConvertTo-Utc $d.received_time
        if (-not $d.complete -and ($now - $received).TotalMinutes -lt 30) {
            throw "A deploy received at $($received.ToString('u')) is still running, and saving a setting now would cut it off. Nothing was changed. Try again when it has finished."
        }
        if ($d.complete -and $d.end_time) {
            $ended = ConvertTo-Utc $d.end_time
            if (($now - $ended).TotalMinutes -lt 2) {
                throw "A deploy finished at $($ended.ToString('u')) and the app is restarting. Nothing was changed. Try again in two minutes."
            }
        }
    }
}

# --- 2. Save the setting ---------------------------------------------------
# az reads the settings from a file ("@path"), so the key is never an argument
# of any process.
$tmp = Join-Path ([System.IO.Path]::GetTempPath()) ("plannedplates-key-" + [guid]::NewGuid().ToString('N') + '.json')
try {
    [System.IO.File]::WriteAllText($tmp, '{}', [System.Text.UTF8Encoding]::new($false))
    icacls $tmp /inheritance:r /grant:r "${env:USERNAME}:(R,W)" | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Could not make the temporary file private. Nothing was changed.' }
    $settings = @{ $setting = $key } + $extra
    [System.IO.File]::WriteAllText($tmp, ($settings | ConvertTo-Json -Compress), [System.Text.UTF8Encoding]::new($false))

    Write-Host "Saving $setting on $app (this restarts the app)..."
    # --output none: without it az prints every setting's value, this one included.
    Invoke-Az @('webapp', 'config', 'appsettings', 'set', '-g', $group, '-n', $app,
                '--settings', "@$tmp", '--output', 'none') $key | Out-Null
} finally {
    if (Test-Path $tmp) { Remove-Item $tmp -Force }
}

# --- 3. Read it back -------------------------------------------------------
# An error from az is printed with the key blanked out, and a setting that
# holds the key and nothing else reads back as the blank alone.
$live = (Invoke-Az @('webapp', 'config', 'appsettings', 'list', '-g', $group, '-n', $app,
                     '--query', "[?name=='$setting'].value | [0]", '-o', 'tsv') $key).Trim()
if (-not [string]::Equals($live, '[the key]', [StringComparison]::Ordinal)) {
    throw 'The setting on Azure does not match the key that was typed. Check it in the Azure portal.'
}
Write-Host '  Azure now holds the new key.'

# --- 4. Wait for the site --------------------------------------------------
Write-Host 'Waiting for the site to come back...'
Start-Sleep -Seconds 20   # give the restart time to begin
$deadline = (Get-Date).AddMinutes(6)
$up = $false
while ((Get-Date) -lt $deadline) {
    try {
        $r = Invoke-WebRequest -Uri $site -UseBasicParsing -TimeoutSec 20
        if ($r.StatusCode -eq 200) { $up = $true; break }
    } catch { }
    Start-Sleep -Seconds 10
}
if (-not $up) {
    throw "The key was saved, but $site has not answered 200 in 6 minutes. Look at the app's log before doing anything else."
}

Write-Host ''
Write-Host "Done. The $Provider key is saved and the site is answering."
Write-Host 'Do not deploy for 5 minutes: the app and its build service are still restarting.'
