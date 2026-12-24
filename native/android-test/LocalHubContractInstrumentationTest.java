package com.siremmybusiness.restaurantpos;

import android.content.Context;
import android.test.InstrumentationTestCase;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.Map;
import org.json.JSONArray;
import org.json.JSONObject;

/** Runs the same HTTP status fixtures as the Node contract test against the Android handler. */
public final class LocalHubContractInstrumentationTest extends InstrumentationTestCase {
    private LocalHubApiHandler handler;
    private JSONObject expected;

    @Override protected void setUp() throws Exception {
        super.setUp();
        Context context=getInstrumentation().getTargetContext();
        context.deleteDatabase("restaurant-pos-local-hub.db");
        handler=new LocalHubApiHandler(context);
        try(InputStream in=getInstrumentation().getContext().getAssets().open("local-hub-contract.json")) {
            ByteArrayOutputStream out=new ByteArrayOutputStream();
            byte[] buffer=new byte[4096]; int n;
            while((n=in.read(buffer))!=-1) out.write(buffer,0,n);
            JSONObject fixture=new JSONObject(new String(out.toByteArray(),StandardCharsets.UTF_8));
            assertEquals("restaurant-pos-local-hub-v1",fixture.getString("contract"));
            expected=fixture.getJSONObject("expectedStatus");
        }
    }

    @Override protected void tearDown() throws Exception {
        if(handler!=null) handler.close();
        getInstrumentation().getTargetContext().deleteDatabase("restaurant-pos-local-hub.db");
        super.tearDown();
    }

    private LocalHubHttpsServer.Response call(String method,String path,String token,JSONObject body) throws Exception {
        Map<String,String> headers=new HashMap<>();
        if(token!=null) headers.put("authorization","Bearer "+token);
        byte[] bytes=body==null?new byte[0]:body.toString().getBytes(StandardCharsets.UTF_8);
        return handler.handle(new LocalHubHttpsServer.Request(method,path,headers,bytes));
    }
    private JSONObject json(LocalHubHttpsServer.Response response) throws Exception {
        return new JSONObject(new String(response.body,StandardCharsets.UTF_8));
    }
    private String pair(String role,String label) throws Exception {
        JSONObject code=handler.createPairingCode("biz-a","outlet-a",role,label,180);
        LocalHubHttpsServer.Response response=call("POST","/v1/pair/exchange",null,
            new JSONObject().put("pairingCode",code.getString("code")));
        assertEquals(expected.getInt("pairExchange"),response.status);
        return json(response).getString("token");
    }

    public void testSharedContractScenarios() throws Exception {
        assertEquals(expected.getInt("health"),call("GET","/health",null,null).status);
        JSONObject waiterCode=handler.createPairingCode("biz-a","outlet-a","waiter","Waiter POS",180);
        String code=waiterCode.getString("code");
        LocalHubHttpsServer.Response exchange=call("POST","/v1/pair/exchange",null,new JSONObject().put("pairingCode",code));
        assertEquals(expected.getInt("pairExchange"),exchange.status);
        JSONObject waiter=json(exchange); String waiterToken=waiter.getString("token");
        assertEquals("waiter",waiter.getJSONObject("device").getString("role"));
        assertEquals(expected.getInt("pairReplayRejected"),
            call("POST","/v1/pair/exchange",null,new JSONObject().put("pairingCode",code)).status);

        String kitchenToken=pair("kitchen","Kitchen Display");
        String ownerToken=pair("owner","Owner Console");
        String ticketId="aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
        String operationId="bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
        String eventId="cccccccc-cccc-4ccc-8ccc-cccccccccccc";
        JSONObject order=new JSONObject().put("orderType","dine_in").put("tableName","Table 4")
            .put("lines",new JSONArray().put(new JSONObject().put("itemId","jollof")
                .put("name","Jollof rice").put("quantity",2).put("station","hot-kitchen")));
        JSONObject publish=new JSONObject().put("localTicketId",ticketId).put("orderOperationId",operationId).put("order",order);
        assertEquals(expected.getInt("ticketPublish"),call("POST","/v1/kitchen/tickets",waiterToken,publish).status);
        assertEquals(expected.getInt("ticketPublishReplay"),call("POST","/v1/kitchen/tickets",waiterToken,publish).status);
        assertEquals(expected.getInt("ticketList"),call("GET","/v1/kitchen/tickets",kitchenToken,null).status);

        JSONObject transition=new JSONObject().put("eventId",eventId).put("expectedVersion",1)
            .put("status","preparing").put("createdAt",100);
        String statusPath="/v1/kitchen/tickets/"+ticketId+"/status";
        assertEquals(expected.getInt("kitchenTransition"),call("POST",statusPath,kitchenToken,transition).status);
        LocalHubHttpsServer.Response replay=call("POST",statusPath,kitchenToken,transition);\n        assertEquals(expected.getInt("kitchenEventReplay"),replay.status);\n        assertTrue(json(replay).getBoolean("replayed"));
        JSONObject stale=new JSONObject(transition.toString()).put("eventId","dddddddd-dddd-4ddd-8ddd-dddddddddddd");
        assertEquals(expected.getInt("staleTransitionRejected"),call("POST",statusPath,kitchenToken,stale).status);
        JSONObject history=json(call("GET","/v1/kitchen/tickets/"+ticketId+"/events?after_version=0",kitchenToken,null));
        assertEquals(expected.getInt("eventHistory"),200);
        assertEquals(1,history.getJSONArray("events").length());

        JSONObject reconcile=new JSONObject().put("localTicketId",ticketId).put("orderOperationId",operationId)
            .put("cloudOrderId","cloud-order-1").put("cloudTicketIds",new JSONArray().put("cloud-ticket-1"));
        JSONObject reconciled=json(call("POST","/v1/kitchen/reconcile",waiterToken,reconcile));
        assertEquals(expected.getInt("reconciliation"),200);
        assertEquals("cloud-order-1",reconciled.getJSONObject("ticket").getString("cloudOrderId"));

        LocalHubHttpsServer.Response rotate=call("POST","/v1/devices/me/rotate",kitchenToken,new JSONObject());
        assertEquals(expected.getInt("tokenRotation"),rotate.status);
        String newKitchenToken=json(rotate).getString("token");
        assertEquals(expected.getInt("oldTokenRejected"),call("GET","/v1/kitchen/tickets",kitchenToken,null).status);
        assertEquals(expected.getInt("ticketList"),call("GET","/v1/kitchen/tickets",newKitchenToken,null).status);

        String deviceId=waiter.getJSONObject("device").getString("deviceId");
        assertEquals(expected.getInt("deviceRevocation"),
            call("POST","/v1/devices/"+deviceId+"/revoke",ownerToken,new JSONObject()).status);
        assertEquals(expected.getInt("revokedTokenRejected"),call("GET","/v1/kitchen/tickets",waiterToken,null).status);
    }
}
