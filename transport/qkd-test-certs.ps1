# Disposable mTLS fixtures only. No certificate store or machine trust changes.
# The Node test creates and removes the private temporary directory.
param([Parameter(Mandatory)][string]$Directory)
$ErrorActionPreference = 'Stop'
$target = (Resolve-Path -LiteralPath $Directory).Path
if ([IO.Path]::GetFileName($target) -notmatch '^oth-qkd-[\da-zA-Z]{6}$') {
    throw 'Expected a private QKD test directory'
}
function Write-QkdFixture([string]$Name,[string]$Value) {
    $file = [IO.File]::Open([IO.Path]::Combine($target,$Name),[IO.FileMode]::CreateNew,[IO.FileAccess]::Write)
    try {
        $bytes = [Text.Encoding]::ASCII.GetBytes($Value)
        $file.Write($bytes,0,$bytes.Length)
    } finally { $file.Dispose() }
}
$start = [DateTimeOffset]::UtcNow.AddMinutes(-2)
$curve = [Security.Cryptography.ECCurve+NamedCurves]::nistP256
$alg = [Security.Cryptography.HashAlgorithmName]::SHA256
$rootKey = [Security.Cryptography.ECDsa]::Create($curve)
$rootRequest = [Security.Cryptography.X509Certificates.CertificateRequest]::new('CN=Temporary Orethium Test Root',$rootKey,$alg)
$rootRequest.CertificateExtensions.Add([Security.Cryptography.X509Certificates.X509BasicConstraintsExtension]::new($true,$true,0,$true))
$root = $rootRequest.CreateSelfSigned($start,$start.AddMinutes(60))
try {
    Write-QkdFixture 'ca.pem' $root.ExportCertificatePem()
    foreach ($id in 0..7) {
        $key = [Security.Cryptography.ECDsa]::Create($curve)
        try {
            $name = if ($id -eq 0) { 'localhost' } else { "sae-$id" }
            $request = [Security.Cryptography.X509Certificates.CertificateRequest]::new("CN=$name",$key,$alg)
            $request.CertificateExtensions.Add([Security.Cryptography.X509Certificates.X509BasicConstraintsExtension]::new($false,$false,0,$true))
            $usages = [Security.Cryptography.OidCollection]::new()
            $purpose = if ($id -eq 0) { '1.3.6.1.5.5.7.3.1' } else { '1.3.6.1.5.5.7.3.2' }
            [void]$usages.Add([Security.Cryptography.Oid]::new($purpose))
            $request.CertificateExtensions.Add([Security.Cryptography.X509Certificates.X509EnhancedKeyUsageExtension]::new($usages,$true))
            if ($id -eq 0) {
                $names = [Security.Cryptography.X509Certificates.SubjectAlternativeNameBuilder]::new()
                $names.AddIpAddress([Net.IPAddress]::Loopback)
                $names.AddDnsName('localhost')
                $request.CertificateExtensions.Add($names.Build())
            }
            $serial = [Security.Cryptography.RandomNumberGenerator]::GetBytes(16)
            $certificate = $request.Create($root,$start,$start.AddMinutes(30),$serial)
            try {
                Write-QkdFixture "$id-cert.pem" $certificate.ExportCertificatePem()
                Write-QkdFixture "$id-key.pem" $key.ExportPkcs8PrivateKeyPem()
            } finally { $certificate.Dispose() }
        } finally { $key.Dispose() }
    }
} finally {
    $root.Dispose()
    $rootKey.Dispose()
}
