#!/usr/bin/env python3
"""Apply secure Android manifest settings and native local-hub service declarations."""
from __future__ import annotations
import sys
import xml.etree.ElementTree as ET
from pathlib import Path

ANDROID_NS = "http://schemas.android.com/apk/res/android"
ET.register_namespace("android", ANDROID_NS)
ANDROID_NAME = f"{{{ANDROID_NS}}}name"
ANDROID_REQUIRED = f"{{{ANDROID_NS}}}required"
ANDROID_EXPORTED = f"{{{ANDROID_NS}}}exported"
ANDROID_FGS_TYPE = f"{{{ANDROID_NS}}}foregroundServiceType"

def ensure_permission(root: ET.Element, name: str) -> None:
    matches = [node for node in root.findall("uses-permission") if node.get(ANDROID_NAME) == name]
    if len(matches) > 1: raise SystemExit(f"Android manifest contains duplicate {name} permissions")
    if not matches:
        node = ET.Element("uses-permission"); node.set(ANDROID_NAME, name)
        application = root.find("application")
        root.insert(list(root).index(application), node)

def main() -> int:
    if len(sys.argv) != 2: raise SystemExit("usage: harden_android_manifest.py <AndroidManifest.xml>")
    path = Path(sys.argv[1])
    if not path.is_file(): raise SystemExit(f"Android manifest not found: {path}")
    tree = ET.parse(path); root = tree.getroot(); app = root.find("application")
    if app is None: raise SystemExit("Android manifest has no application element")
    permissions = ("android.permission.CAMERA", "android.permission.INTERNET",
        "android.permission.ACCESS_NETWORK_STATE", "android.permission.CHANGE_NETWORK_STATE",
        "android.permission.FOREGROUND_SERVICE",
        "android.permission.FOREGROUND_SERVICE_CONNECTED_DEVICE",
        "android.permission.POST_NOTIFICATIONS")
    for permission in permissions: ensure_permission(root, permission)

    features = [n for n in root.findall("uses-feature") if n.get(ANDROID_NAME) == "android.hardware.camera.any"]
    if not features:
        feature = ET.Element("uses-feature"); feature.set(ANDROID_NAME, "android.hardware.camera.any")
        feature.set(ANDROID_REQUIRED, "false"); root.insert(list(root).index(app), feature)
    elif len(features) > 1 or features[0].get(ANDROID_REQUIRED, "true") != "false":
        raise SystemExit("Camera hardware must remain optional for manual pairing fallback")

    name = ".LocalHubForegroundService"
    services = [n for n in app.findall("service") if n.get(ANDROID_NAME) == name]
    if len(services) > 1: raise SystemExit("Duplicate local hub service declarations")
    if not services:
        service = ET.Element("service"); service.set(ANDROID_NAME, name)
        service.set(ANDROID_EXPORTED, "false"); service.set(ANDROID_FGS_TYPE, "connectedDevice")
        app.append(service)
    elif services[0].get(ANDROID_EXPORTED) != "false" or services[0].get(ANDROID_FGS_TYPE) != "connectedDevice":
        raise SystemExit("Local hub service must be non-exported and use connectedDevice foreground type")

    app.set(f"{{{ANDROID_NS}}}allowBackup", "false")
    app.set(f"{{{ANDROID_NS}}}usesCleartextTraffic", "false")
    tree.write(path, encoding="utf-8", xml_declaration=True)
    verified = ET.parse(path).getroot(); verified_app = verified.find("application")
    if verified_app is None or verified_app.get(f"{{{ANDROID_NS}}}allowBackup") != "false":
        raise SystemExit("Android backup must be disabled")
    if verified_app.get(f"{{{ANDROID_NS}}}usesCleartextTraffic") != "false":
        raise SystemExit("Cleartext network traffic must remain disabled")
    for permission in permissions:
        if sum(n.get(ANDROID_NAME) == permission for n in verified.findall("uses-permission")) != 1:
            raise SystemExit(f"Permission must be declared exactly once: {permission}")
    final_services = [n for n in verified_app.findall("service") if n.get(ANDROID_NAME) == name]
    if len(final_services) != 1 or final_services[0].get(ANDROID_EXPORTED) != "false" or final_services[0].get(ANDROID_FGS_TYPE) != "connectedDevice":
        raise SystemExit("Non-exported connectedDevice local hub service must be declared exactly once")
    if sum(n.get(ANDROID_NAME) == "android.hardware.camera.any" and n.get(ANDROID_REQUIRED) == "false"
           for n in verified.findall("uses-feature")) != 1:
        raise SystemExit("Optional camera hardware feature must be declared exactly once")
    print(f"Hardened Android manifest and declared local hub foreground service: {path}")
    return 0

if __name__ == "__main__": raise SystemExit(main())
