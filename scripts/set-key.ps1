# Puts an API key into the live app's settings on Azure (web app
# "plannedplates", resource group "plannedplates").
#
# Run it yourself in a PowerShell window:
#     D:\Projects\plannedplates\scripts\set-key.ps1 Anthropic
#     D:\Projects\plannedplates\scripts\set-key.ps1 Resend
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
# Do NOT deploy until this script says the site is answering (docs/hosting.md:
# no deploy within 5 minutes of a setting change).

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
        $out = (& $azPython -IBm azure.cli @azArgs 2>&1 | Out-String)
        $code = $LASTEXITCODE
    } finally {
        $ErrorActionPreference = $old
    }
    if ($secret) { $out = $out.Replace($secret, '[the key]') }
    if ($code -ne 0) { throw "az $($azArgs[0..2] -join ' ') failed:`n$out" }
    return $out
}

function Get-Status($err) {
    if ($err.Exception.Response) { return [int]$err.Exception.Response.StatusCode }
    return $null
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
    try {
        Invoke-RestMethod -Uri 'https://api.anthropic.com/v1/models?limit=1' -Headers @{
            'x-api-key'         = $key
            'anthropic-version' = '2023-06-01'
        } | Out-Null
    } catch {
        throw "Anthropic did not accept the key (HTTP $(Get-Status $_)). Nothing was changed."
    }
} else {
    # A key that may only send cannot read anything, so the probe is an email
    # with nothing in it: Resend checks the key first, then rejects the empty
    # email with 422. No email is sent.
    $status = 200
    try {
        Invoke-RestMethod -Method Post -Uri 'https://api.resend.com/emails' -ContentType 'application/json' `
            -Headers @{ Authorization = "Bearer $key" } -Body '{}' | Out-Null
    } catch {
        $status = Get-Status $_
    }
    if ($status -ne 422) {
        throw "Resend did not accept the key (HTTP $status, expected 422 for an empty email). Nothing was changed."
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
Write-Host "Done. The site is answering and is using the new $Provider key."
