# Android device build and physical-test preparation

## Build artifact

The `Android debug build` GitHub Actions workflow creates a temporary
Capacitor 8 Android host on a GitHub-hosted Ubuntu runner. The generated
`android/` project is not committed to the repository. The workflow:

1. Installs Node.js 22, Java 21 and the Android SDK.
2. Runs the POS typechecks, automated tests and SQLite schema validator.
3. Builds the Vite application.
4. Generates and syncs the Capacitor Android host and native plugins.
5. Declares Android camera permission for QR scanning, keeps camera hardware optional for manual-code fallback, and disables Android Auto Backup and cleartext traffic in the generated manifest.
6. Builds an unsigned debug APK and publishes it as the
   `restaurant-pos-android-debug` Actions artifact for 14 days.

The APK is for controlled testing only. It is not a signed release, Play Store
package, production deployment, or evidence of physical-device acceptance.
Do not distribute it outside the test group.

## Downloading the APK

After the workflow completes successfully:

1. Open the run under **Actions → Android debug build**.
2. In **Artifacts**, download `restaurant-pos-android-debug`.
3. Extract the artifact and install `app-debug.apk` on an Android test device.
4. Android may require the user to authorize installation from the chosen file
   source. Do not bypass device security controls.

The workflow does not require a local Node.js installation, Git, Android
Studio, Codespaces, repository secrets, or signing credentials.

## QR pairing camera permission

The generated APK declares `android.permission.CAMERA`. Capacitor Android handles the runtime permission prompt when the trusted app WebView requests camera access for QR scanning. On first scan, Android should ask the user to allow camera access. If permission was previously denied, open **Android Settings → Apps → Restaurant POS → Permissions → Camera** and allow it, then reopen the pairing screen. Camera hardware remains optional so manual one-time pairing-code entry still works on devices without a camera.

## Physical test plan (when devices are selected)

Use two Android devices on the same non-isolated Wi-Fi/LAN:

- Waiter device: create an order while the internet is disconnected. Confirm
  the draft is labelled `PENDING SYNC`, cannot be charged, and reaches the
  local kitchen hub.
- Kitchen device: confirm the local ticket appears and can transition through
  preparing, ready and served while offline.
- Waiter device: confirm kitchen status events replicate across the LAN.
- Reconnect internet: confirm the accepted cloud order is linked to its
  authoritative KDS tickets and pending status events reconcile once.
- Restart both apps and the hub: confirm local tickets, event cursors and
  pending acknowledgements recover without duplicate effects.
- Verify that no local-only draft creates a cloud sale, payment, tax receipt,
  or inventory posting.

Each device must retain its own unique LAN address. The hub must be reachable
through the configured HTTPS hostname/certificate; do not hard-code device IPs
into the app. If mDNS discovery is unavailable, use the manual HTTPS hub URL
and pairing code.

A successful GitHub build validates compilation and packaging only. It does
not validate Wi-Fi client isolation, mDNS, TLS trust on the phones, native
Keystore behaviour, or two-device offline operation. Those require real
hardware and a controlled field test.

## Signing and release boundary

This workflow builds only an unsigned debug APK. Release signing, Play Store
publication, production API configuration and any hosted infrastructure
changes are intentionally out of scope.
