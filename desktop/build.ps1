# Run on x64 Windows from PowerShell. Supply a fresh output directory and an official NuGet archive.
[CmdletBinding(DefaultParameterSetName='Build')]
param(
    [Parameter(ParameterSetName='Review',Mandatory)][switch]$ReviewPublisher,
    [Parameter(ParameterSetName='Review',Mandatory)]
    [Parameter(ParameterSetName='Build',Mandatory)][string]$NugetZip,
    [Parameter(ParameterSetName='Build',Mandatory)][string]$Destination,
    [Parameter(ParameterSetName='Review',Mandatory)]
    [Parameter(ParameterSetName='Build')][string]$WalletDll,
    [Parameter(ParameterSetName='Verify',Mandatory)][string]$VerifyPackage,
    [Parameter(ParameterSetName='Verify',Mandatory)][string]$ExtractedDirectory,
    [Parameter(ParameterSetName='Verify',Mandatory)][ValidatePattern('^[a-fA-F0-9]{64}$')][string]$PackageSha256,
    [Parameter(ParameterSetName='Verify')][switch]$AllowUnsignedDeveloperBuild,
    [Parameter(ParameterSetName='Review',Mandatory)][Parameter(ParameterSetName='Build')][Parameter(ParameterSetName='Verify')]
    [ValidatePattern('^[a-fA-F0-9]{64}$')][string]$PublisherCertificateSha256,
    [Parameter(ParameterSetName='Review',Mandatory)][Parameter(ParameterSetName='Build')]
    [ValidatePattern('^[a-fA-F0-9]{64}$')][string]$WalletSha256,
    [Parameter(ParameterSetName='Review')][Parameter(ParameterSetName='Build')][string]$SignTool,
    [Parameter(ParameterSetName='Review',Mandatory)][Parameter(ParameterSetName='Build')]
    [ValidatePattern('^[a-fA-F0-9]{64}$')][string]$SignToolSha256,
    [Parameter(ParameterSetName='Review')][Parameter(ParameterSetName='Build')]
    [ValidatePattern('^[a-fA-F0-9]{64}$')][string]$ReviewSha256,
    [Parameter(ParameterSetName='Review',Mandatory)][Parameter(ParameterSetName='Build')][uri]$TimestampUrl)
$ErrorActionPreference='Stop'
function Confirm-MicrosoftSignature([string]$Path){
    $proof=Get-AuthenticodeSignature -LiteralPath $Path
    if($proof.Status -ne 'Valid' -or $proof.SignatureType -ne 'Authenticode' -or
       $proof.SignerCertificate.GetNameInfo('SimpleName',$false) -cne 'Microsoft Corporation' -or
       $proof.SignerCertificate.Subject -cnotmatch '(?:^|, )O=Microsoft Corporation(?:, |$)'){
        throw 'Require an embedded Microsoft code signature'
    }
}
# Inspect the native header without loading code. Reject an accidental ARM64
# or x86 wallet DLL before signing or reporting a usable Windows x64 package.
function Confirm-X64Image([string]$Path) {
    $stream=[IO.File]::OpenRead($Path)
    try {
        $inputBytes=[IO.BinaryReader]::new($stream,[Text.Encoding]::ASCII,$true)
        try {
            if($stream.Length -lt 64 -or $inputBytes.ReadUInt16() -ne 0x5a4d){throw 'Invalid Windows image'}
            $stream.Position=60
            $offset=$inputBytes.ReadUInt32()
            if($offset -lt 64 -or $offset -gt $stream.Length-26){throw 'Invalid Windows header'}
            $stream.Position=$offset
            if($inputBytes.ReadUInt32() -ne 0x4550 -or $inputBytes.ReadUInt16() -ne 0x8664){
                throw 'Require Windows x64 machine type'
            }
            $stream.Position=$offset+22
            $flags=$inputBytes.ReadUInt16()
            if(($flags -band 2) -eq 0 -or $inputBytes.ReadUInt16() -ne 0x20b -or
               [bool]($flags -band 0x2000) -ne ([IO.Path]::GetExtension($Path) -ieq '.dll')){
                throw 'Unexpected Windows image type'
            }
        } finally { $inputBytes.Dispose() }
    } finally { $stream.Dispose() }
}
# Read-only verification. No file from the package is executed or loaded.
function Confirm-PackageBinary([string]$Path,[bool]$Vendor) {
    if(!$Vendor){Confirm-X64Image $Path}
    if([IO.Path]::GetExtension($Path) -ceq '.exe' -and
        [Diagnostics.FileVersionInfo]::GetVersionInfo($Path).FileVersion -cne '0.11.0.39'){
        throw 'Unexpected desktop build'
    }
    if($Vendor){
        Confirm-MicrosoftSignature $Path
        return
    }
    $proof=Get-AuthenticodeSignature -LiteralPath $Path
    if($AllowUnsignedDeveloperBuild){
        if($proof.Status -ne 'NotSigned'){throw 'Expected an unsigned developer binary'}
    } elseif($proof.Status -ne 'Valid' -or $proof.SignatureType -ne 'Authenticode' -or !$proof.TimeStamperCertificate -or
        $proof.SignerCertificate.GetCertHashString('SHA256') -ne $PublisherCertificateSha256){
        throw 'Invalid publisher signature or missing timestamp'
    }
}

if($PSCmdlet.ParameterSetName -eq 'Verify'){
    if([bool]$PublisherCertificateSha256 -eq [bool]$AllowUnsignedDeveloperBuild){
        throw 'Choose a pinned publisher or explicitly authorize unsigned developer binaries'
    }
    $package=Get-Item -LiteralPath $VerifyPackage
    if($package -isnot [IO.FileInfo] -or $package.Attributes -band [IO.FileAttributes]::ReparsePoint -or
        $package.Name -cnotmatch '^Orethium-(Wallet|Miner)-0\.11\.0-Windows-x64\.zip$'){
        throw 'Use the original Windows package filename'
    }
    $product=$Matches[1]
    $prefix="Orethium-$product/"
    $root=Get-Item -LiteralPath $ExtractedDirectory
    if(!$root.PSIsContainer -or $root.Attributes -band [IO.FileAttributes]::ReparsePoint){
        throw 'Use a private directory without links'
    }
    $vendorFiles=@('Microsoft.Web.WebView2.Core.dll','Microsoft.Web.WebView2.WinForms.dll','WebView2Loader.dll')
    $nativeFiles=@("Orethium-$product.exe")
    if($product -ceq 'Wallet'){$nativeFiles+='oth_wallet.dll'}
    $expected=$nativeFiles+$vendorFiles+@('README.md','THIRD-PARTY.txt','WebView2-LICENSE.txt','WebView2-NOTICE.txt','web/index.html','web/app.js')
    $zipFile=[IO.File]::Open($package.FullName,[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::Read)
    try{
        if((Get-FileHash -InputStream $zipFile -Algorithm SHA256).Hash -ne $PackageSha256){throw 'Package digest mismatch'}
        $zipFile.Position=0
        $zip=[IO.Compression.ZipArchive]::new($zipFile,[IO.Compression.ZipArchiveMode]::Read,$true)
        try{
            $seen=[Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
            $installed=@(Get-ChildItem -LiteralPath $root.FullName -Recurse -Force)
            if($installed | Where-Object {$_.Attributes -band [IO.FileAttributes]::ReparsePoint}){
                throw 'Unexpected link in extracted directory'
            }
            if($zip.Entries.Count -gt 512 -or $zip.Entries.Count -ne @($installed | Where-Object {!$_.PSIsContainer}).Count){
                throw 'Unexpected package entry count'
            }
            $bytes=0
            foreach($entry in $zip.Entries){
                $bytes+=$entry.Length
                if($entry.Length -gt 64MB -or $bytes -gt 160MB -or
                    ($entry.ExternalAttributes -band 0x0400) -or (($entry.ExternalAttributes -shr 16) -band 0xF000) -eq 0xA000 -or
                    !$entry.FullName.StartsWith($prefix,[StringComparison]::Ordinal)){
                    throw 'Unexpected archive layout or size'
                }
                $relative=$entry.FullName.Substring($prefix.Length)
                if(!$seen.Add($relative) -or
                    ($relative -cnotin $expected -and $relative -cnotmatch '^web/(?:assets/|fonts/)?[A-Za-z0-9_-]+\.(?:js|css|html|svg|woff2|png|txt)$')){
                    throw 'Duplicate or unrecognized package entry'
                }
                $path=Join-Path $root.FullName $relative
                $stream=$entry.Open()
                try{$digest=(Get-FileHash -InputStream $stream -Algorithm SHA256).Hash}finally{$stream.Dispose()}
                if((Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash -ne $digest){throw 'Installed file digest mismatch'}
                if($relative -cin $nativeFiles){Confirm-PackageBinary $path $false}
                if($relative -cin $vendorFiles){Confirm-PackageBinary $path $true}
            }
            foreach($name in $expected){if(!$seen.Contains($name)){throw 'Missing required package entry'}}
            [pscustomobject]@{Build=39;Product=$product;Entries=$seen.Count;Sha256=$PackageSha256;
                PublisherVerified=![bool]$AllowUnsignedDeveloperBuild;MicrosoftDependenciesVerified=$true}
        }finally{$zip.Dispose()}
    }finally{$zipFile.Dispose()}
    return
}
$source=Split-Path -Parent $PSScriptRoot
$compiler="$env:windir/Microsoft.NET/Framework64/v4.0.30319/csc.exe"
$reviewOnly=$PSCmdlet.ParameterSetName -eq 'Review'
if($reviewOnly -and !$ReviewPublisher){throw 'Explicit publisher review required'}
if(!$reviewOnly -and (Test-Path -LiteralPath $Destination)){throw 'Choose a new build directory'}
$publish=$PSBoundParameters.ContainsKey('PublisherCertificateSha256') -and !$reviewOnly
if($WalletSha256 -and !$WalletDll){throw 'Supply the pinned wallet library'}
if(!$publish -and !$reviewOnly -and ($SignTool -or $TimestampUrl -or $SignToolSha256 -or $ReviewSha256)){
    throw 'Supply a pinned publisher certificate for signing'
}
function Get-InputHash([string]$Path){
    $item=Get-Item -LiteralPath $Path -Force
    if($item -isnot [IO.FileInfo] -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)){
        throw 'Require a regular file for desktop review'
    }
    return (Get-FileHash -LiteralPath $item.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
}
# The approval record contains relative names only. Reproduce it in another
# trusted workspace with exactly the same source, binary and tool inputs.
function Get-PublisherReview {
    $files=[Collections.Generic.SortedDictionary[string,string]]::new([StringComparer]::Ordinal)
    foreach($path in 'desktop/build.ps1','desktop/Orethium.cs','desktop/TransferDialog.cs','desktop/README.md','THIRD-PARTY.txt','rust/mobile/OthWallet.cs'){
        $files.Add($path,(Get-InputHash (Join-Path $source $path)))
    }
    $files.Add('tool/csc.exe',(Get-InputHash $compiler))
    $tree=Get-Item -LiteralPath "$source/web"
    if($tree.Attributes -band [IO.FileAttributes]::ReparsePoint){throw 'Unexpected web directory link'}
    $webBytes=0
    foreach($item in Get-ChildItem -LiteralPath $tree.FullName -Force -Recurse){
        if($item.Attributes -band [IO.FileAttributes]::ReparsePoint){throw 'Unexpected web input link'}
        if($item.PSIsContainer){continue}
        $name='web/'+$item.FullName.Substring($tree.FullName.Length+1).Replace('\','/')
        $webBytes+=$item.Length
        if($name -cnotmatch '^web/(?:assets/|fonts/)?[A-Za-z0-9_-]+\.(?:js|css|html|svg|woff2|png|txt)$' -or
           $item.Length -gt 64MB -or $webBytes -gt 160MB -or $files.Count -ge 512){
            throw 'Unexpected web input for desktop review'
        }
        $files.Add($name,(Get-InputHash $item.FullName))
    }
    foreach($required in 'web/app.js','web/index.html','web/assets/oth.png'){
        if(!$files.ContainsKey($required)){throw 'Missing required desktop web asset'}
    }
    $wallet=Get-InputHash $WalletDll
    if($wallet -ne $WalletSha256){throw 'Unexpected wallet digest'}
    Confirm-X64Image $WalletDll
    $files.Add('native/oth_wallet.dll',$wallet)
    $files.Add('tool/webview2.nupkg',$sdkHash)
    $files.Add('tool/signtool.exe',$SignToolSha256.ToLowerInvariant())
    $rows=[Collections.Generic.List[string]]::new()
    $rows.Add('OTH-WINDOWS-REVIEW-1')
    $rows.Add('build=39')
    $rows.Add("publisher=$($PublisherCertificateSha256.ToLowerInvariant())")
    $rows.Add("timestamp=$($TimestampUrl.AbsoluteUri)")
    foreach($entry in $files.GetEnumerator()){$rows.Add("$($entry.Key)=$($entry.Value)")}
    $record=[string]::Join([char]10,$rows.ToArray())+[char]10
    $digest=[Security.Cryptography.SHA256]::HashData([Text.Encoding]::UTF8.GetBytes($record))
    $hash=[Convert]::ToHexString($digest).ToLowerInvariant()
    if($ReviewSha256 -and $ReviewSha256 -ne $hash){throw 'Desktop review digest mismatch'}
    return [pscustomobject]@{
        Build=39; ReviewSha256=$hash; ReviewRecord=$record; Entries=$files.Count
        ReviewMatched=[bool]$ReviewSha256; SignToolVerified=[bool]$SignTool
        PublisherVerified=$false; Signed=$false
    }
}
$sdkHash=Get-InputHash $NugetZip
if($sdkHash -ne 'A570CB0767DB31C525040C4F889AA32CEDBD71FF92D5FC2E0E98B85F9530D44B'){throw 'Require Microsoft.Web.WebView2 1.0.4443.33 package'}
if($publish -or $reviewOnly){
    if(!$WalletSha256 -or !$WalletDll -or !$SignToolSha256 -or !$TimestampUrl -or !$TimestampUrl.IsAbsoluteUri -or
        $TimestampUrl.Scheme -ne 'https' -or !$TimestampUrl.Host -or $TimestampUrl.UserInfo -or $TimestampUrl.Query -or $TimestampUrl.Fragment){
        throw 'Require pinned wallet, tool digest and HTTPS timestamp service'
    }
    if($publish -and (!$SignTool -or !$ReviewSha256)){
        throw 'Require the approved desktop review digest and Windows SDK signtool.exe'
    }
    if($SignTool){
        if((Split-Path -Leaf $SignTool) -ine 'signtool.exe' -or (Get-InputHash $SignTool) -ne $SignToolSha256){
            throw 'Require the pinned Windows SDK signtool.exe'
        }
        Confirm-MicrosoftSignature $SignTool
        $SignTool=(Resolve-Path -LiteralPath $SignTool).Path
    }
    $review=Get-PublisherReview
    if($reviewOnly){return $review}
    $matchesPin=@(Get-ChildItem Cert:\CurrentUser\My -CodeSigningCert | Where-Object {
        $_.HasPrivateKey -and $_.GetCertHashString('SHA256') -eq $PublisherCertificateSha256 -and $_.Verify()
    })
    if($matchesPin.Count -ne 1){throw 'Require one valid, trusted code signing certificate matching the publisher pin'}
    $publisher=$matchesPin[0]
}
function Protect-Binary([string]$Path) {
    Confirm-X64Image $Path
    if(!$publish){return}
    # Refuse drift between the approval check and either signing operation.
    if((Get-InputHash $SignTool) -ne $SignToolSha256){throw 'Signing tool changed'}
    $null=Get-PublisherReview
    # /sha1 selects the previously SHA-256 pinned certificate from the Windows store.
    & $SignTool sign /sha1 $publisher.Thumbprint /fd SHA256 /tr $TimestampUrl.AbsoluteUri /td SHA256 $Path
    if($LASTEXITCODE -ne 0){throw 'Publisher signing or timestamp failed'}
    $proof=Get-AuthenticodeSignature -LiteralPath $Path
    if($proof.Status -ne 'Valid' -or $proof.SignatureType -ne 'Authenticode' -or !$proof.TimeStamperCertificate -or
        $proof.SignerCertificate.GetCertHashString('SHA256') -ne $PublisherCertificateSha256){
        throw 'Invalid publisher signature or missing timestamp'
    }
}
New-Item -ItemType Directory -Path $Destination | Out-Null
$folder=(Resolve-Path -LiteralPath $Destination).Path
Add-Type -AssemblyName System.IO.Compression.FileSystem
$sdkArchive=[IO.File]::OpenRead((Resolve-Path -LiteralPath $NugetZip).Path)
try {
    # Pin and extract from the same read-locked bytes.
    if((Get-FileHash -InputStream $sdkArchive -Algorithm SHA256).Hash -cne 'A570CB0767DB31C525040C4F889AA32CEDBD71FF92D5FC2E0E98B85F9530D44B'){
        throw 'Require Microsoft.Web.WebView2 1.0.4443.33 package'
    }
    $sdkArchive.Position=0
    $archive=[IO.Compression.ZipArchive]::new($sdkArchive,[IO.Compression.ZipArchiveMode]::Read,$true)
    try{
        [IO.Compression.ZipFileExtensions]::ExtractToDirectory($archive,(Join-Path $folder 'sdk'))
    } finally { $archive.Dispose() }
} finally { $sdkArchive.Dispose() }
$bin=Join-Path $folder 'Orethium'
New-Item -ItemType Directory -Path $bin | Out-Null
foreach($file in 'lib/net462/Microsoft.Web.WebView2.Core.dll','lib/net462/Microsoft.Web.WebView2.WinForms.dll','runtimes/win-x64/native/WebView2Loader.dll'){
    $src=Join-Path "$folder/sdk" $file
    Confirm-MicrosoftSignature $src
    Copy-Item -LiteralPath $src -Destination $bin
}
foreach($file in 'LICENSE.txt','NOTICE.txt'){Copy-Item -LiteralPath "$folder/sdk/$file" -Destination "$bin/WebView2-$file"}
Copy-Item -LiteralPath "$source/THIRD-PARTY.txt","$PSScriptRoot/README.md" -Destination $bin
if($WalletDll) {
    Copy-Item -LiteralPath $WalletDll -Destination "$bin/oth_wallet.dll"
    if($WalletSha256 -and (Get-FileHash -LiteralPath "$bin/oth_wallet.dll").Hash -ne $WalletSha256){
        throw 'Unexpected wallet digest'
    }
    Protect-Binary "$bin/oth_wallet.dll"
} else {
    Write-Warning "Compile-only build. Supply -WalletDll with the verified Rust library for packaging."
}
Copy-Item -LiteralPath "$source/web" -Recurse -Destination $bin
Add-Type -AssemblyName System.Drawing
$original=[System.Drawing.Bitmap]::FromFile("$source/web/assets/oth.png")
$bmp=[System.Drawing.Bitmap]::new($original,128,128)
$icon=[System.Drawing.Icon]::FromHandle($bmp.GetHicon())
$file=[IO.File]::Create("$folder/oth.ico")
try{$icon.Save($file)}finally{$file.Dispose();$bmp.Dispose();$original.Dispose();$icon.Dispose()}
foreach ($product in 'Wallet','Miner') {
    $program="$bin/Orethium-$product.exe"
    $manifest="$folder/$product.pins"
    $pins=foreach($entry in (Get-ChildItem -LiteralPath $bin -Recurse -File -Force | Sort-Object FullName)) {
        $relative=$entry.FullName.Substring($bin.Length+1).Replace('\','/')
        if($relative -ceq 'oth_wallet.dll' -and $product -eq 'Miner'){continue}
        if($relative.EndsWith('.dll') -or $relative.StartsWith('web/')) {
            if($entry.Attributes -band [IO.FileAttributes]::ReparsePoint -or
                $relative -cnotmatch '^(?:(?:web/)?(?:fonts/|assets/)?[A-Za-z0-9_.-]+)$'){throw 'Invalid package path'}
            "$((Get-FileHash -LiteralPath $entry.FullName).Hash) $relative"
        }
    }
    $pins | Set-Content -LiteralPath $manifest -Encoding ascii
    & $compiler "/resource:$manifest,orethium.pins" /nologo /target:winexe /optimize+ /platform:x64 "/define:$($product.ToUpperInvariant())" "/win32icon:$folder/oth.ico" "/out:$program" "/reference:$bin/Microsoft.Web.WebView2.Core.dll" "/reference:$bin/Microsoft.Web.WebView2.WinForms.dll" /reference:System.Windows.Forms.dll /reference:System.Drawing.dll /reference:System.dll /reference:System.Core.dll "$PSScriptRoot\Orethium.cs" "$PSScriptRoot\TransferDialog.cs" "$source\rust\mobile\OthWallet.cs"
    if($LASTEXITCODE -ne 0){throw 'Desktop compile failed'}
    Protect-Binary $program
    # The intermediate directory contains both executables. A runnable package
    # contains one application and only the dependencies pinned by that application.
    $appFolder=Join-Path $folder "Orethium-$product"
    New-Item -ItemType Directory -Path $appFolder | Out-Null
    foreach($entry in (Get-ChildItem -LiteralPath $bin -Force)){
        if($entry.Extension -ieq '.exe' -and $entry.Name -cne "Orethium-$product.exe"){continue}
        if($entry.Name -ceq 'oth_wallet.dll' -and $product -eq 'Miner'){continue}
        Copy-Item -LiteralPath $entry.FullName -Destination $appFolder -Recurse
    }
    Write-Output "Built $appFolder/Orethium-$product.exe"
}
