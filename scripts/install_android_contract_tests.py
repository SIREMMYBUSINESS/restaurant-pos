#!/usr/bin/env python3
"""Install shared local-hub contract fixtures and Android instrumentation tests."""
from pathlib import Path
import re
import shutil
import sys

ROOT = Path(__file__).resolve().parents[1]
PACKAGE = Path("com") / "siremmybusiness" / "restaurantpos"
KOTLIN_ALIGNMENT_MARKER = "// restaurant-pos: align legacy Kotlin stdlib artifacts"


def align_kotlin_runtime(project: Path) -> None:
    """Align legacy jdk7/jdk8 stdlib transitives across every generated Android module."""
    root_gradle = project / "build.gradle"
    if not root_gradle.is_file():
        raise SystemExit(f"generated Android root Gradle file not found: {root_gradle}")
    text = root_gradle.read_text(encoding="utf-8")
    if KOTLIN_ALIGNMENT_MARKER in text:
        return
    text += (
        "\n\n" + KOTLIN_ALIGNMENT_MARKER + "\n"
        "allprojects {\n"
        "    configurations.configureEach {\n"
        "        resolutionStrategy.force(\n"
        "            'org.jetbrains.kotlin:kotlin-stdlib:1.8.22',\n"
        "            'org.jetbrains.kotlin:kotlin-stdlib-jdk7:1.8.22',\n"
        "            'org.jetbrains.kotlin:kotlin-stdlib-jdk8:1.8.22'\n"
        "        )\n"
        "    }\n"
        "}\n"
    )
    root_gradle.write_text(text, encoding="utf-8")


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
    runner = 'testInstrumentationRunner "androidx.test.runner.AndroidJUnitRunner"'
    if "testInstrumentationRunner" in text:
        text = re.sub(r"testInstrumentationRunner\\s+['\\"][^'\\"]+['\\"]", runner, text, count=1)
    else:
        match = re.search(r"defaultConfig\s*\{", text)
        if not match:
            raise SystemExit("could not locate defaultConfig block in app/build.gradle")
        text = text[:match.end()] + "\n        " + runner + text[match.end():]

    dependencies = (
        '    androidTestImplementation "androidx.test:runner:1.6.2"\n'
        '    androidTestImplementation "androidx.test:core:1.6.1"\n'
        '    androidTestImplementation "androidx.test.ext:junit:1.2.1"\n'
    )
    if "androidx.test:runner" not in text:
        match = re.search(r"dependencies\s*\{", text)
        if not match:
            raise SystemExit("could not locate dependencies block in app/build.gradle")
        text = text[:match.end()] + "\n" + dependencies + text[match.end():]
    gradle.write_text(text, encoding="utf-8")
    align_kotlin_runtime(project)
    print("Installed shared Node/Android contract tests and aligned generated Kotlin runtime dependencies.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
