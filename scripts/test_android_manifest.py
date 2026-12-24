#!/usr/bin/env python3
"""Regression tests for generated Android manifest hardening."""

from __future__ import annotations

import subprocess
import sys
import tempfile
import unittest
import xml.etree.ElementTree as ET
from pathlib import Path

SCRIPT = Path(__file__).with_name("harden_android_manifest.py")
ANDROID_NS = "http://schemas.android.com/apk/res/android"
ANDROID_NAME = f"{{{ANDROID_NS}}}name"
ANDROID_REQUIRED = f"{{{ANDROID_NS}}}required"


class AndroidManifestHardeningTests(unittest.TestCase):
    def run_hardener(self, manifest: Path) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            [sys.executable, str(SCRIPT), str(manifest)],
            check=False,
            capture_output=True,
            text=True,
        )

    def test_adds_camera_permission_and_keeps_camera_hardware_optional(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            manifest = Path(directory) / "AndroidManifest.xml"
            manifest.write_text(
                '<manifest xmlns:android="http://schemas.android.com/apk/res/android">'
                '<application /></manifest>',
                encoding="utf-8",
            )

            result = self.run_hardener(manifest)

            self.assertEqual(result.returncode, 0, result.stderr)
            root = ET.parse(manifest).getroot()
            permissions = [
                item for item in root.findall("uses-permission")
                if item.get(ANDROID_NAME) == "android.permission.CAMERA"
            ]
            features = [
                item for item in root.findall("uses-feature")
                if item.get(ANDROID_NAME) == "android.hardware.camera.any"
            ]
            self.assertEqual(len(permissions), 1)
            self.assertEqual(len(features), 1)
            self.assertEqual(features[0].get(ANDROID_REQUIRED), "false")
            application = root.find("application")
            self.assertIsNotNone(application)
            self.assertEqual(application.get(f"{{{ANDROID_NS}}}allowBackup"), "false")
            self.assertEqual(application.get(f"{{{ANDROID_NS}}}usesCleartextTraffic"), "false")
            service = application.find("service")
            self.assertIsNotNone(service)
            self.assertEqual(service.get(ANDROID_NAME), ".LocalHubForegroundService")
            self.assertEqual(service.get(f"{{{ANDROID_NS}}}exported"), "false")
            self.assertEqual(service.get(f"{{{ANDROID_NS}}}foregroundServiceType"), "connectedDevice")

    def test_is_idempotent(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            manifest = Path(directory) / "AndroidManifest.xml"
            manifest.write_text(
                '<manifest xmlns:android="http://schemas.android.com/apk/res/android">'
                '<application /></manifest>',
                encoding="utf-8",
            )
            first = self.run_hardener(manifest)
            second = self.run_hardener(manifest)
            self.assertEqual(first.returncode, 0, first.stderr)
            self.assertEqual(second.returncode, 0, second.stderr)
            root = ET.parse(manifest).getroot()
            self.assertEqual(
                sum(item.get(ANDROID_NAME) == "android.permission.CAMERA"
                    for item in root.findall("uses-permission")),
                1,
            )
            self.assertEqual(
                sum(item.get(ANDROID_NAME) == "android.hardware.camera.any"
                    for item in root.findall("uses-feature")),
                1,
            )

    def test_rejects_manifest_without_application(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            manifest = Path(directory) / "AndroidManifest.xml"
            manifest.write_text("<manifest />", encoding="utf-8")
            result = self.run_hardener(manifest)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("no application element", result.stderr)

    def test_rejects_required_camera_hardware_feature(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            manifest = Path(directory) / "AndroidManifest.xml"
            manifest.write_text(
                '<manifest xmlns:android="http://schemas.android.com/apk/res/android">'
                '<uses-feature android:name="android.hardware.camera.any" android:required="true" />'
                '<application /></manifest>',
                encoding="utf-8",
            )
            result = self.run_hardener(manifest)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("must remain optional", result.stderr)


if __name__ == "__main__":
    unittest.main()
