# Rebuild a frozen source checkout into a fresh ZIP with PowerShell 7.
[CmdletBinding()]
param([Parameter(Mandatory=$true)][string]$OutputPath)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem

$project = [System.IO.Path]::GetDirectoryName($PSScriptRoot)
$outputDir = [System.IO.Path]::GetDirectoryName([System.IO.Path]::GetFullPath($OutputPath))
$destination = [System.IO.Path]::GetFullPath($OutputPath)
if ((Test-Path -LiteralPath $destination) -or !($destination.EndsWith('.zip'))) {
  throw "Supply a fresh external .zip path for the source rebuild"
}
$staged = Join-Path $outputDir ('pack-' + [guid]::NewGuid().ToString('N') + '.tmp')

function Assert-OrethiumRegularPath([string]$Path) {
    $item = Get-Item -LiteralPath $Path -Force
    if (($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
        throw "No symbolic links or junctions in the package: $Path"
    }
}
foreach ($folder in @($PSScriptRoot, $outputDir, $project)) {
    Assert-OrethiumRegularPath $folder
}
if (Test-Path -LiteralPath $destination) {
    Assert-OrethiumRegularPath $destination
    if (-not (Test-Path -LiteralPath $destination -PathType Leaf)) { throw "Invalid archive path: $destination" }
}

# Reviewed source inventory. No recursive wildcard from the project root.
$approved = [ordered]@{
    'tooling' = 'shared.d.ts strict.json tsconfig.json'
    'tooling/cases' = 'agility.case.mts app-audit.case.mts app.case.mts blind-jobs.case.mts builds11.case.mts committee-handoff.case.mts committee.case.mts community.case.mts continuity.case.mts history.case.mts integration08.case.mts mining-relay.case.mts mirror.case.mts portable-handoff.case.mts portable.case.mts preview.case.mts qr-bundle.case.mts services.case.mts settlements.case.mts testnet-bridge.case.mts upgrade07.case.mts vault.case.mts wallet-recovery.case.mts'
    'tooling/exchange' = 'index.case.mts notify.case.mts'
    'tooling/ledger' = 'index.d.mts addresses.case.mts asset-rules.case.mts atomic.case.mts batch.case.mts commerce.case.mts economy.case.mts envelope.case.mts escrow.case.mts fast.case.mts fee-policy.case.mts invoices.case.mts ledger.case.mts markets11.case.mts mining.case.mts parallel-benchmark.mts parallel.case.mts participation.case.mts protected.case.mts registry.case.mts shield.case.mts token-profile.case.mts'
    'tooling/miners' = 'build.mts check.mts proof.case.mts'
    'tooling/network' = 'mesh-check.mts operator-check.mts server-check.mts server-drill.mts'
    'tooling/network/tests' = 'disagreement.mts owner.mts transition.mts handoff.case.mts mesh-lifecycle.case.mts mesh-transport.case.mts mesh.case.mts network.case.mts operator-reader.case.mts parallel-vote.case.mts participation.case.mts private-hosts.case.mts servers.case.mts throughput11.case.mts'
    'tooling/pool' = 'dashboard.d.mts worker.d.mts dashboard-ui.mts dashboard.case.mts pool.case.mts tls.case.mts work10.case.mts'
    'tooling/release-tools' = 'checks.mts cli.mts rehearse.mts release.case.mts'
    'tooling/runtime' = 'runtime.case.mts'
    'tooling/rust' = 'envelope-check.mts execution-interop.mts interop.mts miner-interop.mts node-interop.mts operator-interop.mts rpc-interop.mts testnet-interop.mts validator-interop.mts'
    'tooling/rust/mobile' = ''
    'tooling/rust/mobile/tests' = 'gpu.mts handoff.mts verify.mts'
    'tooling/services' = 'community.d.mts mirror.d.mts reader.d.mts testnet-bridge.d.mts'
    'tooling/sdk' = 'light10.d.mts light10.case.mts'
    'tooling/staking' = 'index.d.mts scenario.mts staking.case.mts'
    'tooling/tools' = 'build-space.mts fixture.mts agility-ui.mts agility.mts assets-ui.mts benchmark.mts browser-smoke.mts commerce-ui.mts committee-pilot.mts continuity-ui.mts continuity.mts demo.mts desk-ui.mts economic-simulation.mts emission-simulation.mts explorer-ui.mts field-check.mts field-evidence.case.mts flows-regression.mts gateway.mts gpu-check.mts guides-check.mts hybrid-benchmark.mts hybrid-ui.mts icons.mts identity-ui.mts layout-check.mts light10.mts lint-assets.mts media-ui.mts mirror-ui.mts mirror.mts monitor.mts motion-check.mts native-check.mts native-rate.mts native-rpc.mts payouts-ui.mts performance.mts polish-ui.mts portfolio-check.mts preview.mts qr-bundle.mts release10.case.mts release10.mts report.mts review.mts shield-ui.mts snapshot.mts source-bundle.mts studio-check.mts suite-ui.mts sustained.mts testnet-preview.mts throughput.mts upgrade-check.mts verify-downloads.mts verify.mts wallet-ui.mts'
    'tooling/transport' = 'demo.mts qkd.case.mts transport.case.mts'
    'tooling/wallets' = 'build.mts platform.d.ts smoke.mts'
    'backend/transport' = 'mesh.mts qkd.mts receiver.mts session.mts'
    'backend/staking' = 'cli.mts index.mts'
    'backend/services' = 'blind-jobs.mts catalog.mts community.mts compact10.mts connect.mts dispatch.mts downloads.mts drill.mts gateway.mts http.mts identity.mts mining-relay.mts mirror-source.mts mirror-store.mts mirror.mts native-rpc.mts openapi.mts performance.mts preview-child.mts reader.mts rpc.mts settlements.mts snapshot.mts stream.mts testnet-bridge.mts vault.mts'
    'backend/runtime' = 'cli.mts confidential.mts index.mts'
    'backend/pool' = 'coordinator.mts dashboard.mts http.mts operator.mts receipt.mts split.mts tls.mts work10.mts worker.mts'
    'backend/network' = 'candidate11.mts history.mts index.mts journal.mts mesh-validator.mts mesh.mts native.mts operator-handoff.mts operator-reader.mts operator.mts private-endpoints.mts protocol.mts server-ceremony.mts server.mts worker.mts'
    'backend/ledger' = 'asset-rules.mts atomic.mts commerce.mts council11.mts economy.mts emission.mts envelope.mts escrow.mts fee-policy.mts index.mts invoices.mts markets11.mts mining.mts parallel.mts protected.mts publication.mts registry.mts shield.mts signatures.mts token-profile.mts transfer-worker.mts'
    'backend/exchange' = 'cli.mts index.mts notify.mts'
    'backend' = 'records.mts server.mts strict.json tsconfig.json'
    'typescript/web' = 'native-site.ts portal.ts crypto.d.ts advanced-guides.ts agility-worker.ts agility.ts app.ts asset-controls.ts commerce.ts community.ts continuity.ts desk11.ts dom.ts downloads.ts education.ts envelope.ts explorer.ts field-guides.ts gpu.ts guides.ts identity.ts insights.ts lab-guides.ts landing-network.ts markets.ts media.ts mining.ts models.d.ts motion.ts operations.ts payments.ts phases.ts pilot.ts portable.ts proof-format.ts proof-worker.ts protocol-guides.ts publication.ts results.ts routing.ts safe-intent.ts safe-worker.ts safe.ts shield.ts sign-worker.ts statements11.ts studio.ts suite.ts tiers.ts upgrade-guides.ts wallet.ts'
    'typescript/wallets' = 'app.ts platform.d.ts'
    'typescript/sdk' = 'connect.mts exchange.mts index.mts light10.mts proofs.mts tsconfig.json'
    'typescript/pool' = 'dashboard.ts'
    'typescript/miners' = 'phone.ts proof.ts'
    'typescript/client' = 'agility.ts browser.ts pow.ts qrcode.d.ts safe-crypto.ts'
    'typescript' = 'strict.json tsconfig.json'
    '' = 'CHANGELOG.md ROADMAP.md Start-Rust.ps1 CONTRIBUTING.md LICENSE NOTICE SECURITY.md NETWORK-20.md .gitattributes FEATURES-11.md FEATURES-10.md .gitignore AGILITY.md API.md ARTWORK.md COMPARISON.md LOCAL-NETWORK.md package-lock.json package.json PERFORMANCE.md README.md RESEARCH.md REVIEW.md server.mjs Start-Orethium.cmd THIRD-PARTY.txt INTEGRATION.md Start-Preview.cmd'
    '.github' = 'PULL_REQUEST_TEMPLATE.md dependabot.yml'
    '.github/ISSUE_TEMPLATE' = 'bug_report.md feature_request.md'
    'deployment/linux' = 'README.md oth.service.in run-role'
    '.github/workflows' = 'cross-host.yml release-verify.yml codeql.yml local.yml README.md'
    'docs' = 'BUILD-40.md JOURNAL-40.md OPERATORS-40.md COMPATIBILITY-40.md BUILD-39.md JOURNAL-39.md OPERATORS-39.md COMPATIBILITY-39.md BUILD-38.md JOURNAL-38.md OPERATORS-38.md COMPATIBILITY-38.md BUILD-37.md JOURNAL-37.md OPERATORS-37.md COMPATIBILITY-37.md BUILD-36.md JOURNAL-36.md OPERATORS-36.md BUILD-35.md JOURNAL-35.md OPERATORS-35.md BUILD-34.md JOURNAL-34.md OPERATORS-34.md BUILD-33.md JOURNAL-33.md OPERATORS-33.md BUILD-32.md JOURNAL-32.md OPERATORS-32.md BUILD-31.md JOURNAL-31.md OPERATORS-31.md BUILD-30.md JOURNAL-30.md OPERATORS-30.md BUILD-29.md JOURNAL-29.md OPERATORS-29.md BUILD-28.md JOURNAL-28.md OPERATORS-28.md BUILD-27.md BUILD-26.md BUILD-25.md ARCHIVE-25.md BUILD-24.md ADMISSION-23.md BUILD-23.md OPERATORS-23.md NATIVE-23.md REVIEW-23.md POOL-23.md PORTAL-23.md ADMISSION-22.md REVIEW-22.md BUILD-22.md NATIVE-22.md OPERATORS-22.md REVIEW-21.md BUILD-21.md NATIVE-21.md OPERATORS-21.md BUILD-20.md NATIVE-20.md OPERATORS-20.md BUILD-19.md NATIVE-19.md OPERATORS-19.md BUILD-18.md COMPONENTS.md NATIVE-18.md TYPESCRIPT.md BUILD-17.md BUILD-16.md BUILD-14.md BUILD-15.md QUANTUM-SECURITY.md'
    'client' = 'agility.js browser.js pow.js safe-crypto.js'
    'companion' = 'qualify-android.ps1 release-apk.ps1 build.gradle settings.gradle README.md'
    'companion/app' = 'build.gradle'
    'companion/app/src' = ''
    'companion/app/src/main' = 'AndroidManifest.xml'
    'companion/app/src/main/java' = ''
    'companion/app/src/main/java/dev' = ''
    'companion/app/src/main/java/dev/orethium' = ''
    'companion/app/src/main/java/dev/orethium/portfolio' = 'MainActivity.java'
    'companion/app/src/main/res' = ''
    'companion/app/src/main/res/drawable-nodpi' = 'oth.png'
    'companion/app/src/main/res/xml' = 'network_security_config.xml'
    'desktop' = 'TransferDialog.cs Orethium.cs build.ps1 README.md'
    'evidence' = 'continuity.json payouts20.json continuity-ui.json audit11.json tests11.txt devices11.json handoff11.json performance11.json sustained11.json sustained11-dedicated.json layout11.json hero11.json desk11.json phone11.json guides11.json verified11.json sdk11-verified.json layout10.json suite10.json shield10.json commerce10.json sustained10.json hero10.json dashboard10.json verified10.json health10.json guides10.json polish10.json attest10.json headers07.json servers07.json agility.json assets.json baseline-030.json browser.json economics.json emission.json explorer.json field.json gpu.json guides.json health.json hybrid-benchmark.json hybrid.json identity.json layouts.json local-verification.json media-ui.json mesh.json motion.json operators.json parallel.json payouts.json performance.json phone.json polish.json quorum.json readiness.json review.json rust-interop.txt rust-tests.txt rust-verification.txt servers.json solana-sample.json studio.json sustained-40.json sustained.json tests.txt throughput-trials.json throughput.json transport.txt upgrade.json wallets.json pool08.json layout08.json hero08.json dashboard09.json layout09.json hosts09.json servers09.json sustained09.json hero09.json views09.json android09.json'
    'exchange' = 'notify.md notify.mjs notify.test.mjs README.md index.mjs index.test.mjs cli.mjs'
    'ledger' = 'participation.test.mjs atomic.mjs atomic.test.mjs invoices.mjs invoices.test.mjs markets11.mjs council11.mjs markets11.test.mjs commerce.mjs commerce.test.mjs COMMERCE.md registry.mjs registry.test.mjs shield.mjs shield.test.mjs SHIELD.md addresses.test.mjs ASSET-RULES.md asset-rules.mjs asset-rules.test.mjs batch.test.mjs economy.mjs economy.test.mjs emission.mjs envelope.mjs envelope.test.mjs ENVELOPES.md escrow.mjs escrow.test.mjs fast.test.mjs fee-policy.mjs fee-policy.test.mjs index.mjs ledger.test.mjs mining.mjs mining.test.mjs parallel-benchmark.mjs parallel.mjs parallel.test.mjs PROTECTED.md protected.mjs protected.test.mjs publication.mjs README.md signatures.mjs token-design.md token-profile.mjs token-profile.test.mjs transfer-worker.mjs'
    'miners' = 'build.mjs check.mjs phone.css phone.html phone.js proof.js proof.test.mjs README.md template.html Start-Miner.cmd'
    'miners/android' = 'build.gradle settings.gradle'
    'miners/android/app' = 'build.gradle'
    'miners/android/app/src' = ''
    'miners/android/app/src/main' = 'AndroidManifest.xml'
    'miners/android/app/src/main/java' = ''
    'miners/android/app/src/main/java/dev' = ''
    'miners/android/app/src/main/java/dev/orethium' = ''
    'miners/android/app/src/main/java/dev/orethium/phoneminer' = 'MinerActivity.java'
    'miners/android/app/src/main/res' = ''
    'miners/android/app/src/main/res/drawable' = 'orethium.xml'
    'miners/android/app/src/main/res/xml' = 'network_security_config.xml'
    'miners/ios' = 'Info.plist Miner.swift'
    'miners/ios/Assets.xcassets' = 'Contents.json'
    'miners/ios/Assets.xcassets/AppIcon.appiconset' = 'AppIcon.png Contents.json'
    'miners/ios/OrethiumMiner.xcodeproj' = 'project.pbxproj'
    'network' = 'linux.sha256 release-pin.mjs runtime.mts native.mjs COMMITTEE.md HISTORY.md MIRRORS.md history.mjs server-drill.mjs HANDOFF.md candidate11.mjs operator-handoff.mjs COMPACT.md index.mjs journal.mjs mesh-check.mjs mesh-validator.mjs MESH.md mesh.mjs operator-check.mjs operator.mjs OPERATORS.md protocol.mjs README.md server-ceremony.mjs server-check.mjs server.mjs SERVERS.md worker.mjs private-endpoints.mjs operator-reader.mjs PRIVATE-HOSTS.md'
    'network/tests' = 'participation.test.mjs handoff.test.mjs throughput11.test.mjs disagreement.mjs mesh-lifecycle.test.mjs mesh-transport.test.mjs mesh.test.mjs network.test.mjs owner.mjs parallel-vote.test.mjs servers.test.mjs transition.mjs private-hosts.test.mjs operator-reader.test.mjs'
    'pool' = 'receipt.mjs split.mjs work10.mjs work10.test.mjs coordinator.mjs http.mjs operator.mjs pool.test.mjs README.md tls.mjs tls.test.mjs worker.mjs dashboard.mjs dashboard.html dashboard.js dashboard.css dashboard.test.mjs dashboard-ui.mjs'
    'release' = 'CHECKLIST.md COMMUNITY-TEST.md ECOSYSTEM.md GENESIS.md GRANT-FIT.md MAINNET.md MONITORING.md OPERATORS.md README.md RELEASE-NOTES.md SECURITY.md WALLET-REVIEW.md'
    'release-tools' = 'components.py build.ps1 checks.mjs cli.mjs COMMUNITY.md README.md rehearse.mjs release.test.mjs review.json'
    'runtime' = 'cli.mjs CONFIDENTIAL.md confidential.mjs index.mjs README.md runtime.test.mjs'
    'runtime/examples' = 'high-score.wat running-total.wat stock-remaining.wat'
    'rust' = 'operator-interop.mjs node-interop.mjs execution-interop.mjs rpc-interop.mjs miner-interop.mjs validator-interop.mjs testnet-interop.mjs .gitignore Cargo.lock Cargo.toml envelope-check.mjs interop.mjs README.md'
    'rust/tests' = 'pool.rs admission.rs'
    'rust/examples' = 'throughput.rs native.rs interop.rs wallet_verify.rs'
    'rust/mobile' = 'handoff.rs bridge.rs Cargo.lock Cargo.toml module.modulemap oth_wallet.h OthWallet.cs OthWallet.java OthWallet.swift README.md'
    'rust/mobile/tests' = 'handoff.mjs BindingCheck.cs BindingCheck.java gpu.mjs verify.mjs'
    'rust/mobile/gpu' = 'Cargo.lock Cargo.toml'
    'rust/src' = 'web_bridge.rs review-files.txt archive_transport.rs exercise_log.rs frame_runs.rs operations.rs frame_delta.rs payqueue.rs shared_history.rs watch.rs cold.rs monitor.rs trial.rs devnet.rs assurance.rs grouping.rs qualification.rs field.rs site-downloads.json site-openapi.json web_auth.rs web_community.rs web_explorer.rs web_services.rs web_market_archive.rs web_state.rs web_write.rs reviews.rs distribution.rs archive.rs settlements.rs site.css site.html site.rs storage.rs verify_workers.rs pool.rs portal.rs portal.html portal.css explorer.rs cluster.rs admission.rs recent.rs views.rs preflight.rs reader.rs readiness.rs checkpoint.rs frames.rs query.rs recovery.rs accounts.rs asset_profile.rs assets.rs commerce.rs contracts.rs evidence.rs gpu.rs http.rs journal.rs mesh.rs node.rs registry.rs shield.rs vault.rs wallet.rs execution.rs miner.rs validator.rs rpc.rs lib.rs main.rs protected.rs transfer.rs verify.rs'
    'sdk' = 'native.ts CLIENTS.md connect.mjs light10.mjs light10.test.mjs orethium.php orethium.py index.d.mts index.mjs proofs.mjs exchange.d.mts exchange.mjs'
    'services' = 'native-rpc.mjs testnet-bridge.mjs dispatch.mjs mirror.mjs mirror-store.mjs mirror-source.mjs settlements.mjs build-pin.mjs downloads.mjs compact10.mjs blind-jobs.mjs catalog.mjs community.mjs drill.mjs gateway.mjs identity.mjs mining-relay.mjs openapi.mjs performance.mjs rpc.mjs snapshot.mjs stream.mjs vault.mjs websocket.cjs connect.mjs http.mjs reader.mjs preview-child.mjs'
    'staking' = 'cli.mjs example-results.json index.mjs README.md scenario.mjs staking.test.mjs'
    'test' = 'storage.test.mts transfer04.test.mts operator-trial.test.mts review-evidence.test.mts portable-handoff.test.mjs qr-bundle.test.mjs testnet-bridge.test.mjs committee-handoff.test.mjs committee.test.mjs continuity.test.mjs history.test.mjs mirror.test.mjs settlements.test.mjs app-audit.test.mjs builds11.test.mjs portable.test.mjs agility.test.mjs app.test.mjs blind-jobs.test.mjs community.test.mjs mining-relay.test.mjs services.test.mjs upgrade07.test.mjs vault.test.mjs integration08.test.mjs wallet-recovery.test.mjs preview.test.mjs'
    'privacy' = 'Cargo.toml Cargo.lock provider.mjs provider.test.mjs'
    'privacy/src' = 'air.rs main.rs'
    'tools' = 'verify-bridge.py cross-host.py verify-operator.py performance-gate.py release-verify.py build-space.mjs handoff-check.mts site-check.mts cluster-check.mts lab-ports.mts fixture.mjs typecheck.mts typescript.mts tooling.mts gateway-check.mts review-evidence.mts backend.mts operator-trial.mts field-evidence.mts field-evidence.test.mjs devnet.mts install-native.mts native-check.mjs native-rate.mjs typescript.mjs native-rpc.mjs portfolio-check.mjs qr-bundle.mjs committee-pilot.mjs continuity-ui.mjs continuity.mjs gateway.mjs mirror-ui.mjs mirror.mjs source-bundle.mjs testnet-preview.mjs typecheck.mjs lint-assets.mjs flows-regression.mjs desk-ui.mjs verify-downloads.mjs ATTESTATIONS.md commerce-ui.mjs light10.mjs release10.mjs release10.test.mjs shield-ui.mjs suite-ui.mjs agility-ui.mjs agility.mjs assets-ui.mjs benchmark.mjs browser-smoke.mjs demo.mjs economic-simulation.mjs emission-simulation.mjs explorer-ui.mjs field-check.mjs gpu-check.mjs guides-check.mjs hybrid-benchmark.mjs hybrid-ui.mjs icons.mjs identity-ui.mjs media-ui.mjs monitor.mjs motion-check.mjs payouts-ui.mjs performance.mjs polish-ui.mjs report.mjs review.mjs snapshot.mjs studio-check.mjs sustained.mjs throughput.mjs upgrade-check.mjs verify.mjs layout-check.mjs wallet-ui.mjs preview.mjs'
    'transport' = 'demo.mjs mesh.mjs qkd-test-certs.ps1 QKD.md qkd.mjs qkd.test.mjs README.md receiver.mjs session.mjs transport.test.mjs'
    'wallets' = 'platform.d.ts app.js build.mjs README.md smoke.mjs'
    'wallets/android' = 'build.gradle settings.gradle'
    'wallets/android/app' = 'build.gradle'
    'wallets/android/app/src' = ''
    'wallets/android/app/src/main' = 'AndroidManifest.xml'
    'wallets/android/app/src/main/java' = ''
    'wallets/android/app/src/main/java/dev' = ''
    'wallets/android/app/src/main/java/dev/orethium' = ''
    'wallets/android/app/src/main/java/dev/orethium/localwallet' = 'MainActivity.java'
    'wallets/android/app/src/main/res' = ''
    'wallets/android/app/src/main/res/drawable-nodpi' = 'oth.png'
    'wallets/android/app/src/main/res/xml' = 'data_rules.xml'
    'wallets/extension' = 'manifest.json'
    'wallets/extension/icons' = '128.png 16.png 48.png'
    'wallets/extension/ui' = 'index.html mark.svg OFL.txt plex-400.woff2 plex-700.woff2 THIRD-PARTY.txt wallet.css wallet.js oth.png'
    'wallets/ios' = 'verify-release.py Info.plist Orethium.swift'
    'wallets/ios/Assets.xcassets' = 'Contents.json'
    'wallets/ios/Assets.xcassets/AppIcon.appiconset' = 'AppIcon.png Contents.json'
    'wallets/ios/Orethium.xcodeproj' = 'project.pbxproj'
    'web' = 'native-site.js portal.js landing-network.js landing-network.css pilot.js continuity.css continuity.html continuity.js dom.js downloads.js desk11.js statements11.js release11.css commerce.js commerce.css portable.js suite.js suite.css shield.js shield.css advanced-guides.js agility-crypto.js agility-worker.js agility.css agility.js app.js asset-controls.css asset-controls.js aurora.css community.css community.js crypto.js dashboard.css design.css education.js emissions.css envelope.js explorer.css explorer.js field-guides.js flow.css gpu.js guides.js help.css icons.js identity.js index.html insights.css insights.js lab-guides.js markets.js media.css media.js mesh.css mining.js motion.css motion.js operations.css operations.js payments.js phases.js polish.css pow-worker.js proof-format.js proof-worker.js protocol-guides.js publication.js results.js routing.js safe-crypto.js safe-intent.js safe-worker.js safe.css safe.js sign-worker.js speed.css studio.css studio.js style.css tiers.js upgrade-guides.js wallet.js refine.css wallet.css'
    'web/assets' = 'gems.png horizon.png mark.svg oth.png regions.png studio.png'
    'web/fonts' = 'OFL.txt plex-400.woff2 plex-500.woff2 plex-600.woff2 plex-700.woff2'
}
$excluded = '(?i)(?:^|/)(?:node_modules|target|\.oth-scratch|\.git|\.env(?:\..*)?|data(?!_rules\.xml$)(?:[-_][^/]*)?|wallet|secrets?|logs?|private(?!-endpoints\.m[jt]s$|-hosts\.test\.mjs$|-hosts\.case\.mts$|-hosts\.md$)(?:[-_].*)?|keys?)(?:/|$)|(?:\.sqlite[^/]*|\.db|\.wallet\.json|\.oth|\.vault|\.poolstate|\.pk8|\.jks|\.pem|\.key|\.pfx|\.p12|\.log(?:\.\d+)?|\.exe|\.dll|\.bak|\.tmp)$'
$sensitive = '(?i)-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----|["''](?:private[_-]?key|secret[_-]?key|seed|mnemonic|passphrase|x-oth-local|password|token|psk)["'']\s*:\s*["''][^"'']{8,}["'']|[A-Za-z0-9+/]{512,}={0,2}'
$records = [ordered]@{}
foreach ($folder in $approved.Keys) {
    $localFolder = if ($folder) { Join-Path $project $folder } else { $project }
    Assert-OrethiumRegularPath $localFolder
    $names = @($approved[$folder].Split(' ', [StringSplitOptions]::RemoveEmptyEntries))
    if ($folder) {
        foreach ($child in Get-ChildItem -LiteralPath $localFolder -Force) {
            $rel = "$folder/$($child.Name)"
            if ($rel -match $excluded) { continue }
            if ($child.PSIsContainer) {
                if ($approved.Keys -cnotcontains $rel) { throw "Unreviewed subdirectory: $rel" }
            } elseif ($names -cnotcontains $child.Name) {
                throw "Unreviewed source path: $rel"
            }
        }
    }
    foreach ($name in $names) {
        $relative = if ($folder) { "$folder/$name" } else { $name }
        if ($relative -match $excluded) { throw "Excluded path in inventory: $relative" }
        $path = Join-Path $localFolder $name
        if (-not (Test-Path -LiteralPath $path -PathType Leaf)) {
            throw "Missing required release member: $relative"
        }
        Assert-OrethiumRegularPath $path
        $scanHash = (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash
        if ($name -notmatch '\.(png|woff2)$') {
            $text = [System.IO.File]::ReadAllText($path)
            if ($relative -ceq 'miners/phone.html') {
                $phoneEvidence = Get-Content -LiteralPath (Join-Path $project 'evidence/phone11.json') -Raw | ConvertFrom-Json
                if ($scanHash -ine $phoneEvidence.sha256) { throw 'Phone evidence digest mismatch' }
                $logo = Join-Path $project 'web/assets/oth.png'
                Assert-OrethiumRegularPath $logo
                if ((Get-FileHash -LiteralPath $logo).Hash -cne '18D5CA705E4F2D1CA0DBFEDFE716139F786FFA3DDCCEBCB2B76C67AA6951CD2F') {
                    throw 'Unexpected embedded phone logo'
                }
                # Reconstruct the exact 110-character lines emitted by miners/build.mjs
                # from the pinned PNG. Only this literal attribute may be elided.
                $prefix = 'data:image/png;base64,'
                $base64 = [Convert]::ToBase64String([IO.File]::ReadAllBytes($logo))
                $wrapped = [regex]::Replace($base64, '(.{110})(?=.)', "`$1`n")
                $uri = 'src="' + $prefix + $wrapped + '"'
                $position = $text.IndexOf($prefix, [StringComparison]::Ordinal)
                if ($position -lt 5 -or $text.LastIndexOf($prefix, [StringComparison]::Ordinal) -ne $position -or
                    $text.IndexOf($uri, [StringComparison]::Ordinal) -ne ($position - 5)) {
                    throw 'Expected exactly one matching Orethium phone logo'
                }
                $text = $text.Replace($uri,'checked-local-logo')
                foreach($font in @('plex-400.woff2','plex-700.woff2')) {
                    $font64 = [Convert]::ToBase64String([IO.File]::ReadAllBytes((Join-Path $project "web/fonts/$font")))
                    $text = $text.Replace("data:font/woff2;base64,$font64",'checked-local-font')
                }
            }
            if ($relative -cin @('ledger/token-profile.test.mjs','tooling/ledger/token-profile.case.mts')) {
                # One fixed 16px canvas WebP regression fixture. Do not allow
                # other Base64 payloads or exempt the remainder of the test.
                $images = [regex]::Matches($text, "const webp = prefix \+ '([A-Za-z0-9+/]{819}=)';")
                if ($images.Count -ne 1) { throw 'Expected the reviewed WebP test fixture' }
                $bytes = [Convert]::FromBase64String($images[0].Groups[1].Value)
                $stream = [IO.MemoryStream]::new($bytes)
                try { $imageHash = (Get-FileHash -InputStream $stream -Algorithm SHA256).Hash }
                finally { $stream.Dispose() }
                if ($imageHash -cne '52E453C562507300ACC3BA18B737DE86250201CFA61D5D534A173000E718159F') {
                    throw 'Unexpected WebP fixture'
                }
                $text = $text.Remove($images[0].Index, $images[0].Length)
            }
            if ($relative -ceq 'evidence/agility.json') {
                # Verify the public receipt independently via Noble and Node
                # before excising just two public keys and four signatures.
                # Every other byte stays subject to the ordinary secret checks.
                $proof = $text | ConvertFrom-Json
                $report = & node (Join-Path $project 'tools/agility.mjs') example
                if ($LASTEXITCODE -ne 0) { throw 'Agility signature verification failed' }
                $confirmed = ($report -join [Environment]::NewLine) | ConvertFrom-Json
                if ($confirmed.verified -ne $true -or $confirmed.signaturesChecked -ne 4 -or
                    $confirmed.nativeSignaturesChecked -ne 4 -or $confirmed.previous -cne $proof.result.previous -or
                    $confirmed.current -cne $proof.result.current -or $confirmed.tip -cne $proof.replay.tip -or
                    $confirmed.network -cne $proof.replay.network -or $confirmed.genesis -cne $proof.replay.genesis -or
                    $confirmed.height -ne $proof.replay.height) { throw 'Agility report mismatch' }
                $verified = @(
                    $proof.pin.signers[0].publicKey
                    $proof.receipt.successor.signers[0].publicKey
                    $proof.receipt.approvals[0]
                    $proof.receipt.approvals[1]
                    $proof.receipt.attestation[0]
                    $proof.receipt.attestation[1]
                )
                $widths = @(3904,3904,6618,15712,6618,15712)
                for ($i=0; $i -lt $widths.Length; $i++) {
                    $value = $verified[$i]
                    if ($value.Length -ne $widths[$i] -or $value -cnotmatch '^[0-9a-f]+$') {
                        throw 'Malformed verified public value'
                    }
                    $quoted = '"' + $value + '"'
                    $position = $text.IndexOf($quoted, [StringComparison]::Ordinal)
                    if ($position -lt 0 -or $text.LastIndexOf($quoted, [StringComparison]::Ordinal) -ne $position) {
                        throw 'Repeated or missing public receipt value'
                    }
                    $text = $text.Replace($quoted, '"verified-public-value"')
                }
            }
            if ($text -match $sensitive) { throw "Potential secret or unexpected binary payload in $relative" }
        }
        if ((Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash -cne $scanHash) {
            throw "Source changed during inventory review: $relative"
        }
        $member = "orethium/$relative"
        if ($records.Contains($member)) { throw "Duplicate member: $member" }
        $records.Add($member, [pscustomobject]@{
            File = $path
            Length = (Get-Item -LiteralPath $path -Force).Length
            Hash = $scanHash
        })
    }
}
foreach ($file in @('package.json','package-lock.json')) {
    # npm's lockfile uses an empty key for its root package. Windows PowerShell
    # cannot convert that key to a property, so rename it in memory only.
    $raw = [System.IO.File]::ReadAllText((Join-Path $project $file))
    $metadata = ($raw -replace '(?m)^(\s*)""\s*:', '$1"__root_package__":') | ConvertFrom-Json
    if ($metadata.name -cne 'orethium-local' -or $metadata.version -cne '0.11.0') {
        throw "Release metadata mismatch in $file"
    }
}

try {
    $archive = [System.IO.Compression.ZipFile]::Open($staged, [System.IO.Compression.ZipArchiveMode]::Create)
    try {
        foreach ($member in $records.Keys) {
            $record = $records[$member]
            $entry = $archive.CreateEntry($member, [System.IO.Compression.CompressionLevel]::Optimal)
            $entry.LastWriteTime = [System.DateTimeOffset]::new(2000,1,1,0,0,0,[System.TimeSpan]::Zero)
            $stream = $entry.Open()
            try {
                $source = [System.IO.File]::OpenRead($record.File)
                try { $source.CopyTo($stream) } finally { $source.Dispose() }
            } finally { $stream.Dispose() }
        }
    } finally { $archive.Dispose() }

    $seen = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::Ordinal)
    $archive = [System.IO.Compression.ZipFile]::OpenRead($staged)
    try {
        if ($archive.Entries.Count -ne $records.Count) { throw 'Unexpected ZIP member count' }
        foreach ($entry in $archive.Entries) {
            $member = $entry.FullName
            if ($member -cnotmatch '^orethium/[^\\]+$' -or $member -match $excluded -or
                $member -match '(^|/)\.\.?(/|$)' -or $records.Keys -cnotcontains $member -or
                -not $seen.Add($member)) { throw "Unexpected archive entry: $member" }
            $record = $records[$member]
            $stream = $entry.Open()
            try { $actual = (Get-FileHash -InputStream $stream -Algorithm SHA256).Hash }
            finally { $stream.Dispose() }
            $current = (Get-FileHash -LiteralPath $record.File -Algorithm SHA256).Hash
            if ($entry.Length -ne $record.Length -or $actual -cne $record.Hash -or $current -cne $actual) {
                throw "Archive/source SHA-256 mismatch: $member"
            }
        }
    } finally { $archive.Dispose() }

    $verifiedHash = (Get-FileHash -LiteralPath $staged -Algorithm SHA256).Hash
    [System.IO.File]::Move($staged, $destination)
    if ((Get-FileHash -LiteralPath $destination -Algorithm SHA256).Hash -cne $verifiedHash) {
        throw 'Published archive hash mismatch'
    }
    Write-Output "ZIP $destination"
    Write-Output "Verified $($seen.Count) members against source SHA-256 hashes"
    Write-Output "Bytes $((Get-Item -LiteralPath $destination).Length)"
    Write-Output "SHA256 $verifiedHash"
} finally {
    if (Test-Path -LiteralPath $staged -PathType Leaf) {
        Remove-Item -LiteralPath $staged -Force
    }
}




