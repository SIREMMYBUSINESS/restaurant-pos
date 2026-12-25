package com.siremmybusiness.restaurantpos;

import android.content.Context;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.Map;
import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.After;
import org.junit.Before;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.RuntimeEnvironment;
import org.robolectric.annotation.Config;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertTrue;

/** Runs shared Node/Android HTTP contract fixtures against the Android handler in a JVM. */
@RunWith(RobolectricTestRunner.class)
@Config(sdk = 35)
public final class LocalHubContractRobolectricTest {
    private Context context;
    private LocalHubApiHandler handler;
    private JSONObject expected;

    @Before public void setUp() throws Exception {
        context = RuntimeEnvironment.getApplication();
        context.deleteDatabase("restaurant-pos-local-hub.db");
        handler = new LocalHubApiHandler(context);
        try (InputStream in = getClass().getClassLoader().getResourceAsStream("local-hub-contract.json")) {
            if (in == null) throw new IllegalStateException("shared local-hub contract fixture is missing");
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buffer = new byte[4096];
            int count;
            while ((count = in.read(buffer)) != -1) out.write(buffer, 0, count);
            JSONObject fixture = new JSONObject(new String(out.toByteArray(), StandardCharsets.UTF_8));
            assertEquals("restaurant-pos-local-hub-v1", fixture.getString("contract"));
            expected = fixture.getJSONObject("expectedStatus");
        }
    }

    @After public void tearDown() {
        if (handler != null) handler.close();
        if (context != null) context.deleteDatabase("restaurant-pos-local-hub.db");
    }

    private LocalHubHttpsServer.Response call(String method, String path, String token, JSONObject body) throws Exception {
        Map<String,String> headers = new HashMap<>();
        if (token != null) headers.put("authorization", "Bearer " + token);
        byte[] bytes = body == null ? new byte[0] : body.toString().getBytes(StandardCharsets.UTF_8);
        return handler.handle(new LocalHubHttpsServer.Request(method, path, headers, bytes));
    }

    private JSONObject json(LocalHubHttpsServer.Response response) throws Exception {
        return new JSONObject(new String(response.body, StandardCharsets.UTF_8));
    }

    private String pair(String role, String label) throws Exception {
        JSONObject code = handler.createPairingCode("biz-a", "outlet-a", role, label, 180);
        LocalHubHttpsServer.Response response = call("POST", "/v1/pair/exchange", null,
            new JSONObject().put("pairingCode", code.getString("code")));
        assertEquals(expected.getInt("pairExchange"), response.status);
        return json(response).getString("token");
    }

    @Test public void sharedContractScenarios() throws Exception {
        assertEquals(expected.getInt("health"), call("GET", "/health", null, null).status);
        JSONObject waiterCode = handler.createPairingCode("biz-a", "outlet-a", "waiter", "Waiter POS", 180);
        String code = waiterCode.getString("code");
        LocalHubHttpsServer.Response exchange = call("POST", "/v1/pair/exchange", null,
            new JSONObject().put("pairingCode", code));
        assertEquals(expected.getInt("pairExchange"), exchange.status);
        JSONObject waiter = json(exchange);
        String waiterToken = waiter.getString("token");
        assertEquals("waiter", waiter.getJSONObject("device").getString("role"));
        assertEquals(expected.getInt("pairReplayRejected"),
            call("POST", "/v1/pair/exchange", null, new JSONObject().put("pairingCode", code)).status);

        String kitchenToken = pair("kitchen", "Kitchen Display");
        String ownerToken = pair("owner", "Owner Console");
        String ticketId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
        String operationId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
        String eventId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
        JSONObject order = new JSONObject().put("orderType", "dine_in").put("tableName", "Table 4")
            .put("lines", new JSONArray().put(new JSONObject().put("itemId", "jollof")
                .put("name", "Jollof rice").put("quantity", 2).put("station", "hot-kitchen")));
        JSONObject publish = new JSONObject().put("localTicketId", ticketId)
            .put("orderOperationId", operationId).put("order", order);
        assertEquals(expected.getInt("ticketPublish"),
            call("POST", "/v1/kitchen/tickets", waiterToken, publish).status);
        assertEquals(expected.getInt("ticketPublishReplay"),
            call("POST", "/v1/kitchen/tickets", waiterToken, publish).status);
        assertEquals(expected.getInt("ticketList"),
            call("GET", "/v1/kitchen/tickets", kitchenToken, null).status);

        JSONObject transition = new JSONObject().put("eventId", eventId).put("expectedVersion", 1)
            .put("status", "preparing").put("createdAt", 100);
        String statusPath = "/v1/kitchen/tickets/" + ticketId + "/status";
        assertEquals(expected.getInt("kitchenTransition"),
            call("POST", statusPath, kitchenToken, transition).status);
        LocalHubHttpsServer.Response replay = call("POST", statusPath, kitchenToken, transition);
        assertEquals(expected.getInt("kitchenEventReplay"), replay.status);
        assertTrue(json(replay).getBoolean("replayed"));
        JSONObject stale = new JSONObject(transition.toString())
            .put("eventId", "dddddddd-dddd-4ddd-8ddd-dddddddddddd");
        assertEquals(expected.getInt("staleTransitionRejected"),
            call("POST", statusPath, kitchenToken, stale).status);
        LocalHubHttpsServer.Response historyResponse = call("GET",
            "/v1/kitchen/tickets/" + ticketId + "/events?after_version=0", kitchenToken, null);
        assertEquals(expected.getInt("eventHistory"), historyResponse.status);
        JSONObject history = json(historyResponse);
        assertEquals(1, history.getJSONArray("events").length());

        JSONObject reconcile = new JSONObject().put("localTicketId", ticketId)
            .put("orderOperationId", operationId).put("cloudOrderId", "cloud-order-1")
            .put("cloudTicketIds", new JSONArray().put("cloud-ticket-1"));
        LocalHubHttpsServer.Response reconciliation = call("POST", "/v1/kitchen/reconcile", waiterToken, reconcile);
        assertEquals(expected.getInt("reconciliation"), reconciliation.status);
        assertEquals("cloud-order-1", json(reconciliation).getJSONObject("ticket").getString("cloudOrderId"));

        LocalHubHttpsServer.Response rotate = call("POST", "/v1/devices/me/rotate", kitchenToken, new JSONObject());
        assertEquals(expected.getInt("tokenRotation"), rotate.status);
        String newKitchenToken = json(rotate).getString("token");
        assertEquals(expected.getInt("oldTokenRejected"),
            call("GET", "/v1/kitchen/tickets", kitchenToken, null).status);
        assertEquals(expected.getInt("ticketList"),
            call("GET", "/v1/kitchen/tickets", newKitchenToken, null).status);

        String deviceId = waiter.getJSONObject("device").getString("deviceId");
        assertEquals(expected.getInt("deviceRevocation"),
            call("POST", "/v1/devices/" + deviceId + "/revoke", ownerToken, new JSONObject()).status);
        assertEquals(expected.getInt("revokedTokenRejected"),
            call("GET", "/v1/kitchen/tickets", waiterToken, null).status);
    }

    @Test public void administrationListsRevokesAndRegeneratesCodes() throws Exception {
        JSONObject staleCode = handler.createPairingCode("biz-a", "outlet-a", "waiter", "Old Waiter", 180);
        JSONObject freshCode = handler.createPairingCode("biz-a", "outlet-a", "kitchen", "Kitchen Display", 180);
        assertEquals(401, call("POST", "/v1/pair/exchange", null,
            new JSONObject().put("pairingCode", staleCode.getString("code"))).status);
        LocalHubHttpsServer.Response paired = call("POST", "/v1/pair/exchange", null,
            new JSONObject().put("pairingCode", freshCode.getString("code")));
        assertEquals(201, paired.status);
        JSONObject device = json(paired).getJSONObject("device");
        String deviceId = device.getString("deviceId");

        JSONObject listed = handler.listDevices("biz-a", "outlet-a");
        assertEquals(1, listed.getJSONArray("devices").length());
        assertEquals(deviceId, listed.getJSONArray("devices").getJSONObject(0).getString("deviceId"));
        assertEquals("Kitchen Display", listed.getJSONArray("devices").getJSONObject(0).getString("deviceLabel"));

        JSONObject revoked = handler.revokeDevice("biz-a", "outlet-a", "owner", deviceId);
        assertEquals("revoked", revoked.getString("status"));
        assertEquals(401, call("GET", "/v1/kitchen/tickets", json(paired).getString("token"), null).status);
        assertEquals(1, handler.listDevices("biz-a", "outlet-a").getJSONArray("devices").length());
        assertTrue(handler.listDevices("biz-a", "outlet-a").getJSONArray("devices")
            .getJSONObject(0).has("revokedAt"));
    }

    @Test public void managerCannotRevokeOwnerOrManagerDevices() throws Exception {
        JSONObject ownerCode = handler.createPairingCode("biz-a", "outlet-a", "owner", "Owner", 180);
        JSONObject ownerPair = json(call("POST", "/v1/pair/exchange", null,
            new JSONObject().put("pairingCode", ownerCode.getString("code"))));
        JSONObject managerCode = handler.createPairingCode("biz-a", "outlet-a", "manager", "Manager", 180);
        JSONObject managerPair = json(call("POST", "/v1/pair/exchange", null,
            new JSONObject().put("pairingCode", managerCode.getString("code"))));
        try {
            handler.revokeDevice("biz-a", "outlet-a", "manager",
                ownerPair.getJSONObject("device").getString("deviceId"));
            throw new AssertionError("manager must not revoke owner");
        } catch (SecurityException expected) {
            assertEquals("role_forbidden", expected.getMessage());
        }
        try {
            handler.revokeDevice("biz-a", "outlet-a", "manager",
                managerPair.getJSONObject("device").getString("deviceId"));
            throw new AssertionError("manager must not revoke another manager");
        } catch (SecurityException expected) {
            assertEquals("role_forbidden", expected.getMessage());
        }
    }

}
