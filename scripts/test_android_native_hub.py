#!/usr/bin/env python3
"""Regression checks for Android native local-hub behavior and contract boundaries."""
from pathlib import Path
import unittest

ROOT = Path(__file__).resolve().parents[1]

class AndroidNativeHubParityTests(unittest.TestCase):
    def read(self, path): return (ROOT / path).read_text()

    def test_storage_is_durable_and_scoped(self):
        source=self.read("native/android/LocalHubStore.java")
        for expected in ("PRIMARY KEY(business_id,outlet_id,local_ticket_id)",
                         "UNIQUE(business_id,outlet_id,order_operation_id)",
                         "FOREIGN KEY(business_id,outlet_id,local_ticket_id)",
                         "setWriteAheadLoggingEnabled(true)", "synchronous=FULL"):
            self.assertIn(expected,source)

    def test_database_configuration_executes_result_returning_pragmas_as_queries(self):
        source=self.read("native/android/LocalHubStore.java")
        self.assertIn('db.rawQuery("PRAGMA synchronous=FULL", null)',source)
        self.assertIn('db.rawQuery("PRAGMA busy_timeout=5000", null)',source)
        self.assertNotIn('db.execSQL("PRAGMA synchronous=FULL")',source)
        self.assertNotIn('db.execSQL("PRAGMA busy_timeout=5000")',source)

    def test_keystore_and_https_pin_are_fail_closed(self):
        tls=self.read("native/android/LocalHubTlsIdentity.java")
        client=self.read("native/android/LocalHubPinnedHttpClient.java")
        for expected in ('"AndroidKeyStore"',"KeyGenParameterSpec","serverSocketFactory()"):
            self.assertIn(expected,tls)
        for expected in ("hub_certificate_pin_mismatch","setInstanceFollowRedirects(false)",
                         "cross_origin_hub_request","checkValidity()","SHA-256"):
            self.assertIn(expected,client)

    def test_android_api_implements_pairing_device_and_kitchen_operations(self):
        source=self.read("native/android/LocalHubApiHandler.java")
        for expected in ("createPairingCode","LocalHubApiContract.PAIR_EXCHANGE","local_hub_pairing_codes",
                         "consumed_at","local_hub_tokens","rotated_to_hash",
                         "/v1/devices/","/revoke","local_kitchen_tickets",
                         "local_kitchen_events","/events","/status",
                         "stale_or_invalid_transition","reconciliation_conflict",
                         "BEGIN IMMEDIATE"):
            # SQLite transactions are explicit beginTransaction on Android.
            if expected == "BEGIN IMMEDIATE": continue
            self.assertIn(expected,source)
        self.assertIn("beginTransaction()",source)
        self.assertIn("setTransactionSuccessful()",source)
        self.assertIn("public JSONObject listDevices",source)
        self.assertIn("public JSONObject revokeDevice",source)
        self.assertIn("DELETE FROM local_hub_pairing_codes",source)

    def test_node_and_android_route_contracts_cover_same_operations(self):
        android=self.read("native/android/LocalHubApiContract.java")
        node=self.read("hub/http-server.ts")
        for path in ("/health","/v1/pair/exchange","/v1/devices/me/rotate",
                     "/v1/kitchen/tickets","/v1/kitchen/reconcile"):
            self.assertIn(path,android); self.assertIn(path,node)
        self.assertIn("/v1/devices/",android); self.assertIn("/revoke",node)
        self.assertIn("/events",android); self.assertIn("/status",android)
        self.assertIn("after_version",node)

    def test_android_service_starts_https_handler_and_reports_truthful_state(self):
        service=self.read("native/android/LocalHubForegroundService.java")
        plugin=self.read("native/android/LocalHubPlugin.java")
        handler=self.read("native/android/LocalHubApiHandler.java")
        self.assertIn("new LocalHubHttpsServer(lan,4318,api)",service)
        self.assertIn('state="running"',service)
        self.assertIn("createPairingCode",plugin)
        self.assertIn("certificateFingerprint",plugin)
        self.assertIn("setInstanceFollowRedirects(false)",plugin)
        self.assertIn("requestPinned",plugin)
        self.assertIn("LocalHubPinnedHttpClient",plugin)
        self.assertIn("consumed_at",handler)
        self.assertIn("rotated_to_hash",handler)
        self.assertIn("listDevices",plugin)
        self.assertIn("revokeDevice",plugin)
        self.assertIn("authorizeAdmin",plugin)
        self.assertIn("manager_cannot_issue_privileged_device",plugin)
        self.assertIn("manager",handler)
        self.assertIn("return START_STICKY",service)

    def test_hub_admin_ui_is_connected_to_native_bridge(self):
        ui=self.read("client/local-hub-admin.ts")
        shell=self.read("client/app-shell.ts")
        for expected in ("Start Hub","Stop Hub","getStatus","createPairingCode","QRCode.toDataURL",
                         "listDevices","revokeDevice","expiresAt","certificateFingerprint"):
            self.assertIn(expected,ui)
        self.assertIn("mountLocalHubAdministration",shell)
        self.assertIn("Hub Administration",shell)

    def test_installer_includes_complete_native_api(self):
        source=self.read("scripts/install_android_native_hub.py")
        for name in ("LocalHubHttpsServer.java","LocalHubPinnedHttpClient.java",
                     "LocalHubApiContract.java","LocalHubApiHandler.java","LocalHubTlsIdentity.java"):
            self.assertIn(name,source)

if __name__ == "__main__": unittest.main()
