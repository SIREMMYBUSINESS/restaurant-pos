#!/usr/bin/env python3
"""Apply secure Android manifest settings and the camera permission needed by QR pairing."""

from __future__ import annotations

import sys
import xml.etree.ElementTree as ET
from pathlib import Path

ANDROID_NS = "http://schemas.android.com/apk/res/android"
ET.register_namespace("android", ANDROID_NS)
ANDROID_NAME = f"{{{ANDROID_NS}}}name"
ANDROID_REQUIRED = f"{{{ANDROID_NS}}}required"


def main() -> int:
    if len(sys.argv) != 2:
        raise SystemExit("usage: harden_android_manifest.py <AndroidManifest.xml>")

    manifest_path = Path(sys.argv[1])
    if not manifest_path.is_file():
        raise SystemExit(f"Android manifest not found: {manifest_path}")

    tree = ET.parse(manifest_path)
    root = tree.getroot()
    application = root.find("application")
    if application is None:
        raise SystemExit("Android manifest has no application element")

    # Capacitor's BridgeWebChromeClient requests this permission at runtime
    # when the trusted WebView origin calls getUserMedia(VIDEO_CAPTURE).
    camera_permissions = [
        node for node in root.findall("uses-permission")
        if node.get(ANDROID_NAME) == "android.permission.CAMERA"
    ]
    if not camera_permissions:
        permission = ET.Element("uses-permission")
        permission.set(ANDROID_NAME, "android.permission.CAMERA")
        root.insert(list(root).index(application), permission)
    elif len(camera_permissions) > 1:
        raise SystemExit("Android manifest contains duplicate CAMERA permissions")

    # QR scanning is optional; devices without cameras can still pair manually.
    camera_features = [
        node for node in root.findall("uses-feature")
        if node.get(ANDROID_NAME) == "android.hardware.camera.any"
    ]
    if not camera_features:
        feature = ET.Element("uses-feature")
        feature.set(ANDROID_NAME, "android.hardware.camera.any")
        feature.set(ANDROID_REQUIRED, "false")
        root.insert(list(root).index(application), feature)
    elif len(camera_features) > 1:
        raise SystemExit("Android manifest contains duplicate camera.any features")
    elif camera_features[0].get(ANDROID_REQUIRED, "true") != "false":
        raise SystemExit("Camera hardware must remain optional for manual pairing fallback")

    application.set(f"{{{ANDROID_NS}}}allowBackup", "false")
    application.set(f"{{{ANDROID_NS}}}usesCleartextTraffic", "false")
    tree.write(manifest_path, encoding="utf-8", xml_declaration=True)

    # Re-read the generated manifest to verify the final safety settings.
    verified_root = ET.parse(manifest_path).getroot()
    verified_app = verified_root.find("application")
    if verified_app is None:
        raise SystemExit("Android application element disappeared during hardening")
    if verified_app.get(f"{{{ANDROID_NS}}}allowBackup") != "false":
        raise SystemExit("Android backup must be disabled for non-portable Keystore credentials")
    if verified_app.get(f"{{{ANDROID_NS}}}usesCleartextTraffic") != "false":
        raise SystemExit("Cleartext network traffic must remain disabled")
    if sum(node.get(ANDROID_NAME) == "android.permission.CAMERA"
           for node in verified_root.findall("uses-permission")) != 1:
        raise SystemExit("Android CAMERA permission must be declared exactly once")
    if sum(node.get(ANDROID_NAME) == "android.hardware.camera.any" and
           node.get(ANDROID_REQUIRED) == "false"
           for node in verified_root.findall("uses-feature")) != 1:
        raise SystemExit("Optional camera hardware feature must be declared exactly once")

    print(f"Hardened Android manifest with optional QR camera permission: {manifest_path}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
