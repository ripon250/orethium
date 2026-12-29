#requires -Version 7.4
# Windows test network only. The launcher never accepts a command-line secret.
[CmdletBinding()]
param(
    [ValidateRange(1024,65519)][int]$BasePort=25100,
    [ValidateRange(1024,65535)][int]$SitePort=20028,
    [ValidateRange(0,65535)][int]$ReaderPort=0,
    [ValidateRange(0,65535)][int]$GatewayPort=0,
    [ValidateSet(4,7)][int]$Seats=4,
    [string]$DataDirectory=(Join-Path $env:LOCALAPPDATA 'Orethium\private-devnet-28'),
    [string]$Downloads,
    [string]$ManifestSHA256,
    [string]$Fund,
    [ValidateRange(1,9007199254740991)][long]$Sequence=1,
    [switch]$EnableLocalFaucet,
    [switch]$EnableMarketArchive,
    [switch]$Initialize
)
$ErrorActionPreference='Stop'
if (-not $IsWindows) { throw 'Use the native CLI and your own secret manager outside Windows.' }
if ($SitePort -ge $BasePort -and $SitePort -lt $BasePort+17) {throw 'Choose a separate site port.'}
foreach ($extraPort in @($ReaderPort,$GatewayPort)) {
    if ($extraPort -and ($extraPort -lt 1024 -or $extraPort -eq $SitePort -or ($extraPort -ge $BasePort -and $extraPort -lt $BasePort+17))) {
        throw 'Choose a distinct unprivileged reader or gateway port outside the committee range.'
    }
}
if ($ReaderPort -and $GatewayPort -eq $ReaderPort) {throw 'The reader and gateway need different ports.'}
if ($EnableLocalFaucet -and $Seats -ne 4) {throw 'The browser faucet is for the private four-seat Devnet only.'}
if ($Downloads -or $ManifestSHA256) {
    if (!$Downloads -or $ManifestSHA256 -cnotmatch '^[a-f0-9]{64}$') {throw 'Supply a release directory and an independently verified lowercase SHA-256 digest.'}
    $Downloads=(Resolve-Path -LiteralPath $Downloads).ProviderPath
    if (!(Test-Path -LiteralPath $Downloads -PathType Container)) {throw 'Missing catalog directory.'}
}
$exe=Join-Path $PSScriptRoot 'rust/target/release/oth.exe'
$pin=Get-Content -LiteralPath (Join-Path $PSScriptRoot 'network/release-pin.mjs') -Raw
if ($pin -cnotmatch "^\s*export const windowsPin = '([a-f0-9]{64})'\s*;\s*$" -or (Get-FileHash -LiteralPath $exe -Algorithm SHA256).Hash -ne $Matches[1]) { throw 'Use the authenticated Windows x64 executable supplied with this checkout.' }
$dir=[IO.Path]::GetFullPath($DataDirectory)
$path=Join-Path $dir 'devnet.dpapi'
$homeDir=Join-Path $dir 'validators'
$meta=Join-Path $dir 'public.json'
function Start-OrethiumNativeProcess([string[]]$Arguments,[bool]$WithSecret) {
    $info=[Diagnostics.ProcessStartInfo]::new($exe)
    $info.UseShellExecute=$false
    $info.CreateNoWindow=$true
    $info.RedirectStandardInput=$true
    $info.RedirectStandardOutput=$true
    $info.StandardInputEncoding=[Text.UTF8Encoding]::new($false)
    foreach($variable in @('OTH_SITE_DOWNLOADS','OTH_SITE_CATALOG_SHA256','OTH_SITE_DATA','OTH_MARKET_ARCHIVE')) { [void]$info.Environment.Remove($variable) }
    if ($Arguments[0] -eq 'site') { $info.Environment['OTH_SITE_DATA']=$dir }
    if ($Arguments[0] -eq 'site' -and $EnableMarketArchive) { $info.Environment['OTH_MARKET_ARCHIVE']='1' }
    if ($Arguments[0] -eq 'site' -and $Downloads) {
        $info.Environment['OTH_SITE_DOWNLOADS']=$Downloads
        $info.Environment['OTH_SITE_CATALOG_SHA256']=$ManifestSHA256
    }
    foreach ($item in $Arguments) { $info.ArgumentList.Add($item) }
    foreach ($name in @('OTH_KEY_PASSWORD','OTH_POOL_PASSWORD')) { [void]$info.Environment.Remove($name) }
    $process=[Diagnostics.Process]::Start($info)
    try {
        if ($WithSecret) {
            $protected=Get-Content -LiteralPath $path -Raw | ConvertTo-SecureString
            $secret=[Net.NetworkCredential]::new('', $protected).Password
            try { $process.StandardInput.WriteLine($secret);$process.StandardInput.Flush() }
            finally { $secret=$null; $protected.Dispose() }
        }
        if ('--supervised' -notin $Arguments) { $process.StandardInput.Close() }
        $first=$process.StandardOutput.ReadLineAsync()
        if (-not $first.Wait(120000) -or -not $first.Result) { throw 'Startup failed. Check ports, storage and enrollment.' }
        $message=$first.Result|ConvertFrom-Json
        if ('--supervised' -notin $Arguments) {
            if (-not $process.WaitForExit(60000) -or $process.ExitCode -ne 0) { throw 'Command incomplete. Reconcile before retrying.' }
        }
        return @{Process=$process;Message=$message}
    } catch {
        $process.StandardInput.Close()
        throw
    }
}
if ($Initialize) {
    if ($Fund -or (Test-Path -LiteralPath $dir)) {throw 'Initialization needs an absent dedicated directory. Never replace an existing enrollment.'}
    [void][IO.Directory]::CreateDirectory($dir)
    $secure=ConvertTo-SecureString ([Convert]::ToHexString([Security.Cryptography.RandomNumberGenerator]::GetBytes(48))) -AsPlainText -Force
    try { $sealed=ConvertFrom-SecureString $secure; [IO.File]::WriteAllText($path,$sealed) } finally { $secure.Dispose() }
    $enrollment=(Start-OrethiumNativeProcess @('node','init',$homeDir,"$Seats","$BasePort") $true).Message
    if ($enrollment.genesis -cnotmatch '^[0-9a-f]{64}$' -or $enrollment.commitment -cnotmatch '^[0-9a-f]{64}$') {throw 'Invalid enrollment.'}
    [IO.File]::WriteAllText($meta,(@{genesis=$enrollment.genesis;commitment=$enrollment.commitment;seats=$Seats;basePort=$BasePort}|ConvertTo-Json))
}
$roster=Get-Content -LiteralPath $meta -Raw | ConvertFrom-Json
if ($roster.basePort -ne $BasePort -or $roster.seats -ne $Seats -or $roster.commitment -cnotmatch '^[a-f0-9]{64}$' -or $roster.genesis -cnotmatch '^[a-f0-9]{64}$') {throw 'Configuration mismatch. Check the original enrollment.'}
if ($Fund) {
    (Start-OrethiumNativeProcess @('cluster','fund',$homeDir,$roster.commitment,$Fund,"$Sequence") $true).Message | ConvertTo-Json -Depth 6
    return
}
$group=$null
$site=$null
$reader=$null
$gateway=$null
try {
    $group=Start-OrethiumNativeProcess @('cluster','serve',$homeDir,$roster.commitment,'--supervised') $true
    if ($group.Message.genesis -cne $roster.genesis -or -not $group.Message.ready -or $group.Message.seats -ne $Seats -or $group.Message.rpcPort -ne ($BasePort+10)) {throw 'Enrollment mismatch.'}
    $ports=(0..($Seats-1) | ForEach-Object { $BasePort+10+$_ }) -join ','
    $argsForSite=@('site',$roster.genesis,$ports,"$SitePort")
    if ($EnableLocalFaucet) { $argsForSite+=@('--local-faucet',$homeDir,$roster.commitment) }
    $site=Start-OrethiumNativeProcess ($argsForSite+@('--supervised')) ([bool]$EnableLocalFaucet)
    if ($site.Message.genesis -cne $roster.genesis -or $site.Message.suite -ne 4 -or $site.Message.publicLaunch -ne $false) {throw 'Unexpected site policy.'}
    # Each listener owns a separate pinned replica. Limit its upstreams to
    # four even on a seven-seat committee. The site follows all seven seats.
    $sources=(0..3 | ForEach-Object { $BasePort+10+$_ }) -join ','
    if ($ReaderPort) {
        $reader=Start-OrethiumNativeProcess @('reader',$roster.genesis,$sources,"$ReaderPort",'--supervised') $false
        if ($reader.Message.genesis -cne $roster.genesis -or $reader.Message.port -ne $ReaderPort -or $reader.Message.writable) {throw 'Unexpected reader policy.'}
        Write-Output "Read-only replica http://127.0.0.1:$ReaderPort/api/status"
    }
    if ($GatewayPort) {
        $gateway=Start-OrethiumNativeProcess @('gateway',$roster.genesis,$sources,"$GatewayPort",'--supervised') $false
        if ($gateway.Message.genesis -cne $roster.genesis -or $gateway.Message.port -ne $GatewayPort -or $gateway.Message.writable -ne $true) {throw 'Unexpected gateway policy.'}
        Write-Output "Signed payment gateway http://127.0.0.1:$GatewayPort/rpc"
    }
    Write-Output "Orethium local Devnet http://127.0.0.1:$SitePort/"
    Write-Output "Genesis $($roster.genesis)"
    while (-not $group.Process.HasExited -and -not $site.Process.HasExited -and
           (!$reader -or !$reader.Process.HasExited) -and (!$gateway -or !$gateway.Process.HasExited)) { Start-Sleep -Milliseconds 500 }
    throw 'A supervised service exited. Check the logs before restarting.'
} finally {
    foreach ($service in @($gateway,$reader,$site,$group)) {
        if ($service) { $service.Process.StandardInput.Close(); [void]$service.Process.WaitForExit(5000); $service.Process.Dispose() }
    }
}
