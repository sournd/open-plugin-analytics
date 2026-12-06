# Open Plugin Analytics: the installer client for Windows.
# Follows SPEC.md 0.1 (sections 4, 5.5 and 6.1). Apache License 2.0. See LICENSE-APACHE-2.0 and NOTICE at the root of the repository.
# Works in Windows PowerShell 5.1 and in PowerShell 7.
#
# Call it from your installer's own scripts:
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File opa-install.ps1 -Action started  -Product example-synth -Developer example-audio -Key YOUR_PROJECT_KEY -Version 1.4.0
#   powershell -NoProfile -ExecutionPolicy Bypass -File opa-install.ps1 -Action finished -Product example-synth -Developer example-audio -Key YOUR_PROJECT_KEY -Version 1.4.0 -Formats vst3,aax
#   powershell -NoProfile -ExecutionPolicy Bypass -File opa-install.ps1 -Action failed   -Product example-synth -Developer example-audio -Key YOUR_PROJECT_KEY -Version 1.4.0 -Reason disk_full
#
# What it does:
#   - Creates the Install ID in the file the product's own client reads, so one installation is counted once.
#   - Sends one event (install_started, install_finished, install_failed or uninstalled) with kind "installer".
#   - Under opt_in, which is the default, it sends nothing unless you pass -Consent granted, or the person
#     has already agreed on this machine. Pass -Consent only when the person chose it in your installer.
#   - It never fails your installer: it always exits 0, sends at most once, waits 8 seconds at most and says
#     nothing unless you pass -Verbose. What it says then goes to standard error, one whole line each.
#   - With -DevMode, for your own machines, it says what it does and prints the batch, sends the channel as
#     "dev" whatever -Channel says, and keeps its files in <developer>\opa-dev, where the product's client
#     looks when it is in dev mode too. (PowerShell keeps the name -Debug for itself.)
#
# The files live under %APPDATA% of the account that runs this script. An installer that asks for
# administrator rights with another account's password runs as that other account: start this script as the
# original user (in Inno Setup, the runasoriginaluser flag).
#
# Environment: OPA_REMOTE replaces the remote for a test. OPA_DEBUG=1 is the same as -DevMode.
# DO_NOT_TRACK=1 is treated as denied.

[CmdletBinding()]
param(
    [Parameter(Position = 0)] [string] $Action = '',
    [string] $Product = '',
    [string] $Developer = '',
    [string] $Key = '',
    [string] $Remote = '',
    [string] $Version = '',
    [string] $ConsentModel = 'opt_in',
    [string] $Consent = '',
    [string[]] $Formats = @(),
    [string] $Seconds = '',
    [string] $Reason = '',
    [string] $Channel = '',
    [switch] $ShareAcrossProducts,
    [switch] $DevMode,
    [string] $DataRoot = ''
)

$ErrorActionPreference = 'Stop'

$devModeOn = $DevMode.IsPresent -or ($env:OPA_DEBUG -eq '1')
if ($devModeOn) { $VerbosePreference = 'Continue' }

# The lines do not go through PowerShell's verbose stream: its host breaks them at the width of the window,
# 80 characters when there is none, which cuts the batch that dev mode prints in the middle.
$speaks = $VerbosePreference -ne 'SilentlyContinue'

function Say([string] $line) {
    if ($speaks) { [Console]::Error.WriteLine("opa: $line") }
}

function Stop-Quietly([string] $why) {
    Say $why
    exit 0
}

function Test-Whole([string] $value, [string] $pattern) {
    return [regex]::IsMatch($value, "^(?:$pattern)$", [System.Text.RegularExpressions.RegexOptions]::CultureInvariant)
}

try {
    $slug = '[a-z0-9][a-z0-9-]{0,63}'
    $installIdPattern = '[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}'

    switch -CaseSensitive ($Action) {
        'started'     { $event = 'install_started' }
        'finished'    { $event = 'install_finished' }
        'failed'      { $event = 'install_failed' }
        'uninstalled' { $event = 'uninstalled' }
        default       { Stop-Quietly 'the first argument must be started, finished, failed or uninstalled' }
    }

    if (-not ($Product -cmatch "^$slug$"))   { Stop-Quietly '-Product must be a slug' }
    if (-not ($Developer -cmatch "^$slug$")) { Stop-Quietly '-Developer must be a slug' }

    # --- the remote (SPEC.md 6.1) ------------------------------------------------------------------------

    if ($env:OPA_REMOTE) {
        $Remote = $env:OPA_REMOTE
    }
    elseif (-not $Remote -and $Key) {
        if (-not (Test-Whole $Key '[A-Za-z0-9_-]{1,128}')) { Stop-Quietly '-Key is not a project key' }
        $Remote = "https://audiopluginanalytics.com/in/$Key"
    }

    if (-not (Test-Whole $Remote 'https?://[\]\[A-Za-z0-9._~:/?#@!$&()*+,;=%-]{1,2000}')) { Stop-Quietly 'no usable remote: pass -Key or -Remote' }

    $authority = ($Remote -replace '^[a-zA-Z]+://', '') -replace '[/?#].*$', ''

    if (-not $authority -or $authority.Contains('@')) { Stop-Quietly 'the remote is not a valid address' }

    if ($authority.StartsWith('[')) {
        $remoteHost = ($authority -replace '^(\[[^\]]*\]).*$', '$1').ToLowerInvariant()
    }
    else {
        $remoteHost = ($authority -split ':')[0].ToLowerInvariant()
    }

    if (-not $Remote.ToLowerInvariant().StartsWith('https://')) {
        if (@('localhost', '127.0.0.1', '[::1]') -notcontains $remoteHost) {
            Stop-Quietly 'plain HTTP is allowed only for localhost, 127.0.0.1 and [::1]'
        }
    }

    # --- the files ---------------------------------------------------------------------------------------

    if (-not $DataRoot) { $DataRoot = $env:APPDATA }
    if (-not $DataRoot) { Stop-Quietly 'no data folder' }

    # Dev mode keeps to a folder of its own, so it never shares an Install ID or a choice with a real installation.
    $folder = 'opa'
    if ($devModeOn) { $folder = 'opa-dev'; $Channel = 'dev' }

    $developerDir = Join-Path (Join-Path $DataRoot $Developer) $folder
    $productDir = Join-Path $developerDir $Product
    $installFile = Join-Path $productDir 'install.txt'
    if ($ShareAcrossProducts) { $installFile = Join-Path $developerDir 'install.txt' }
    $installerFile = Join-Path $productDir 'installer.txt'

    New-Item -ItemType Directory -Force -Path $productDir | Out-Null

    $noBom = New-Object System.Text.UTF8Encoding($false)

    function Read-Value([string] $file, [string] $name) {
        if (-not (Test-Path -LiteralPath $file)) { return '' }

        foreach ($line in [System.IO.File]::ReadAllLines($file)) {
            if ($line.StartsWith("$name=")) { return $line.Substring($name.Length + 1).Trim() }
        }

        return ''
    }

    function Write-Lines([string] $file, [string[]] $lines) {
        $temp = "$file.$PID"
        [System.IO.File]::WriteAllText($temp, (($lines -join "`n") + "`n"), $noBom)
        Move-Item -LiteralPath $temp -Destination $file -Force
    }

    # --- the Install ID (SPEC.md 5.4): sixteen random bytes, nothing about the machine --------------------

    function New-InstallId {
        $bytes = New-Object byte[] 16
        $random = [System.Security.Cryptography.RandomNumberGenerator]::Create()
        $random.GetBytes($bytes)
        $random.Dispose()

        $bytes[6] = ($bytes[6] -band 0x0f) -bor 0x40
        $bytes[8] = ($bytes[8] -band 0x3f) -bor 0x80

        $hex = -join ($bytes | ForEach-Object { $_.ToString('x2') })
        return ('{0}-{1}-{2}-{3}-{4}' -f $hex.Substring(0, 8), $hex.Substring(8, 4), $hex.Substring(12, 4), $hex.Substring(16, 4), $hex.Substring(20, 12))
    }

    $installId = Read-Value $installFile 'install_id'
    $stored = Read-Value $installFile 'consent'
    if (@('granted', 'denied') -cnotcontains $stored) { $stored = 'unset' }
    $before = $stored
    $changed = $false

    if (-not (Test-Whole $installId $installIdPattern)) {
        $installId = New-InstallId
        if (-not (Test-Whole $installId $installIdPattern)) { Stop-Quietly 'no random source' }
        $changed = $true
    }

    # What the person chose in the installer, when the installer asked.
    if (@('granted', 'denied') -ccontains $Consent) {
        if ($stored -ne $Consent) { $stored = $Consent; $changed = $true }
    }
    elseif ($Consent) {
        Say '-Consent must be granted or denied: ignored'
    }

    if ($changed) { Write-Lines $installFile @("install_id=$installId", "consent=$stored") }

    if ($devModeOn) { Say "dev mode. Channel dev, files in $productDir" }
    Say "install id $installId, consent $stored"

    # --- may anything be sent? (SPEC.md section 4) --------------------------------------------------------

    $now = [int64] [Math]::Floor(([DateTime]::UtcNow - [DateTime]::new(1970, 1, 1, 0, 0, 0, [DateTimeKind]::Utc)).TotalSeconds)
    $sentBefore = Read-Value $installerFile 'sent'

    if ($env:DO_NOT_TRACK -eq '1') { Stop-Quietly 'DO_NOT_TRACK is set: nothing sent' }

    if ($stored -eq 'denied') {
        # Promise P4. If this installer sent something before the person said no, it owes one opt_out. Then silence.
        $owesOptOut = ($before -ne 'denied') -and ($sentBefore -eq '1')
        Remove-Item -LiteralPath $installerFile -Force -ErrorAction SilentlyContinue

        if ($owesOptOut) { $event = 'opt_out' } else { Stop-Quietly 'the person said no: nothing sent' }
    }
    elseif ($stored -eq 'unset' -and $ConsentModel -cne 'notice') {
        Stop-Quietly 'opt_in and no consent yet: nothing sent'
    }

    # --- the event ---------------------------------------------------------------------------------------

    $props = [ordered] @{}

    switch ($event) {
        'install_started' {
            Write-Lines $installerFile @("start=$now", 'sent=1')
        }
        'install_finished' {
            # Typed inside PowerShell, vst3,aax arrives as two values. From an installer it arrives as one.
            $formatList = ($Formats -join ',')

            if (-not (Test-Whole $formatList '[a-z0-9]+(,[a-z0-9]+){0,15}')) { Stop-Quietly '-Formats must be a list such as vst3,aax' }

            $props['formats'] = $formatList

            if (Test-Whole $Seconds '[0-9]{1,6}') {
                $props['seconds'] = [int] $Seconds
            }
            else {
                $start = Read-Value $installerFile 'start'

                if ((Test-Whole $start '[0-9]{1,12}') -and ($now -ge [int64] $start) -and (($now - [int64] $start) -lt 86400)) {
                    $props['seconds'] = [int] ($now - [int64] $start)
                }
            }

            Write-Lines $installerFile @('sent=1')
        }
        'install_failed' {
            # Only one of your own fixed labels travels. An error message with a path in it becomes "other".
            if (-not (Test-Whole $Reason '[a-z0-9][a-z0-9_-]{0,63}')) { $Reason = 'other' }
            $props['reason'] = $Reason
            Write-Lines $installerFile @('sent=1')
        }
        'uninstalled' {
            Remove-Item -LiteralPath $installerFile -Force -ErrorAction SilentlyContinue
        }
    }

    $context = [ordered] @{ product = $Product; kind = 'installer' }
    if (Test-Whole $Version '[0-9A-Za-z.+_-]{1,32}') { $context['version'] = $Version }
    $context['install_id'] = $installId
    $context['os'] = 'windows'

    $osVersion = ''

    if ($env:OS -eq 'Windows_NT') {
        $build = [System.Environment]::OSVersion.Version
        $name = 'Windows 10'
        if ($build.Major -eq 10 -and $build.Build -ge 22000) { $name = 'Windows 11' }
        if ($build.Major -lt 10) { $name = 'Windows' }
        $osVersion = "$name $($build.Major).$($build.Minor).$($build.Build)"
    }

    if (Test-Whole $osVersion '[A-Za-z0-9. _-]{3,64}') { $context['os_version'] = $osVersion }
    if (Test-Whole $Channel $slug) { $context['channel'] = $Channel }

    $record = [ordered] @{ event = $event; ts = $now }
    if ($props.Count -gt 0) { $record['props'] = $props }

    $body = ConvertTo-Json -Compress -Depth 5 -InputObject ([ordered] @{ spec = '0.1'; context = $context; events = @($record) })

    if ($devModeOn) { Say "batch $body" }

    # --- one POST, no retry, no redirect, no cookies (SPEC.md 5.1 and 6.1) -------------------------------

    $status = 'no answer'

    try {
        [System.Net.ServicePointManager]::SecurityProtocol = [System.Net.ServicePointManager]::SecurityProtocol -bor [System.Net.SecurityProtocolType]::Tls12

        $request = [System.Net.HttpWebRequest] [System.Net.WebRequest]::Create($Remote)
        $request.Method = 'POST'
        $request.ContentType = 'application/json'
        $request.Accept = 'application/json'
        $request.UserAgent = 'opa-installer/0.1'
        $request.Headers.Add('Accept-Language', 'en')
        $request.AllowAutoRedirect = $false
        $request.Timeout = 8000
        $request.ReadWriteTimeout = 8000

        $bytes = [System.Text.Encoding]::UTF8.GetBytes($body)
        $request.ContentLength = $bytes.Length

        $stream = $request.GetRequestStream()
        $stream.Write($bytes, 0, $bytes.Length)
        $stream.Close()

        $response = $request.GetResponse()
        $status = [int] $response.StatusCode
        $response.Close()
    }
    catch {
        # An answer such as 400 or 429 arrives as an exception, sometimes wrapped in another one.
        $failure = $_.Exception

        while ($failure -and -not ($failure -is [System.Net.WebException])) { $failure = $failure.InnerException }

        if ($failure -and $failure.Response) {
            $status = [int] $failure.Response.StatusCode
            $failure.Response.Close()
        }
    }

    Say "$event sent to ${remoteHost}: $status"
}
catch {
    # Analytics must never break an installer.
    Say "stopped: $($_.Exception.Message)"
}

exit 0
