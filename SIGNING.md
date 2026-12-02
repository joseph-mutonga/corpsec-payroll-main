# Android Release Signing Guide (`com.corpsec.guardportal`)

**Security Rule:** Never generate or commit `.keystore` / `.jks` files or keystore passwords into Git. Keep the release keystore in a secure local folder outside the repository and back it up in your encrypted company vault.

---

## 1. Generate the Release Keystore (Run Once by Owner)

Run the following command using JDK 17 (`keytool`):

```powershell
mkdir C:\corpsec-secrets -Force
& "C:\Users\Administrator\.jdks\ms-17.0.18\bin\keytool.exe" -genkeypair -v `
  -keystore "C:\corpsec-secrets\corpsec-guardportal-release.jks" `
  -alias "corpsec-guardportal" `
  -keyalg RSA `
  -keysize 2048 `
  -validity 10000
```

When prompted:
- Enter a strong **keystore password** and **key password** (save both in your password manager).
- Enter organizational details (`CN=CorpSec Investigations Ltd`, `O=CorpSec Security`, `L=Nairobi`, `C=KE`).

---

## 2. Environment-Variable Scheme

[android/app/build.gradle](android/app/build.gradle) reads release signing credentials strictly from these four environment variables (never hardcoded):

| Environment Variable | Description | Example Value |
|---|---|---|
| `CORPSEC_KEYSTORE_PATH` | Absolute path to your `.jks` keystore file | `C:\corpsec-secrets\corpsec-guardportal-release.jks` |
| `CORPSEC_KEYSTORE_PASSWORD` | Keystore password | *(from vault)* |
| `CORPSEC_KEY_ALIAS` | Key alias inside the keystore | `corpsec-guardportal` |
| `CORPSEC_KEY_PASSWORD` | Private key password for the alias | *(from vault)* |

---

## 3. Build a Signed Release APK / Play Store AAB

Set the four environment variables in your PowerShell session, optionally bump `versionCode`/`versionName`, and build:

```powershell
$env:JAVA_HOME = 'C:\Users\Administrator\.jdks\ms-17.0.18'
$env:ANDROID_HOME = "$env:LOCALAPPDATA\Android\Sdk"
$env:ANDROID_SDK_ROOT = "$env:LOCALAPPDATA\Android\Sdk"
$env:Path = "$env:JAVA_HOME\bin;$env:Path"

$env:CORPSEC_KEYSTORE_PATH = 'C:\corpsec-secrets\corpsec-guardportal-release.jks'
$env:CORPSEC_KEYSTORE_PASSWORD = '<YOUR_KEYSTORE_PASSWORD>'
$env:CORPSEC_KEY_ALIAS = 'corpsec-guardportal'
$env:CORPSEC_KEY_PASSWORD = '<YOUR_KEY_PASSWORD>'

# Optional: increment android_version_code & patch semver in application/frontend/version.json
npm run bump:version

# Signed release APK (for direct phone distribution):
npm run android:release

# Signed Android App Bundle (.aab for Google Play Console):
npm run android:bundle
```

Outputs:
- Signed APK: `android\app\build\outputs\apk\release\app-release.apk`
- Signed AAB: `android\app\build\outputs\bundle\release\app-release.aab`

Verify APK signature before distributing:

```powershell
& "$env:LOCALAPPDATA\Android\Sdk\build-tools\34.0.0\apksigner.bat" verify --print-certs android\app\build\outputs\apk\release\app-release.apk
```
