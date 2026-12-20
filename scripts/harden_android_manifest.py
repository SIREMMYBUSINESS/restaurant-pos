#!/usr/bin/env python3
"""Apply fail-closed backup settings to the generated Capacitor Android host."""

from __future__ import annotations

import sys
import xml.etree.ElementTree as ET
from pathlib import Path

ANDROID_NS = "http://schemas.android.com/apk/res/android"
ET.register_namespace("android", ANDROID_NS)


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

    application.set(f"{{{ANDROID_NS}}}allowBackup", "false")
    application.set(f"{{{ANDROID_NS}}}usesCleartextTraffic", "false")
    tree.write(manifest_path, encoding="utf-8", xml_declaration=True)

    # Re-read the generated manifest to ensure the safety settings survived serialization.
    verified = ET.parse(manifest_path).getroot().find("application")
    if verified is None:
        raise SystemExit("Android application element disappeared during hardening")
    if verified.get(f"{{{ANDROID_NS}}}allowBackup") != "false":
        raise SystemExit("Android backup must be disabled for non-portable Keystore credentials")
    if verified.get(f"{{{ANDROID_NS}}}usesCleartextTraffic") != "false":
        raise SystemExit("Cleartext network traffic must remain disabled")

    print(f"Hardened Android manifest: {manifest_path}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
