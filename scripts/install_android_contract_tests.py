#!/usr/bin/env python3
"""Install shared local-hub contract fixtures as Android JVM/Robolectric tests."""
from pathlib import Path
import re
import shutil
import sys

ROOT = Path(__file__).resolve().parents[1]
PACKAGE = Path("com") / "siremmybusiness" / "restaurantpos"
KOTLIN_ALIGNMENT_MARKER = "// restaurant-pos: align legacy Kotlin stdlib artifacts"
ROBOLECTRIC_MARKER = "org.robolectric:robolectric"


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
    source = ROOT / "native" / "android-test" / "LocalHubContractRobolectricTest.java"
    fixture = ROOT / "tests" / "fixtures" / "local-hub-contract.json"
    if not source.is_file() or not fixture.is_file():
        raise SystemExit("shared local-hub contract test source or fixture is missing")

    destination = app / "src" / "test" / "java" / PACKAGE
    destination.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(source, destination / source.name)
    resources = app / "src" / "test" / "resources"
    resources.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(fixture, resources / fixture.name)

    text = gradle.read_text(encoding="utf-8")
    if "unitTests.includeAndroidResources" not in text:
        match = re.search(r"android\\s*\\{", text)
        if not match:
            raise SystemExit("could not locate android block in app/build.gradle")
        text = text[:match.end()] + (
            "\n    testOptions {\n"
            "        unitTests.includeAndroidResources = true\n"
            "    }"
        ) + text[match.end():]

    dependencies = (
        '    testImplementation "junit:junit:4.13.2"\n'
        '    testImplementation "org.robolectric:robolectric:4.14.1"\n'
    )
    if ROBOLECTRIC_MARKER not in text:
        match = re.search(r"dependencies\\s*\\{", text)
        if not match:
            raise SystemExit("could not locate dependencies block in app/build.gradle")
        text = text[:match.end()] + "\n" + dependencies + text[match.end():]
    gradle.write_text(text, encoding="utf-8")
    align_kotlin_runtime(project)
    print("Installed shared Android contract tests for JVM execution with Robolectric.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
