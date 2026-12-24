#!/usr/bin/env python3
"""Regression tests for generated Android instrumentation setup."""
from pathlib import Path
import runpy
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
INSTALLER = runpy.run_path(str(ROOT / "scripts" / "install_android_contract_tests.py"))


class AndroidContractInstallerTests(unittest.TestCase):
    def test_installs_runner_fixtures_and_aligned_kotlin_runtime_idempotently(self):
        with tempfile.TemporaryDirectory() as directory:
            project = Path(directory)
            app = project / "app"
            app.mkdir()
            (project / "build.gradle").write_text("allprojects { repositories { google() } }\n", encoding="utf-8")
            app_gradle = app / "build.gradle"
            app_gradle.write_text(
                "android { defaultConfig { applicationId 'test.app' } }\n"
                "dependencies { implementation 'example:dependency:1.0' }\n",
                encoding="utf-8",
            )
            with patch.object(sys, "argv", ["installer", str(project)]):
                INSTALLER["main"]()
                INSTALLER["main"]()

            generated = app_gradle.read_text(encoding="utf-8")
            root = (project / "build.gradle").read_text(encoding="utf-8")
            self.assertIn('testInstrumentationRunner "androidx.test.runner.AndroidJUnitRunner"', generated)
            self.assertIn("androidx.test:runner:1.6.2", generated)
            self.assertIn("androidx.test:core:1.6.1", generated)
            self.assertIn("androidx.test.ext:junit:1.2.1", generated)
            self.assertEqual(root.count(INSTALLER["KOTLIN_ALIGNMENT_MARKER"]), 1)
            self.assertIn("org.jetbrains.kotlin:kotlin-stdlib-jdk7:1.8.22", root)
            self.assertIn("org.jetbrains.kotlin:kotlin-stdlib-jdk8:1.8.22", root)
            self.assertTrue((app / "src/androidTest/assets/local-hub-contract.json").is_file())
            self.assertTrue((app / "src/androidTest/java/com/siremmybusiness/restaurantpos/LocalHubContractInstrumentationTest.java").is_file())


if __name__ == "__main__":
    unittest.main()
