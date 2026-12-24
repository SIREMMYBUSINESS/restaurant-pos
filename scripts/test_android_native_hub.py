#!/usr/bin/env python3
"""Static regression checks for the Android local-hub native foundation."""
from pathlib import Path
import unittest

ROOT = Path(__file__).resolve().parents[1]

class AndroidNativeHubFoundationTests(unittest.TestCase):
    def test_store_preserves_scope_idempotency_and_durability(self):
        source = (ROOT / "native/android/LocalHubStore.java").read_text()
        for expected in ("PRIMARY KEY(business_id,outlet_id,local_ticket_id)",
                         "UNIQUE(business_id,outlet_id,order_operation_id)",
                         "FOREIGN KEY(business_id,outlet_id,local_ticket_id)",
                         "setWriteAheadLoggingEnabled(true)", "synchronous=FULL"):
            self.assertIn(expected, source)

    def test_keystore_identity_does_not_export_private_key(self):
        source = (ROOT / "native/android/LocalHubTlsIdentity.java").read_text()
        self.assertIn('"AndroidKeyStore"', source)
        self.assertIn("KeyGenParameterSpec", source)
        self.assertIn('MessageDigest.getInstance("SHA-256")', source)
        self.assertNotIn("getPrivateKey().getEncoded()", source)
        self.assertNotIn("privateKey.getEncoded()", source)

    def test_service_is_explicit_and_does_not_claim_lan_hosting(self):
        source = (ROOT / "native/android/LocalHubForegroundService.java").read_text()
        self.assertIn("START_NOT_STICKY", source)
        self.assertIn("LAN hosting is not enabled yet", source)
        self.assertNotIn("START_STICKY", source)

    def test_plugin_reauthenticates_and_checks_server_derived_role(self):
        source = (ROOT / "native/android/LocalHubPlugin.java").read_text()
        self.assertIn('"/auth/pin"', source)
        self.assertIn('"/auth/me"', source)
        self.assertIn('"owner".equals(role) || "manager".equals(role)', source)
        self.assertIn("outletId.equals(me.optString", source)
        self.assertNotIn("SharedPreferences", source)
        self.assertNotIn("Log.", source)

    def test_installer_includes_service_plugin_and_activity_registration(self):
        source = (ROOT / "scripts/install_android_native_hub.py").read_text()
        for name in ("LocalHubForegroundService.java", "LocalHubPlugin.java", "MainActivity.java"):
            self.assertIn(name, source)

if __name__ == "__main__":
    unittest.main()
