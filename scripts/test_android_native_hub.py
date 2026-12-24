#!/usr/bin/env python3
"""Static regression checks for the generated Android local-hub foundation."""

from pathlib import Path
import unittest

ROOT = Path(__file__).resolve().parents[1]


class AndroidNativeHubFoundationTests(unittest.TestCase):
    def test_store_preserves_ticket_scope_and_idempotency_constraints(self):
        source = (ROOT / "native/android/LocalHubStore.java").read_text()
        self.assertIn("PRIMARY KEY(business_id,outlet_id,local_ticket_id)", source)
        self.assertIn("UNIQUE(business_id,outlet_id,order_operation_id)", source)
        self.assertIn("FOREIGN KEY(business_id,outlet_id,local_ticket_id)", source)
        self.assertIn("setWriteAheadLoggingEnabled(true)", source)
        self.assertIn("synchronous=FULL", source)

    def test_keystore_identity_uses_android_keystore_and_does_not_export_private_key(self):
        source = (ROOT / "native/android/LocalHubTlsIdentity.java").read_text()
        self.assertIn('"AndroidKeyStore"', source)
        self.assertIn("KeyGenParameterSpec", source)
        self.assertIn("MessageDigest.getInstance(\"SHA-256\")", source)
        self.assertNotIn("getPrivateKey().getEncoded()", source)
        self.assertNotIn("privateKey.getEncoded()", source)

    def test_installer_only_copies_native_foundation(self):
        source = (ROOT / "scripts/install_android_native_hub.py").read_text()
        self.assertIn("LocalHubStore.java", source)
        self.assertIn("LocalHubTlsIdentity.java", source)
        self.assertNotIn("AndroidManifest.xml", source)


if __name__ == "__main__":
    unittest.main()
