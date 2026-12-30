# OTH Portfolio for Android 0.11.0

This optional native viewer tracks one **public** Orethium devnet address over a USB connection to a trusted computer. It is separate from the offline wallet. It cannot create a wallet, hold keys, approve a transaction or sign a message. Never paste a private key, recovery phrase, password or backup into this app.

## Verify build 40

Place the downloaded APK and signed `Orethium-0.11.0-Builds.json` in the same directory. From a trusted checkout with an independently confirmed public key pin run `node tools/verify-downloads.mjs ../downloads Orethium-Portfolio-0.11.0-android-debug.apk`, replacing the directory as needed. Check Android build code 40 and the signing identity before updating. The read-only companion needs network access to the forwarded local reader. It never needs a wallet unlock.

The address field checks exactly 61 ASCII characters after trimming. It preserves the mixed-case address and rejects oversized input before copying the text. This local format check does not establish account ownership.

## Connect your reader

1. Start the Orethium development node on your trusted computer. Obtain its 64-character genesis hash from your independent node operator or a trusted local record. For a fresh personal test network you control, the following PowerShell command displays the hash directly from your own node. Verify it before proceeding.

   ```powershell
   (Invoke-RestMethod http://127.0.0.1:20040/api/status).genesis
   ```

2. Use the read-only Rust reader, separate from the site and writer. If the supervisor already started the reader on 27419, skip this step. Otherwise, in the extracted Windows node directory, open a second PowerShell window and run the following commands for the default four-validator Devnet. A source build uses `.\rust\target\release\oth.exe` instead. Keep this window open.

   ```powershell
   $pin = Read-Host "Verified genesis hash"
   .\oth.exe reader $pin "27410,27411,27412,27413" 27419
   ```

3. Install Android platform tools on the trusted computer. Enable USB debugging on a dedicated Android 9 or newer test device and authorize only this computer. Connect over USB. From the folder containing the APK, run the following commands. When multiple devices are connected, specify the intended device with `adb -s SERIAL` on every command.

   ```powershell
   adb devices
   adb install -r Orethium-Portfolio-0.11.0-android-debug.apk
   adb reverse tcp:27419 tcp:27419
   ```

4. Open **OTH Portfolio**. Tap **Reader** to choose the intended network. Enter the full mixed-case public address and that network’s independently checked genesis hash. Tap **Watch address**. Changing the reader clears both fields. If the connection drops, the app stays on the selected port.

   The viewer shows the last checked block, latest nonce, changed signing authority, liquid, staked and vesting OTH, token locks and vesting, and the NFT count. The displayed OTH total includes unclaimed vesting and any OTH held in open buy orders reported by the 0.11 reader. Only available funds can be spent. Amounts show six or fewer fractional digits. **Refresh now** performs an immediate check. Automatic checks run five seconds after the previous check finishes while the app is active. They resume when the app returns to the foreground.

5. Tap **Forget** to clear the address and pin. Remove the bridge, unplug the device and turn off USB debugging when finished.

   ```powershell
   adb reverse --remove tcp:27419
   ```

## Choose the matching reader

| Android reader | Port on both ends | Required votes |
|---|---:|---|
| Build 40, default Devnet | 27419 | 3 of 4 |
| Build 40 Pilot | 27519 | 5 of 7 |
| Build 39 | 27219 | 3 of 4 |
| Build 39 Pilot | 27319 | 5 of 7 |
| Build 38 | 27019 | 3 of 4 |
| Build 38 Pilot | 27119 | 5 of 7 |
| Build 37 | 26819 | 3 of 4 |
| Build 37 Pilot | 26919 | 5 of 7 |
| Build 36 | 26619 | 3 of 4 |
| Build 36 Pilot | 26719 | 5 of 7 |
| Build 35 | 26419 | 3 of 4 |
| Build 35 Pilot | 26519 | 5 of 7 |
| Build 34 | 26219 | 3 of 4 |
| Build 34 Pilot | 26319 | 5 of 7 |
| Build 33 | 26019 | 3 of 4 |
| Build 33 Pilot | 26119 | 5 of 7 |
| Build 32 Preview | 25919 | 3 of 4 |
| Build 32 | 25519 | 3 of 4 |
| Build 32 Pilot | 25819 | 5 of 7 |
| Builds 31, 30, 29 and 28 | 25419, 25319, 25219 and 25119 respectively | 3 of 4 or 5 of 7 |
| Compatibility | 19749 | 3 of 4 or 5 of 7 |

Use a trusted read-only reader and match the port on both ends of the USB connection. The reader checks the HTTP Host header. Forwarding one port to a different port fails that check. If the port is busy, use a different test computer or free the intended port first. Keep the check enabled.

For the Build 40 pilot, obtain its separate genesis pin from a trusted operator. Use `adb reverse tcp:27519 tcp:27519`, select **Build 40 Pilot**, and remove that bridge with `adb reverse --remove tcp:27519` when finished. The viewer checks the selected committee before sending your account address.

## Trust and limitations

Before disclosing a watched address, Build 40 verifies the pinned genesis, the read-only profile, the committee size, the quorum and Suite 04. After the first successful read it also rejects a changed network identifier, a lower height or a different tip at the same height before sending the address. Forgetting the address clears the local comparison. Responses with duplicate JSON keys, non-integer numbers, invalid UTF-8, trailing data or excessive nesting are rejected. The viewer also validates each portfolio page against the original tip and height and refuses native supply above the one billion OTH cap.

- The only Android permission is `INTERNET`. The app uses direct HTTP GET requests to `127.0.0.1` on port 27419, 27519, 26819, 26919, 26619, 26719, 26419, 26519, 26219, 26319, 26019, 26119, 25919, 25519, 25819, 25419, 25319, 25219, 25119 or 19749, with redirects and proxies disabled. It accepts no configurable origin. The reader handles checksum validation of public addresses and verification of the chain.
- Every refresh checks `/api/status` for the pinned genesis hash, read-only mode, connected state, expected currency, Suite 04 and a supported local profile with three of four or five of seven votes required before requesting `/api/portfolio/{address}`. It checks that the account, network, block tip, native balance components, OTH supply, NFT count, nonce and signing authority match across all pages. A conflict hides the entire result until a consistent refresh succeeds. A changed tip during pagination triggers a retry. The app hides balances on errors, including a lost USB connection. It rejects portfolios above 1,000 token holdings to bound memory use.
- The genesis check protects against accidental network mix-ups. It does not authenticate the USB host, the reader or other software on the device. A malicious local service can report a false balance. Trust both devices, avoid shared computers and use only test assets. The USB bridge can expose the public reader to other apps on the device while active.
- The app retains watch details only in memory. Process death requires reconnecting. A keyboard, clipboard or system screenshot can retain public data. The APK is locally debug-signed for testing.

## Build from source

Open this `companion` directory in Android Studio with JDK 17, Android SDK 36 and compatible Gradle 8.13. Run the app module or run `gradle :app:assembleDebug` from this directory using an installed Gradle. The debug output is under `app/build/outputs/apk/debug/`. No wallet files, keystore or production credentials are required.

## Check a local installation

Compare the displayed amounts with the public reader response, dividing raw amounts by 1,000,000. Change one digit of the trusted hash after tapping **Forget** and verify that the app shows a mismatch without displaying balances. Reconnect with the correct hash. Remove the USB reverse rule, refresh and verify the offline message. Restore the rule and wait for the next automatic refresh.

## Optional Android publisher workflow

The development APKs remain signed with the local debug certificate. For an independently reviewed **unsigned** release APK, use `companion/release-apk.ps1` in PowerShell 7 on an isolated Windows signing computer. This script also supports the offline Android wallet and phone miner. It does not sign blockchain transactions.

1. Obtain the approved unsigned APK digest and expected publisher certificate SHA-256 digest independently. Keep the signing keystore outside the repository and downloads. Use trusted JDK 17 and Android SDK build tools with 16 KB alignment support. Run only the trusted signing tools in this session.
   Before loading any credentials, check the approved input on its own. Use your application's name in the example.

   ~~~powershell
   ./companion/release-apk.ps1 -Preflight -Name localwallet -UnsignedApk $path -InputSha256 $digest -BuildTools $buildTools -Jdk $jdkRoot
   ~~~

   This preflight rejects signed inputs, unexpected permissions and components, backup-enabled builds, misaligned files and ambiguous ZIP entries. It accepts ordinary single APKs without ZIP comments. It reads every ZIP entry and checks that the wallet includes the ARM64 Rust signing library and offline interface or the miner includes its bundled worker. A successful check reports the entry count and `Signed` as false, with no distribution APK.
   To check a planned signing identity without opening the keystore, export the public certificate as a single binary DER file on the trusted signing computer. Obtain the expected SHA-256 fingerprint from an independent record. Never supply a private key or a PFX file.

   ~~~powershell
   ./companion/release-apk.ps1 -Preflight -Name localwallet -UnsignedApk $path -InputSha256 $digest -BuildTools $buildTools -Jdk $jdkRoot -PublisherCertificate $publicDer -PublisherSha256 $expectedPublisher
   ~~~

   This optional check compares the fingerprint, verifies current validity and rejects development identities, certificate authorities and certificates that prohibit digital signatures. A successful result includes the certificate fingerprint and UTC expiry. It leaves the APK unsigned. Only the signing step can establish possession of the matching key. Check the resulting package independently before distribution.

   The certificate preflight also returns a reproducible `ReviewRecord` and its `ReviewSha256`. The record binds the application ID, build, reviewed APK and publisher fingerprint to the exact release script, Android inspection and signing tools, Java and keytool executables, JVM library and JDK modules. Hash the record as UTF-8 without a byte order mark. Preserve its LF line endings and final LF. Check each file against your trusted build environment. The record is a checksum. It cannot establish who approved the build.

   Keep the approved hash in a separate authenticated review record. Use identical tool and script bytes for signing and verification. To rehearse the handoff, repeat the certificate preflight with `-ReviewSha256 $approvedReview` from the independent record and require `ReviewMatched` to be true. If any input changed, review it again. Never copy a replacement hash from an untrusted signing machine. The script holds the listed files open for reading and rejects inherited `JAVA_TOOL_OPTIONS`, `JDK_JAVA_OPTIONS` and `_JAVA_OPTIONS`. Other operating system and runtime files still depend on a trusted host.

2. Use your secret manager to set process variables `OTH_PUBLISH_STORE_PASS` and `OTH_PUBLISH_KEY_PASS`. Never put passwords or private keys in scripts, shell arguments or build logs. Clear the environment and close the signing session after use.
3. Pass `-Name` with one of `portfolio`, `localwallet` or `phoneminer`, `-UnsignedApk`, `-InputSha256`, `-PublisherSha256`, `-BuildTools` (SDK build-tools version directory), `-Jdk` (JDK root), `-KeyStore`, `-Alias`, `-ReviewSha256` (independently approved hash) and a new `-OutputApk` path. Digests are 64 hexadecimal characters without separators.
4. Check the resulting APK and signing certificate digests independently before distribution. The tool checks the expected application ID, Build 40, SDK levels, permission, alignment and verified v3 signer. It signs using Android v2 and v3 and compares the name and SHA-256 of every ZIP entry to the reviewed unsigned input. It rejects the local development certificate and refuses to overwrite an existing APK. A publisher-signed APK cannot replace a debug installation under the same package ID. Use a fresh test profile and preserve existing encrypted wallet backups.


## Recheck a signed Android package offline

Use an independent verification machine with trusted JDK and Android build tools. Transfer the reviewed unsigned APK, the signed APK and the public DER certificate. Keep the keystore and its passwords on the signing machine. Obtain both APK hashes and the certificate fingerprint from independent approval records.

~~~powershell
./companion/release-apk.ps1 -VerifyRelease -Name localwallet -UnsignedApk $path -InputSha256 $digest -SignedApk $release -SignedSha256 $releaseDigest -ReviewSha256 $approvedReview -PublisherCertificate $publicDer -PublisherSha256 $expectedPublisher -BuildTools $buildTools -Jdk $jdkRoot
~~~

The command checks the approved review hash before launching the APK tools. It checks both pinned file hashes, the public certificate, the single v3 signer, package policy and every payload entry. It reports both hashes, the certificate fingerprint, expiry and verified entry count. Confirm that the mode is `VerifyRelease` and `PublisherVerified` is true. This verifies the pinned signing identity and payload. It does not establish whether the publisher is trustworthy or whether the app passed a hardware test.

For a local debug build, use the unsigned APK from the same build and the matching development APK. This separate mode accepts only the established local development fingerprint. Its `PublisherVerified` result is always false.

~~~powershell
./companion/release-apk.ps1 -VerifyDevelopment -Name localwallet -UnsignedApk $path -InputSha256 $digest -SignedApk $developerApk -SignedSha256 $developerDigest -BuildTools $buildTools -Jdk $jdkRoot
~~~

Both modes examine temporary copies. Neither mode signs files, calls a keystore, installs an application or overwrites the reviewed inputs.

## Check an installed Android build

Use a dedicated test phone with no real assets, a trusted computer, PowerShell 7, JDK 17, Android build tools and Android platform tools. Obtain the APK digest and signing certificate SHA-256 fingerprint independently. For development builds verify the signed download catalog first. Install the matching APK yourself, preserving a separately verified encrypted backup before an update. Connect by USB and authorize only your test computer. Use `adb devices` locally to select the device. Avoid sharing its serial.

From the trusted source root, set the variables for your local paths and pins. Run this command for the currently debug-signed wallet. Use `portfolio` or `phoneminer` with their corresponding pins and APK paths for the other applications. Omit `-AllowDevelopmentCertificate` for a publisher-signed build.

~~~powershell
./companion/qualify-android.ps1 -Name localwallet -Mode Physical -Serial $serial -Apk $apkPath -InputSha256 $catalogDigest -CertificateSha256 $trustedSigner -Jdk $jdkRoot -BuildTools $buildTools -Adb $adbPath -AllowDevelopmentCertificate
~~~

The script checks the APK version, SDK levels, allowed permission, alignment, v3 signature and packaged manifest. It requires the correct single launcher and rejects additional components and deep links. Every app check compares the installed APK twice and confirms that the package path and boot ID stayed the same. If another listed device claims the selected transport ID, qualification stops. The report excludes the serial, package path and boot identifier. It does not install, replace or uninstall any application. Physical qualification requires Android 11 or newer, ARM64, a locked bootloader and a production system reporting green verified boot, file encryption and enforcing SELinux. The Build 40 test profile also requires an Android security patch dated within the last 120 days according to the computer's UTC clock. Unsupported or missing device properties stop this check. Installation requirements are unchanged.

For the offline wallet, a separate native check screen requests your consent. Run it only if you personally started this check. Approve encryption and decryption of disposable random bytes with two strong biometric prompts. The check uses a temporary Android Keystore AES key under its own alias and applies the same hardware authorization policy as optional wallet protection. Only the test key is removed. The screen does not initialize the wallet vault or access a backup. Enter the completion code shown after success within three minutes. A missing enrollment, cancellation, backgrounding during the exercise or unverified cleanup cannot yield a successful result. Existing wallet use does not require this exercise.

The completion code confirms a local operator observation. It is not remote attestation. A compromised host or operating system can falsify results. The check does not establish that the hybrid transaction keys are hardware resident. Device protection wraps a separate password-encrypted backup. Never enter a recovery phrase or wallet password in the qualification tool. Close the exercise and disable USB debugging after testing.

Use current SDK Platform Tools with transport ID support. The script binds commands to one authorized connection and verifies the selected serial, transport ID and boot ID again before reporting success. It omits these identifiers from the report. If the device disconnects, start a new check.

For isolated x86_64 emulator testing use `-Mode Emulator` with the dedicated emulator serial and optional `-Port` for a separate ADB server. This mode verifies installed packages only and always reports `HardwareCheck` as `not-run`.
