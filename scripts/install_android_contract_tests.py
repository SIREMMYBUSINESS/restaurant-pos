#!/usr/bin/env python3
"""Install shared local-hub contract fixtures and Android instrumentation tests."""
from pathlib import Path
import re
import shutil
import sys

ROOT = Path(__file__).resolve().parents[1]
PACKAGE = Path("com") / "siremmybusiness" / "restaurantpos"

def main() -> int:
    if len(sys.argv) != 2:
        raise SystemExit("usage: install_android_contract_tests.py <generated-android-project>")
    project = Path(sys.argv[1]).resolve()
    app = project / "app"
    gradle = app / "build.gradle"
    if not gradle.is_file():
        raise SystemExit(f"generated Android app Gradle file not found: {gradle}")
    source = ROOT / "native" / "android-test" / "LocalHubContractInstrumentationTest.java"
    fixture = ROOT / "tests" / "fixtures" / "local-hub-contract.json"
    if not source.is_file() or not fixture.is_file():
        raise SystemExit("shared local-hub contract test source or fixture is missing")

    destination = app / "src" / "androidTest" / "java" / PACKAGE
    destination.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(source, destination / source.name)
    assets = app / "src" / "androidTest" / "assets"
    assets.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(fixture, assets / fixture.name)

    text = gradle.read_text(encoding="utf-8")
    runner = 'testInstrumentationRunner "android.test.InstrumentationTestRunner"'
    if "testInstrumentationRunner" in text:
        text = re.sub(r'testInstrumentationRunner\s+["\'][^"\']+["\']', runner, text, count=1)
    else:
        match = re.search(r"defaultConfig\s*\{", text)
        if not match:
            raise SystemExit("could not locate defaultConfig block in app/build.gradle")
        text = text[:match.end()] + "\n        " + runner + text[match.end():]
    gradle.write_text(text, encoding="utf-8")
    print("Installed shared Node/Android local-hub contract instrumentation tests.")
    return 0

if __name__ == "__main__":
    raise SystemExit(main())
