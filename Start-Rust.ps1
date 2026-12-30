#requires -Version 7.4
# Windows test network only. The launcher never accepts a command-line secret.
[CmdletBinding()]
param(
    [ValidateRange(1024,65519)][int]$BasePort=27200,
    [ValidateRange(1024,65535)][int]$SitePort=20039,
    [ValidateRange(0,65535)][int]$ReaderPort=0,
    [ValidateRange(0,65535)][int]$GatewayPort=0,
    [ValidateSet(4,7)][int]$Seats=4,
    [string]$DataDirectory=(Join-Path $env:LOCALAPPDATA 'Orethium\private-devnet-39'),
    [string]$Downloads,
    [string]$ManifestSHA256,
    [string]$Fund,
    [ValidateRange(1,9007199254740991)][long]$Sequence=1,
    [switch]$EnableLocalFaucet,
    [switch]$EnablePilotFaucet,
    [switch]$EnableMarketArchive,
    [ValidateRange(0,65535)][int]$PilotSitePort=0,
    [ValidateRange(0,65535)][int]$PilotRpcStart=0,
    [string]$PilotGenesis,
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
if ($EnablePilotFaucet -and $Seats -ne 7) {throw 'The pilot faucet requires a private seven-seat pilot.'}
if ($EnableLocalFaucet -and $Seats -ne 4) {throw 'The browser faucet is for the private four-seat Devnet only.'}
if ($PilotGenesis -or $PilotRpcStart -or $PilotSitePort) {
    if ($Seats -ne 4 -or $PilotGenesis -cnotmatch '^[a-f0-9]{64}$' -or $PilotRpcStart -lt 1024 -or $PilotRpcStart -gt 65529 -or $PilotSitePort -lt 1024) {throw 'Use a pinned seven-seat pilot with a distinct four-seat Devnet.'}
    $reserved=@($SitePort,$ReaderPort,$GatewayPort)+($BasePort..($BasePort+16))
    if ($PilotSitePort -in $reserved -or $PilotSitePort -in ($PilotRpcStart..($PilotRpcStart+6)) -or @($reserved | Where-Object {$_ -in ($PilotRpcStart..($PilotRpcStart+6))}).Count) {throw 'The two local networks need separate ports.'}
}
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
    foreach($variable in @('OTH_PILOT_LINK','OTH_SITE_DOWNLOADS','OTH_SITE_CATALOG_SHA256','OTH_SITE_DATA','OTH_MARKET_ARCHIVE')) { [void]$info.Environment.Remove($variable) }
    if ($Arguments[0] -eq 'devnet') { $info.Environment['OTH_SITE_DATA']=$dir }
    if ($Arguments[0] -eq 'devnet' -and $PilotGenesis) { $info.Environment['OTH_PILOT_LINK']="$PilotGenesis,$PilotRpcStart,$PilotSitePort" }
    if ($Arguments[0] -eq 'devnet' -and $EnableMarketArchive) { $info.Environment['OTH_MARKET_ARCHIVE']='1' }
    if ($Arguments[0] -eq 'devnet' -and $Downloads) {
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
        if (-not $first.Wait(450000) -or -not $first.Result) { throw 'Startup failed. Check ports, storage and enrollment.' }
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
$network=$null
try {
    $policy=if($EnablePilotFaucet){'--pilot-faucet'}elseif($EnableLocalFaucet){'--local-faucet'}else{'--no-faucet'}
    $network=Start-OrethiumNativeProcess @('devnet',$homeDir,$roster.commitment,$roster.genesis,"$BasePort","$Seats","$SitePort","$ReaderPort","$GatewayPort",$policy,'--supervised') $true
    $hello=$network.Message
    if ($hello.genesis -cne $roster.genesis -or $hello.ready -ne $true -or $hello.suite -ne 4 -or $hello.publicLaunch -ne $false -or $hello.seats -ne $Seats -or $hello.port -ne $SitePort -or $hello.reader -ne $ReaderPort -or $hello.gateway -ne $GatewayPort -or $hello.faucet -ne ([bool]($EnableLocalFaucet -or $EnablePilotFaucet))) {throw 'Unexpected native network policy.'}
    if ($ReaderPort) {Write-Output "Read-only replica http://127.0.0.1:$ReaderPort/api/status"}
    if ($GatewayPort) {Write-Output "Signed payment gateway http://127.0.0.1:$GatewayPort/rpc"}
    Write-Output "Orethium local Devnet http://127.0.0.1:$SitePort/"
    Write-Output "Genesis $($roster.genesis)"
    while (-not $network.Process.HasExited) { Start-Sleep -Milliseconds 500 }
    throw 'The native supervisor exited. Check service logs before restarting.'
} finally {
    if ($network) { $network.Process.StandardInput.Close(); [void]$network.Process.WaitForExit(10000); $network.Process.Dispose() }
}
