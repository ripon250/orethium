# PowerShell 7, Windows Android SDK, JDK 17. For a reviewed unsigned build only.
[CmdletBinding(DefaultParameterSetName='Sign')]
param(
    [Parameter(Mandatory)][ValidateSet('localwallet','phoneminer','portfolio')][string]$Name,
    [Parameter(Mandatory)][string]$UnsignedApk,
    [Parameter(Mandatory)][ValidatePattern('^[a-fA-F0-9]{64}$')][string]$InputSha256,
    [Parameter(Mandatory,ParameterSetName='Sign')][Parameter(ParameterSetName='Preflight')]
    [Parameter(Mandatory,ParameterSetName='VerifyRelease')]
    [ValidatePattern('^[a-fA-F0-9]{64}$')][string]$PublisherSha256,
    [Parameter(ParameterSetName='Preflight')][Parameter(Mandatory,ParameterSetName='VerifyRelease')]
    [ValidateNotNullOrEmpty()][string]$PublisherCertificate,
    [Parameter(ParameterSetName='Preflight')][Parameter(ParameterSetName='VerifyRelease')]
    [Parameter(ParameterSetName='Sign')]
    [ValidatePattern('^[a-fA-F0-9]{64}$')][string]$ReviewSha256,
    [Parameter(Mandatory,ParameterSetName='VerifyRelease')][switch]$VerifyRelease,
    [Parameter(Mandatory,ParameterSetName='VerifyDevelopment')][switch]$VerifyDevelopment,
    [Parameter(Mandatory,ParameterSetName='VerifyRelease')][Parameter(Mandatory,ParameterSetName='VerifyDevelopment')]
    [ValidateNotNullOrEmpty()][string]$SignedApk,
    [Parameter(Mandatory,ParameterSetName='VerifyRelease')][Parameter(Mandatory,ParameterSetName='VerifyDevelopment')]
    [ValidatePattern('^[a-fA-F0-9]{64}$')][string]$SignedSha256,
    [Parameter(Mandatory)][string]$BuildTools,
    [Parameter(Mandatory)][string]$Jdk,
    [Parameter(Mandatory,ParameterSetName='Sign')][string]$KeyStore,
    [Parameter(Mandatory,ParameterSetName='Sign')][ValidatePattern('^[a-zA-Z0-9._-]{1,128}$')][string]$Alias,
    [Parameter(Mandatory,ParameterSetName='Sign')][string]$OutputApk,
    [Parameter(Mandatory,ParameterSetName='Preflight')][switch]$Preflight
)
$ErrorActionPreference='Stop'
Set-StrictMode -Version Latest
$PSNativeCommandUseErrorActionPreference=$false
if($PSCmdlet.ParameterSetName -eq 'Preflight' -and !$Preflight){throw 'Explicit preflight switch required'}
if($Preflight -and ($PSBoundParameters.ContainsKey('PublisherCertificate') -ne $PSBoundParameters.ContainsKey('PublisherSha256'))){
    throw 'Supply both a public DER certificate and its independent publisher pin'
}
$developmentPin='669a772a0dd1615d9c3add646efa6dce20fdf7c1e366579203f412a5afb07cbb'
$verifyOnly=$PSCmdlet.ParameterSetName -in 'VerifyRelease','VerifyDevelopment'
if($verifyOnly -and !($VerifyRelease -or $VerifyDevelopment)){throw 'Explicit verification mode required'}
if($PublisherSha256 -eq $developmentPin){throw 'Refusing the local development certificate'}
# Development verification accepts only the established test certificate. It cannot
# be combined with production inputs or the signing parameter set.
$expectedSigner=if($VerifyDevelopment){$developmentPin}else{$PublisherSha256}
if($PSCmdlet.ParameterSetName -eq 'Sign' -and (!$env:OTH_PUBLISH_STORE_PASS -or !$env:OTH_PUBLISH_KEY_PASS)){
    throw 'Require OTH_PUBLISH_STORE_PASS and OTH_PUBLISH_KEY_PASS in the signing environment'
}
if(($VerifyRelease -or $PSCmdlet.ParameterSetName -eq 'Sign') -and !$ReviewSha256){
    throw 'Require the independently approved review SHA-256'
}
if($Preflight -and $ReviewSha256 -and !$PublisherCertificate){
    throw 'Review verification requires the public certificate and publisher pin'
}
# Refuse inherited JVM flags before they can influence inspection or signing.
foreach($variable in 'JAVA_TOOL_OPTIONS','JDK_JAVA_OPTIONS','_JAVA_OPTIONS'){
    if([Environment]::GetEnvironmentVariable($variable)){throw "Unset $variable before running APK tools"}
}
function Resolve-LocalFile([string]$Path){
    $item=Get-Item -LiteralPath $Path
    if($item -isnot [IO.FileInfo] -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)){
        throw 'Require a regular file'
    }
    return $item.FullName
}
# Use the same public-key checks before a credential-free rehearsal and
# after exporting the certificate from the actual signing alias.
function Confirm-PublisherCertificate([string]$Path,[string]$Pin){
    $file=Resolve-LocalFile $Path
    if((Get-Item -LiteralPath $file).Length -gt 64KB){throw 'Unexpected certificate size'}
    $der=[IO.File]::ReadAllBytes($file)
    if([Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($der)) -ne $Pin){
        throw 'Publisher certificate mismatch'
    }
    try {
        $type=[Security.Cryptography.X509Certificates.X509Certificate2]::GetCertContentType($der)
        if($type -ne [Security.Cryptography.X509Certificates.X509ContentType]::Cert){
            throw 'Unexpected certificate container'
        }
        $cert=[Security.Cryptography.X509Certificates.X509Certificate2]::new($der)
    } catch {throw 'Require one public DER certificate'}
    try {
        if($cert.HasPrivateKey -or $cert.GetCertHashString('SHA256') -ne $Pin){
            throw 'Require one public DER certificate'
        }
        $now=[datetime]::UtcNow
        if($cert.Subject -match 'Android Debug' -or $cert.NotBefore.ToUniversalTime() -gt $now -or
           $cert.NotAfter.ToUniversalTime() -le $now){
            throw 'Require a currently valid non-debug certificate'
        }
        $usage=$cert.Extensions['2.5.29.15']
        $basic=$cert.Extensions['2.5.29.19']
        if(($null -ne $basic -and $basic.CertificateAuthority) -or
           ($null -ne $usage -and !($usage.KeyUsages -band [Security.Cryptography.X509Certificates.X509KeyUsageFlags]::DigitalSignature))){
            throw 'Require a signing certificate for an end entity'
        }
        return $cert.NotAfter.ToUniversalTime().ToString('o')
    } finally { $cert.Dispose() }
}
$expiry=$null
if($VerifyRelease -or ($Preflight -and $PublisherCertificate)){
    $expiry=Confirm-PublisherCertificate $PublisherCertificate $PublisherSha256
}
$java=Resolve-LocalFile "$Jdk/bin/java.exe"
$signer=Resolve-LocalFile "$BuildTools/lib/apksigner.jar"
$aapt=Resolve-LocalFile "$BuildTools/aapt.exe"
$align=Resolve-LocalFile "$BuildTools/zipalign.exe"
$inputFile=Resolve-LocalFile $UnsignedApk
if((Get-Item -LiteralPath $inputFile).Length -gt 128MB){throw 'APK too large'}
if($verifyOnly){
    $signedInput=Resolve-LocalFile $SignedApk
    if((Get-Item -LiteralPath $signedInput).Length -gt 128MB){throw 'Signed APK too large'}
}
if($Preflight -or $verifyOnly){
    $work=[IO.Path]::GetTempPath()
} else {
    $store=Resolve-LocalFile $KeyStore
    $dest=$ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($OutputApk)
    if([IO.Path]::GetExtension($dest) -ine '.apk' -or (Test-Path -LiteralPath $dest)){
        throw 'Select a fresh output APK filename'
    }
    $work=[IO.Path]::GetDirectoryName($dest)
}
# Failed signature verification alone cannot distinguish an unsigned APK from a damaged signed APK.
function Confirm-UnsignedContainer([string]$Path){
    $file=[IO.File]::OpenRead($Path)
    try {
        # Only ordinary APKs with a literal, comment-free ZIP footer are supported.
        if($file.Length -lt 38){throw 'Invalid APK footer'}
        $file.Position=$file.Length-22
        $reader=[IO.BinaryReader]::new($file,[Text.Encoding]::UTF8,$true)
        try {
            if($reader.ReadUInt32() -ne 0x06054b50 -or $reader.ReadUInt32() -ne 0){
                throw 'Invalid APK footer'
            }
            $entries=$reader.ReadUInt16()
            if($entries -eq 0 -or $entries -gt 1024 -or $entries -ne $reader.ReadUInt16()){throw 'Unexpected APK entry count'}
            $length=$reader.ReadUInt32()
            $offset=$reader.ReadUInt32()
            if($offset -lt 16 -or $offset+$length -ne $file.Length-22 -or $reader.ReadUInt16() -ne 0){
                throw 'Invalid APK directory'
            }
            $file.Position=$offset-16
            if([Text.Encoding]::ASCII.GetString($reader.ReadBytes(16)) -ceq 'APK Sig Block 42'){
                throw 'Refusing to replace an existing signature block'
            }
        } finally { $reader.Dispose() }
        $file.Position=0
        $zip=[IO.Compression.ZipArchive]::new($file,[IO.Compression.ZipArchiveMode]::Read,$true)
        try {
            $seen=[Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
            $total=0
            foreach($item in $zip.Entries){
                $pathInApk=$item.FullName
                $total+=$item.Length
                if(!$seen.Add($pathInApk) -or $pathInApk -match '(^/|\\|:|(^|/)\.{1,2}(/|$)|//)' -or
                   $total -gt 256MB -or $item.Length -gt 64MB){throw 'Unexpected APK entry'}
                if($pathInApk -match '^META-INF/[^/]+\.(SF|RSA|EC|DSA)$'){throw 'Refusing to replace an existing signature'}
            }
            if($zip.Entries.Count -ne $entries -or !$zip.GetEntry('AndroidManifest.xml') -or !$zip.GetEntry('classes.dex')){
                throw 'Incomplete unsigned APK'
            }
        } finally { $zip.Dispose() }
    } finally { $file.Dispose() }
}
# Android 9+ only requires v2/v3. Signing must not insert, remove or
# rewrite a ZIP member, including native code and offline WebView assets.
function Read-ApkPayload([string]$Path){
    $archive=[IO.Compression.ZipFile]::OpenRead($Path)
    try {
        if($archive.Entries.Count -gt 1024){throw 'Unexpected APK entry count'}
        $members=[Collections.Generic.Dictionary[string,string]]::new([StringComparer]::Ordinal)
        $size=0
        $chunk=[byte[]]::new(65536)
        foreach($entry in $archive.Entries){
            $size+=$entry.Length
            if($size -gt 256MB -or $entry.Length -gt 64MB){throw 'Unexpected APK payload size'}
            $stream=$entry.Open()
            $digest=[Security.Cryptography.IncrementalHash]::CreateHash('SHA256')
            try {
                $count=0
                while(($read=$stream.Read($chunk,0,$chunk.Length)) -gt 0){
                    $count+=$read
                    if($count -gt $entry.Length){throw 'Oversized APK member'}
                    $digest.AppendData($chunk,0,$read)
                }
                if($count -ne $entry.Length){throw 'Truncated APK member'}
                $members.Add($entry.FullName,[Convert]::ToHexString($digest.GetHashAndReset()))
            } finally { $stream.Dispose(); $digest.Dispose() }
        }
        $required=switch($Name.ToLowerInvariant()){
            'localwallet' { 'lib/arm64-v8a/liboth_wallet.so','assets/index.html','assets/wallet.js','assets/wallet.css' }
            'phoneminer' { 'assets/phone.html' }
        }
        foreach($nameInApk in $required){
            if(!$members.ContainsKey($nameInApk) -or $archive.GetEntry($nameInApk).Length -eq 0){
                throw 'Missing required Android payload'
            }
        }
        return $members
    } finally { $archive.Dispose() }
}
function Confirm-Apk([string]$Path){
    & $align -c -P 16 4 $Path
    if($LASTEXITCODE -ne 0){throw 'Require a 16 KB aligned APK'}
    $launcher=if($Name -eq 'phoneminer'){'MinerActivity'}else{'MainActivity'}
    $details=& $aapt dump badging $Path
    if($LASTEXITCODE -ne 0 -or
        !($details -cmatch "^package: name='dev\.orethium\.$Name' versionCode='37' versionName='0\.11\.0' ") -or
        !($details -cmatch "^launchable-activity: name='dev\.orethium\.$Name\.$launcher' ") -or
        !($details -ceq "sdkVersion:'28'") -or !($details -ceq "targetSdkVersion:'36'") -or
        ($details -match '^application-(debuggable|testOnly)')){
        throw 'Unexpected package, version, SDK or debug settings'
    }
    $tree=& $aapt dump xmltree $Path AndroidManifest.xml
    if($LASTEXITCODE -ne 0 -or !($tree -cmatch 'A: android:allowBackup\(0x01010280\)=\(type 0x12\)0x0$') -or
        !($tree -cmatch 'A: android:usesCleartextTraffic\(0x010104ec\)=\(type 0x12\)0x0$') -or
        @($tree -cmatch '^\s*E: application ').Count -ne 1 -or
        @($tree -cmatch '^\s*E: activity ').Count -ne 1 -or
        @($tree -cmatch '^\s*E: intent-filter ').Count -ne 1 -or
        @($tree -cmatch '^\s*E: action ').Count -ne 1 -or
        @($tree -cmatch '^\s*E: category ').Count -ne 1 -or
        ($tree -cmatch '^\s*E: (instrumentation|provider|receiver|service|activity-alias|data) ') -or
        ($tree -cmatch 'A: android:(debuggable|testOnly|allowBackup|usesCleartextTraffic)\(.*\)=\(type 0x12\)0xffffffff$')){
        throw 'Unexpected Android backup, network or component policy'
    }
    $required=if($Name -ceq 'localwallet'){'USE_BIOMETRIC'}else{'INTERNET'}
    $permissions=@($details -match '^uses-permission')
    if($permissions.Count -ne 1 -or $permissions[0] -cne "uses-permission: name='android.permission.$required'"){
        throw 'Unexpected Android permissions'
    }
}
# Locks keep each reviewed file open for reading only throughout the invocation.
# Hash stable labels and exact bytes so moving a trusted installation is harmless.
function Open-ReviewInputs {
    $files=[ordered]@{
        'release-apk.ps1'=$PSCommandPath
        'aapt.exe'=$aapt
        'zipalign.exe'=$align
        'apksigner.jar'=$signer
        'java.exe'=$java
        'keytool.exe'=$keytool
        'jvm.dll'=(Resolve-LocalFile "$Jdk/bin/server/jvm.dll")
        'modules'=(Resolve-LocalFile "$Jdk/lib/modules")
    }
    $lines=[Collections.Generic.List[string]]::new()
    $lines.Add('OTH-APK-REVIEW-1')
    $lines.Add("package=dev.orethium.$Name")
    $lines.Add('build=37')
    $lines.Add("apk=$($InputSha256.ToLowerInvariant())")
    $lines.Add("publisher=$($PublisherSha256.ToLowerInvariant())")
    foreach($item in $files.GetEnumerator()){
        $stream=[IO.File]::Open($item.Value,[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::Read)
        $locks.Add($stream)
        $hash=[Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($stream)).ToLowerInvariant()
        $lines.Add("$($item.Key)=$hash")
    }
    $record=[string]::Join([char]10,$lines.ToArray())+[char]10
    $digest=[Security.Cryptography.SHA256]::HashData([Text.Encoding]::UTF8.GetBytes($record))
    return [pscustomobject]@{
        Hash=[Convert]::ToHexString($digest).ToLowerInvariant()
        Record=$record
    }
}
$locks=[Collections.Generic.List[IO.FileStream]]::new()
$approval=$null
$prefix=Join-Path $work ([guid]::NewGuid().ToString('N'))
$copy="$prefix-input.apk"
$certificate="$prefix.cer"
$signed="$prefix-signed.apk"
try {
    [IO.File]::Copy($inputFile,$copy)
    if((Get-FileHash -LiteralPath $copy).Hash -ne $InputSha256){throw 'Unsigned APK digest mismatch'}
    if($PublisherSha256){
        $keytool=Resolve-LocalFile "$Jdk/bin/keytool.exe"
        $approval=Open-ReviewInputs
        if($ReviewSha256 -and $ReviewSha256 -ne $approval.Hash){throw 'Review SHA-256 mismatch'}
    }
    Confirm-UnsignedContainer $copy
    Confirm-Apk $copy
    $reviewed=Read-ApkPayload $copy
    & $java -jar $signer verify $copy 2>$null | Out-Null
    if($LASTEXITCODE -eq 0){throw 'Refusing to replace an existing signature'}
    if((Get-FileHash -LiteralPath $copy).Hash -ne $InputSha256){throw 'APK changed during preflight'}
    if($Preflight){
        $review=[ordered]@{Package="dev.orethium.$Name";Build=37;InputSha256=$InputSha256;Entries=$reviewed.Count;Signed=$false}
        if($expiry){
            $review.CertificateSha256=$PublisherSha256.ToLowerInvariant()
            $review.CertificateExpiresUtc=$expiry
            $review.ReviewSha256=$approval.Hash
            $review.ReviewRecord=$approval.Record
            $review.ReviewMatched=[bool]$ReviewSha256
        }
        [pscustomobject]$review
        return
    }
    if($verifyOnly){
        [IO.File]::Copy($signedInput,$signed)
        if((Get-FileHash -LiteralPath $signed).Hash -ne $SignedSha256){throw 'Signed APK digest mismatch'}
    } else {
        & $keytool -exportcert -alias $Alias -keystore $store -storepass:env OTH_PUBLISH_STORE_PASS -file $certificate
        if($LASTEXITCODE -ne 0){throw 'Cannot export the publisher certificate'}
        $expiry=Confirm-PublisherCertificate $certificate $PublisherSha256
        & $java -jar $signer sign --ks $store --ks-key-alias $Alias --ks-pass env:OTH_PUBLISH_STORE_PASS --key-pass env:OTH_PUBLISH_KEY_PASS --v1-signing-enabled false --v2-signing-enabled true --v3-signing-enabled true --v4-signing-enabled false --out $signed $copy
        if($LASTEXITCODE -ne 0){throw 'APK signing failed'}
    }
    $before=(Get-FileHash -LiteralPath $signed).Hash
    $proof=& $java -jar $signer verify --verbose --print-certs $signed
    if($LASTEXITCODE -ne 0 -or !($proof -ceq 'Verified using v3 scheme (APK Signature Scheme v3): true')){
        throw 'APK v3 verification failed'
    }
    $signers=@($proof -match '^Signer #\d+ certificate SHA-256 digest:')
    if($signers.Count -ne 1 -or $signers[0] -ne "Signer #1 certificate SHA-256 digest: $expectedSigner"){
        throw 'Unexpected APK signing identity'
    }
    Confirm-Apk $signed
    $output=Read-ApkPayload $signed
    if($reviewed.Count -ne $output.Count){throw 'APK member count changed during signing'}
    foreach($member in $reviewed.Keys){
        if(!$output.ContainsKey($member) -or $reviewed[$member] -cne $output[$member]){
            throw 'APK payload changed during signing'
        }
    }
    $hash=(Get-FileHash -LiteralPath $signed).Hash
    if($hash -ne $before -or ($verifyOnly -and $hash -ne $SignedSha256) -or
       (Get-FileHash -LiteralPath $copy).Hash -ne $InputSha256){throw 'APK changed during verification'}
    if(!$verifyOnly){[IO.File]::Move($signed,$dest)}
    [pscustomobject]@{
        Package="dev.orethium.$Name"; Build=37; Mode=$PSCmdlet.ParameterSetName
        InputSha256=$InputSha256; Sha256=$hash; CertificateSha256=$expectedSigner
        CertificateExpiresUtc=$expiry; Entries=$output.Count; PayloadVerified=$true
        SignatureV3Verified=$true; PublisherVerified=!$VerifyDevelopment
        ReviewSha256=$ReviewSha256; ReviewMatched=[bool]$ReviewSha256
    }
} finally {
    foreach($stream in $locks){$stream.Dispose()}
    foreach($path in $copy,$certificate,$signed){
        if(Test-Path -LiteralPath $path){Remove-Item -LiteralPath $path -Force}
    }
}
