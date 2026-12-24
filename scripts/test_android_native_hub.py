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

    def test_keystore_identity_exposes_tls_server_factory_without_exporting_key(self):
        source = (ROOT / "native/android/LocalHubTlsIdentity.java").read_text()
        self.assertIn('"AndroidKeyStore"', source)
        self.assertIn("KeyGenParameterSpec", source)
        self.assertIn("serverSocketFactory()", source)
        self.assertIn('MessageDigest.getInstance("SHA-256")', source)
        self.assertNotIn("getPrivateKey().getEncoded()", source)
        self.assertNotIn("privateKey.getEncoded()", source)

    def test_https_listener_is_bounded_and_refuses_wildcard_or_loopback_bind(self):
        source = (ROOT / "native/android/LocalHubHttpsServer.java").read_text()
        for expected in ("isAnyLocalAddress()", "isLoopbackAddress()", "MAX_HEADERS=16384",
                         "MAX_BODY=262144", "TLSv1.3", "TLSv1.2", "transfer-encoding"):
            self.assertIn(expected, source)

    def test_pinned_client_rejects_wrong_certificate_and_redirects(self):
        source = (ROOT / "native/android/LocalHubPinnedHttpClient.java").read_text()
        for expected in ("hub_certificate_pin_mismatch", "setInstanceFollowRedirects(false)",
                         "cross_origin_hub_request", "checkValidity()", "SHA-256"):
            self.assertIn(expected, source)

    def test_route_contract_matches_node_http_adapter_paths(self):
        android = (ROOT / "native/android/LocalHubApiContract.java").read_text()
        node = (ROOT / "hub/http-server.ts").read_text()
        for path in ("/health", "/v1/pair/exchange", "/v1/devices/me/rotate",
                     "/v1/kitchen/tickets", "/v1/kitchen/reconcile"):
            self.assertIn(path, android)
            self.assertIn(path, node)
        self.assertIn("/events", android)
        self.assertIn("/status", android)

    def test_installer_includes_tls_listener_and_pinned_client(self):
        source = (ROOT / "scripts/install_android_native_hub.py").read_text()
        for name in ("LocalHubHttpsServer.java", "LocalHubPinnedHttpClient.java",
                     "LocalHubApiContract.java", "LocalHubTlsIdentity.java"):
            self.assertIn(name, source)

if __name__ == "__main__":
    unittest.main()
