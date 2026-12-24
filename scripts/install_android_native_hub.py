#!/usr/bin/env python3
"""Install native local-hub sources into Capacitor's generated Android host."""
from pathlib import Path
import shutil
import sys

ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT / "native" / "android"
PACKAGE = Path("com") / "siremmybusiness" / "restaurantpos"
FILES = (
    "LocalHubStore.java", "LocalHubTlsIdentity.java", "LocalHubHttpsServer.java",
    "LocalHubPinnedHttpClient.java", "LocalHubApiContract.java", "LocalHubApiHandler.java",
    "LocalHubForegroundService.java", "LocalHubPlugin.java", "MainActivity.java",
)

def main() -> int:
    if len(sys.argv) != 2:
        raise SystemExit("usage: install_android_native_hub.py <generated-android-project>")
    project = Path(sys.argv[1]).resolve()
    app = project / "app"
    if not (app / "src" / "main").is_dir():
        raise SystemExit(f"generated Capacitor Android app not found: {app}")
    destination = app / "src" / "main" / "java" / PACKAGE
    destination.mkdir(parents=True, exist_ok=True)
    for name in FILES:
        source = SOURCE / name
        if not source.is_file():
            raise SystemExit(f"native source missing: {source}")
        shutil.copyfile(source, destination / name)
    print("Installed Android local-hub storage, TLS listener/client and Capacitor bridge.")
    return 0

if __name__ == "__main__":
    raise SystemExit(main())
