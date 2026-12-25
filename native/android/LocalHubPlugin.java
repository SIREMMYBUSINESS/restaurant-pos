package com.siremmybusiness.restaurantpos;

import android.content.Intent;
import android.os.Build;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import org.json.JSONObject;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URI;
import java.net.URL;
import java.nio.charset.StandardCharsets;

/**
 * Narrow Capacitor bridge. Hub start performs a fresh API PIN login and checks
 * the server-derived role and outlet before starting the native service.
 */
@CapacitorPlugin(name = "LocalHub")
public final class LocalHubPlugin extends Plugin {
    @PluginMethod
    public void start(PluginCall call) {
        String apiBaseUrl = call.getString("apiBaseUrl", "");
        String businessSlug = call.getString("businessSlug", "");
        String staffUserId = call.getString("staffUserId", "");
        String outletId = call.getString("outletId", "");
        String pin = call.getString("pin", "");
        String deviceLabel = call.getString("deviceLabel", "Local hub");
        if (!pin.matches("[0-9]{6,12}") || businessSlug.isEmpty() ||
            staffUserId.isEmpty() || outletId.isEmpty()) {
            call.reject("A fresh 6–12 digit owner/manager PIN and outlet scope are required.");
            return;
        }
        try {
            URI base = URI.create(apiBaseUrl);
            if (!"https".equalsIgnoreCase(base.getScheme()) || base.getHost() == null ||
                base.getUserInfo() != null || base.getQuery() != null || base.getFragment() != null) {
                call.reject("Hub authorization requires a valid HTTPS API address.");
                return;
            }
            JSONObject login = new JSONObject();
            login.put("business_slug", businessSlug);
            login.put("staff_user_id", staffUserId);
            login.put("outlet_id", outletId);
            login.put("pin", pin);
            login.put("device_label", deviceLabel);
            JSONObject loginResult = postJson(apiBaseUrl.replaceAll("/+$", "") + "/auth/pin", login, null);
            String token = loginResult.optString("token", "");
            String deviceId = loginResult.optString("device_id", "");
            if (token.isEmpty() || deviceId.isEmpty()) throw new SecurityException("staff_sign_in_failed");
            JSONObject me = getJson(apiBaseUrl.replaceAll("/+$", "") + "/auth/me", token);
            JSONObject staff = me.optJSONObject("staff");
            String role = staff == null ? "" : staff.optString("role", "");
            if (!("owner".equals(role) || "manager".equals(role)) ||
                !outletId.equals(me.optString("outlet_id", "")) ||
                !deviceId.equals(me.optString("device_id", ""))) {
                throw new SecurityException("owner_manager_scope_required");
            }
            // Do not persist the PIN or API bearer token.
            LocalHubTlsIdentity.ensureFingerprint();
            Intent service = new Intent(getContext(), LocalHubForegroundService.class);
            service.setAction(LocalHubForegroundService.ACTION_START);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) getContext().startForegroundService(service);
            else getContext().startService(service);
            JSObject result = new JSObject();
            result.put("state", "starting");
            result.put("message", "Secure local hub is starting.");
            call.resolve(result);
        } catch (Exception error) {
            call.reject(error instanceof SecurityException
                ? "Owner/manager authorization failed. Check the PIN and outlet scope."
                : "Local hub could not start. Check API connectivity and device support.");
        }
    }


    @PluginMethod
    public void createPairingCode(PluginCall call) {
        String apiBaseUrl=call.getString("apiBaseUrl","");
        String businessSlug=call.getString("businessSlug","");
        String staffUserId=call.getString("staffUserId","");
        String outletId=call.getString("outletId","");
        String pin=call.getString("pin","");
        String label=call.getString("deviceLabel","POS terminal");
        String role=call.getString("role","waiter");
        int ttl=call.getInt("ttlSeconds",180);
        if(!pin.matches("[0-9]{6,12}")||businessSlug.isEmpty()||staffUserId.isEmpty()||outletId.isEmpty()||
           !("owner".equals(role)||"manager".equals(role)||"cashier".equals(role)||"waiter".equals(role)||"kitchen".equals(role))){
            call.reject("A valid owner/manager PIN, outlet and device role are required.");return;
        }
        try{
            URI base=URI.create(apiBaseUrl);
            if(!"https".equalsIgnoreCase(base.getScheme())||base.getHost()==null||base.getUserInfo()!=null||base.getQuery()!=null||base.getFragment()!=null)
                throw new SecurityException("invalid_api_url");
            JSONObject login=new JSONObject().put("business_slug",businessSlug).put("staff_user_id",staffUserId)
                .put("outlet_id",outletId).put("pin",pin).put("device_label","Local hub administration");
            JSONObject signed=postJson(apiBaseUrl.replaceAll("/+$","")+"/auth/pin",login,null);
            String token=signed.optString("token",""),deviceId=signed.optString("device_id","");
            if(token.isEmpty()||deviceId.isEmpty())throw new SecurityException("staff_sign_in_failed");
            JSONObject me=getJson(apiBaseUrl.replaceAll("/+$","")+"/auth/me",token);
            JSONObject staff=me.optJSONObject("staff");String actorRole=staff==null?"":staff.optString("role","");
            String businessId=me.optString("business_id",staff==null?"":staff.optString("business_id",""));
            if(!("owner".equals(actorRole)||"manager".equals(actorRole))||!outletId.equals(me.optString("outlet_id",""))||
               !deviceId.equals(me.optString("device_id",""))||businessId.isEmpty())
                throw new SecurityException("owner_manager_scope_required");
            if("manager".equals(actorRole)&&("owner".equals(role)||"manager".equals(role)))throw new SecurityException("manager_cannot_issue_privileged_device");
            JSONObject code=LocalHubForegroundService.createPairingCode(businessId,outletId,role,label,ttl);
            String fingerprint=LocalHubTlsIdentity.ensureFingerprint();
            JSONObject bootstrap=new JSONObject().put("hubUrl",LocalHubForegroundService.getHubUrl())
                .put("pairingCode",code.getString("code")).put("certificateFingerprint",fingerprint)
                .put("expiresAt",code.getString("expiresAt"));
            JSObject result=new JSObject();result.put("pairing",code);
            result.put("certificateFingerprint",fingerprint);result.put("hubUrl",LocalHubForegroundService.getHubUrl());
            result.put("qrPayload",bootstrap.toString());call.resolve(result);
        }catch(Exception error){call.reject(error instanceof SecurityException?"Owner/manager authorization failed or hub is not running.":"Could not create a pairing code.");}
    }



    @PluginMethod
    public void listDevices(PluginCall call) {
        try {
            JSONObject admin=authorizeAdmin(call);
            JSONObject devices=LocalHubForegroundService.listDevices(admin.getString("businessId"),admin.getString("outletId"));
            call.resolve(new JSObject(devices.toString()));
        } catch(Exception error) {
            call.reject(error instanceof SecurityException?"Owner/manager authorization failed. Check the PIN and outlet scope.":"Could not list paired devices. Ensure the local hub is running.");
        }
    }

    @PluginMethod
    public void revokeDevice(PluginCall call) {
        try {
            JSONObject admin=authorizeAdmin(call);
            String deviceId=call.getString("deviceId","");
            JSONObject result=LocalHubForegroundService.revokeDevice(admin.getString("businessId"),admin.getString("outletId"),admin.getString("role"),deviceId);
            call.resolve(new JSObject(result.toString()));
        } catch(Exception error) {
            call.reject(error instanceof SecurityException?"Owner/manager authorization failed or this role cannot revoke that device.":"Could not revoke the device. Ensure the hub is running and the device belongs to this outlet.");
        }
    }

    /** Fresh cloud PIN verification for every privileged hub-administration operation. */
    private JSONObject authorizeAdmin(PluginCall call) throws Exception {
        String apiBaseUrl=call.getString("apiBaseUrl","");
        String businessSlug=call.getString("businessSlug","");
        String staffUserId=call.getString("staffUserId","");
        String outletId=call.getString("outletId","");
        String pin=call.getString("pin","");
        if(!pin.matches("[0-9]{6,12}")||businessSlug.isEmpty()||staffUserId.isEmpty()||outletId.isEmpty())
            throw new SecurityException("owner_manager_scope_required");
        URI base=URI.create(apiBaseUrl);
        if(!"https".equalsIgnoreCase(base.getScheme())||base.getHost()==null||base.getUserInfo()!=null||base.getQuery()!=null||base.getFragment()!=null)
            throw new SecurityException("invalid_api_url");
        JSONObject login=new JSONObject().put("business_slug",businessSlug).put("staff_user_id",staffUserId)
            .put("outlet_id",outletId).put("pin",pin).put("device_label","Local hub administration");
        JSONObject signed=postJson(apiBaseUrl.replaceAll("/+$","")+"/auth/pin",login,null);
        String token=signed.optString("token",""),deviceId=signed.optString("device_id","");
        if(token.isEmpty()||deviceId.isEmpty())throw new SecurityException("staff_sign_in_failed");
        JSONObject me=getJson(apiBaseUrl.replaceAll("/+$","")+"/auth/me",token);
        JSONObject staff=me.optJSONObject("staff");
        String actorRole=staff==null?"":staff.optString("role","");
        String businessId=me.optString("business_id",staff==null?"":staff.optString("business_id",""));
        if(!("owner".equals(actorRole)||"manager".equals(actorRole))||!outletId.equals(me.optString("outlet_id",""))||
           !deviceId.equals(me.optString("device_id",""))||businessId.isEmpty())
            throw new SecurityException("owner_manager_scope_required");
        return new JSONObject().put("businessId",businessId).put("outletId",outletId).put("role",actorRole);
    }

    @PluginMethod
    public void requestPinned(PluginCall call) {
        String hubUrl=call.getString("hubUrl","");
        String fingerprint=call.getString("certificateFingerprint","");
        String method=call.getString("method","GET");
        String path=call.getString("path","");
        String bearer=call.getString("bearerToken","");
        String body=call.getString("body","");
        try {
            LocalHubPinnedHttpClient client=new LocalHubPinnedHttpClient(hubUrl,fingerprint);
            byte[] payload=body.isEmpty()?null:body.getBytes(StandardCharsets.UTF_8);
            LocalHubPinnedHttpClient.Result response=client.request(method,path,bearer.isEmpty()?null:bearer,payload);
            JSObject result=new JSObject();
            result.put("status",response.status);
            result.put("body",response.bodyUtf8());
            call.resolve(result);
        } catch(Exception error) {
            call.reject("Pinned local-hub request failed. Verify the QR fingerprint and LAN connection.");
        }
    }

    @PluginMethod
    public void stop(PluginCall call) {
        Intent service = new Intent(getContext(), LocalHubForegroundService.class);
        service.setAction(LocalHubForegroundService.ACTION_STOP);
        getContext().startService(service);
        JSObject result = new JSObject();
        result.put("state", "stopping");
        call.resolve(result);
    }

    @PluginMethod
    public void getStatus(PluginCall call) {
        JSObject result = new JSObject();
        result.put("state", LocalHubForegroundService.getState());
        result.put("lastError", LocalHubForegroundService.getLastError());
        result.put("lanHosting", "running".equals(LocalHubForegroundService.getState()));
        result.put("hubUrl", LocalHubForegroundService.getHubUrl());
        try { result.put("certificateFingerprint", LocalHubTlsIdentity.ensureFingerprint()); } catch (Exception ignored) { }
        call.resolve(result);
    }

    private static JSONObject postJson(String address, JSONObject body, String bearer) throws Exception {
        HttpURLConnection connection = open(address);
        connection.setRequestMethod("POST");
        connection.setDoOutput(true);
        connection.setRequestProperty("Content-Type", "application/json");
        if (bearer != null) connection.setRequestProperty("Authorization", "Bearer " + bearer);
        byte[] bytes = body.toString().getBytes(StandardCharsets.UTF_8);
        connection.setFixedLengthStreamingMode(bytes.length);
        try (OutputStream output = connection.getOutputStream()) { output.write(bytes); }
        return readResponse(connection);
    }

    private static JSONObject getJson(String address, String bearer) throws Exception {
        HttpURLConnection connection = open(address);
        connection.setRequestMethod("GET");
        connection.setRequestProperty("Authorization", "Bearer " + bearer);
        return readResponse(connection);
    }

    private static HttpURLConnection open(String address) throws Exception {
        URL url = URI.create(address).toURL();
        HttpURLConnection connection = (HttpURLConnection) url.openConnection();
        connection.setConnectTimeout(8000);
        connection.setReadTimeout(8000);
        connection.setInstanceFollowRedirects(false);
        connection.setUseCaches(false);
        return connection;
    }

    private static JSONObject readResponse(HttpURLConnection connection) throws Exception {
        try {
            int status = connection.getResponseCode();
            java.io.InputStream stream = status >= 200 && status < 300
                ? connection.getInputStream() : connection.getErrorStream();
            if (stream == null) throw new SecurityException("authorization_rejected");
            byte[] bytes;
            try (java.io.ByteArrayOutputStream output = new java.io.ByteArrayOutputStream()) {
                byte[] buffer = new byte[2048];
                int count;
                while ((count = stream.read(buffer)) != -1) {
                    if (output.size() + count > 65536) throw new SecurityException("authorization_response_too_large");
                    output.write(buffer, 0, count);
                }
                bytes = output.toByteArray();
            }
            if (status < 200 || status >= 300) throw new SecurityException("authorization_rejected");
            return new JSONObject(new String(bytes, StandardCharsets.UTF_8));
        } finally {
            connection.disconnect();
        }
    }
}
