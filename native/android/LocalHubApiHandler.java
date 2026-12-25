package com.siremmybusiness.restaurantpos;

import android.content.Context;
import android.database.Cursor;
import android.database.sqlite.SQLiteDatabase;
import android.database.sqlite.SQLiteStatement;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.SecureRandom;
import android.util.Base64;
import java.util.UUID;

/**
 * Android implementation of hub/http-server.ts + HubPairingService +
 * LocalKitchenHubService. All authority is derived from the bearer token;
 * caller-supplied tenant/device fields are ignored.
 */
public final class LocalHubApiHandler implements LocalHubHttpsServer.RequestHandler {
 private final LocalHubStore store;
 private final SecureRandom random=new SecureRandom();
 private static final String[] ROLES={"owner","manager","cashier","waiter","kitchen"};
 public LocalHubApiHandler(Context context){store=new LocalHubStore(context);ensureSchema();}
 public void close(){store.close();}
 private void ensureSchema(){
  SQLiteDatabase db=store.getWritableDatabase();
  db.execSQL("CREATE TABLE IF NOT EXISTS local_hub_pairing_codes(code_hash TEXT PRIMARY KEY,business_id TEXT NOT NULL,outlet_id TEXT NOT NULL,role TEXT NOT NULL,device_label TEXT NOT NULL,created_at INTEGER NOT NULL,expires_at INTEGER NOT NULL,attempts INTEGER NOT NULL DEFAULT 0,consumed_at INTEGER)");
  db.execSQL("CREATE TABLE IF NOT EXISTS local_hub_devices(device_id TEXT PRIMARY KEY,business_id TEXT NOT NULL,outlet_id TEXT NOT NULL,role TEXT NOT NULL,device_label TEXT NOT NULL,created_at INTEGER NOT NULL,last_seen_at INTEGER,revoked_at INTEGER)");
  db.execSQL("CREATE TABLE IF NOT EXISTS local_hub_tokens(token_hash TEXT PRIMARY KEY,device_id TEXT NOT NULL,created_at INTEGER NOT NULL,expires_at INTEGER NOT NULL,revoked_at INTEGER,rotated_to_hash TEXT)");
  db.execSQL("CREATE INDEX IF NOT EXISTS local_hub_tokens_device ON local_hub_tokens(device_id,revoked_at)");
  db.execSQL("CREATE TABLE IF NOT EXISTS local_kitchen_tickets(business_id TEXT NOT NULL,outlet_id TEXT NOT NULL,local_ticket_id TEXT NOT NULL,order_operation_id TEXT NOT NULL,ticket_json TEXT NOT NULL,status TEXT NOT NULL,version INTEGER NOT NULL,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,cloud_order_id TEXT,PRIMARY KEY(business_id,outlet_id,local_ticket_id),UNIQUE(business_id,outlet_id,order_operation_id))");
  db.execSQL("CREATE TABLE IF NOT EXISTS local_kitchen_events(business_id TEXT NOT NULL,outlet_id TEXT NOT NULL,event_id TEXT NOT NULL,local_ticket_id TEXT NOT NULL,expected_version INTEGER NOT NULL,status TEXT NOT NULL,device_id TEXT NOT NULL,created_at INTEGER NOT NULL,PRIMARY KEY(business_id,outlet_id,event_id),FOREIGN KEY(business_id,outlet_id,local_ticket_id) REFERENCES local_kitchen_tickets(business_id,outlet_id,local_ticket_id))");
 }
 /** Called only by owner/manager hub administration after local PIN authorization. */
 public JSONObject createPairingCode(String businessId,String outletId,String role,String label,int ttlSeconds)throws Exception{
  if(!validRole(role)||businessId==null||businessId.trim().isEmpty()||businessId.length()>128||outletId==null||outletId.trim().isEmpty()||outletId.length()>128)throw new IllegalArgumentException("pairing_scope_invalid");
  String safe=safeLabel(label);int ttl=Math.max(30,Math.min(300,ttlSeconds));String code=secret();long now=System.currentTimeMillis(),expires=now+ttl*1000L;
  SQLiteDatabase db=store.getWritableDatabase();
  // Regeneration invalidates every previously issued, unused code for this outlet.
  db.execSQL("DELETE FROM local_hub_pairing_codes WHERE business_id=? AND outlet_id=? AND consumed_at IS NULL",new Object[]{businessId,outletId});
  db.execSQL("INSERT INTO local_hub_pairing_codes(code_hash,business_id,outlet_id,role,device_label,created_at,expires_at) VALUES(?,?,?,?,?,?,?)",new Object[]{hash(code),businessId,outletId,role,safe,now,expires});
  JSONObject out=new JSONObject();out.put("code",code);out.put("businessId",businessId);out.put("outletId",outletId);out.put("role",role);out.put("deviceLabel",safe);out.put("expiresAt",iso(expires));return out;
 }
 /** List devices only after the native bridge has freshly verified an owner/manager PIN. */
 public JSONObject listDevices(String businessId,String outletId)throws Exception{
  JSONArray devices=new JSONArray();
  try(Cursor c=store.getReadableDatabase().rawQuery(
   "SELECT device_id,role,device_label,created_at,last_seen_at,revoked_at FROM local_hub_devices WHERE business_id=? AND outlet_id=? ORDER BY created_at DESC",
   new String[]{businessId,outletId})){
   while(c.moveToNext()){
    JSONObject item=new JSONObject().put("deviceId",c.getString(0)).put("role",c.getString(1))
     .put("deviceLabel",c.getString(2)).put("createdAt",iso(c.getLong(3)));
    if(!c.isNull(4))item.put("lastSeenAt",iso(c.getLong(4)));else item.put("lastSeenAt",JSONObject.NULL);
    if(!c.isNull(5))item.put("revokedAt",iso(c.getLong(5)));else item.put("revokedAt",JSONObject.NULL);
    devices.put(item);
   }
  }
  return new JSONObject().put("devices",devices);
 }
 /** Revoke a device and every token atomically, scoped to the freshly authorized outlet. */
 public JSONObject revokeDevice(String businessId,String outletId,String actorRole,String deviceId)throws Exception{
  if(!oneOf(actorRole,"owner","manager"))throw new SecurityException("role_forbidden");
  if(deviceId==null||deviceId.length()>128)throw new IllegalArgumentException("device_id_invalid");
  SQLiteDatabase db=store.getWritableDatabase();db.beginTransaction();
  try{
   String targetRole;boolean alreadyRevoked;
   try(Cursor c=db.rawQuery("SELECT role,revoked_at FROM local_hub_devices WHERE device_id=? AND business_id=? AND outlet_id=?",
       new String[]{deviceId,businessId,outletId})){
    if(!c.moveToFirst())throw new IllegalStateException("device_not_found");
    targetRole=c.getString(0);alreadyRevoked=!c.isNull(1);
   }
   if("manager".equals(actorRole)&&("owner".equals(targetRole)||"manager".equals(targetRole)))
    throw new SecurityException("role_forbidden");
   if(!alreadyRevoked){
    long now=System.currentTimeMillis();
    db.execSQL("UPDATE local_hub_devices SET revoked_at=? WHERE device_id=? AND business_id=? AND outlet_id=?",new Object[]{now,deviceId,businessId,outletId});
    db.execSQL("UPDATE local_hub_tokens SET revoked_at=? WHERE device_id=? AND revoked_at IS NULL",new Object[]{now,deviceId});
   }
   db.setTransactionSuccessful();
   return new JSONObject().put("status","revoked").put("deviceId",deviceId);
  }finally{db.endTransaction();}
 }
 @Override public LocalHubHttpsServer.Response handle(LocalHubHttpsServer.Request request){
  try{return dispatch(request);}catch(Exception error){
   String message=error.getMessage()==null?"local_hub_unavailable":error.getMessage();
   int status;
   if("role_forbidden".equals(message)) status=403;
   else if("ticket_not_found".equals(message)||"device_not_found".equals(message)) status=404;
   else if("unauthorized".equals(message)||"invalid_pairing_code".equals(message)) status=401;
   else if(message.contains("conflict")||message.contains("stale_or_invalid_transition")) status=409;
   else if(error instanceof JSONException||error instanceof IllegalArgumentException) status=400;
   else status=500;
   return error(status,status==500?"local_hub_unavailable":message);
  }
 }
 private LocalHubHttpsServer.Response dispatch(LocalHubHttpsServer.Request request)throws Exception{
  String method=request.method,path=request.target;int q=path.indexOf('?');String query=q<0?"":path.substring(q+1);if(q>=0)path=path.substring(0,q);
  JSONObject body=new JSONObject(request.body.length==0?"{}":new String(request.body,StandardCharsets.UTF_8));
  if("GET".equals(method)&&LocalHubApiContract.HEALTH.equals(path))return json(200,new JSONObject().put("status","ok").put("service","restaurant-pos-local-kitchen-hub"));
  if("POST".equals(method)&&LocalHubApiContract.PAIR_EXCHANGE.equals(path))return exchange(body);
  String token=bearer(request.headers.get("authorization"));Identity actor=authenticate(token);
  if(actor==null)return error(401,"unauthorized");
  if("POST".equals(method)&&LocalHubApiContract.DEVICE_ROTATE.equals(path))return rotate(token,actor);
  if("POST".equals(method)&&path.matches("/v1/devices/[^/]+/revoke"))return revoke(path,actor);
  if("GET".equals(method)&&LocalHubApiContract.KITCHEN_TICKETS.equals(path))return listTickets(actor);
  if("POST".equals(method)&&LocalHubApiContract.KITCHEN_TICKETS.equals(path))return publish(actor,body);
  if("GET".equals(method)&&path.matches("/v1/kitchen/tickets/[^/]+/events"))return events(actor,path,query);
  if("POST".equals(method)&&path.matches("/v1/kitchen/tickets/[^/]+/status"))return transition(actor,path,body);
  if("POST".equals(method)&&LocalHubApiContract.KITCHEN_RECONCILE.equals(path))return reconcile(actor,body);
  return error(404,"not_found");
 }
 private LocalHubHttpsServer.Response exchange(JSONObject body)throws Exception{
  String code=body.optString("pairingCode","");if(!code.matches("[A-Za-z0-9_-]{40,50}"))return error(401,"invalid_pairing_code");
  long now=System.currentTimeMillis();SQLiteDatabase db=store.getWritableDatabase();db.beginTransaction();
  try(Cursor c=db.rawQuery("SELECT business_id,outlet_id,role,device_label,expires_at,attempts,consumed_at FROM local_hub_pairing_codes WHERE code_hash=?",new String[]{hash(code)})){
   if(!c.moveToFirst()||c.getLong(4)<=now||c.getInt(5)>=5||!c.isNull(6))return error(401,"invalid_pairing_code");
   String business=c.getString(0),outlet=c.getString(1),role=c.getString(2),label=body.has("deviceLabel")?safeLabel(body.optString("deviceLabel")):c.getString(3);
   String device=UUID.randomUUID().toString(),token=secret();long expires=now+90L*24*60*60*1000;
   db.execSQL("UPDATE local_hub_pairing_codes SET consumed_at=? WHERE code_hash=? AND consumed_at IS NULL",new Object[]{now,hash(code)});
   db.execSQL("INSERT INTO local_hub_devices(device_id,business_id,outlet_id,role,device_label,created_at,last_seen_at) VALUES(?,?,?,?,?,?,?)",new Object[]{device,business,outlet,role,label,now,now});
   db.execSQL("INSERT INTO local_hub_tokens(token_hash,device_id,created_at,expires_at) VALUES(?,?,?,?)",new Object[]{hash(token),device,now,expires});
   db.setTransactionSuccessful();
   JSONObject result=new JSONObject().put("token",token).put("tokenType","Bearer").put("expiresAt",iso(expires));
   result.put("device",new JSONObject().put("deviceId",device).put("businessId",business).put("outletId",outlet).put("role",role).put("deviceLabel",label));
   return json(201,result);
  }finally{db.endTransaction();}
 }
 private LocalHubHttpsServer.Response rotate(String token,Identity actor)throws Exception{
  SQLiteDatabase db=store.getWritableDatabase();db.beginTransaction();
  try{long now=System.currentTimeMillis(),expires=now+90L*24*60*60*1000;String replacement=secret();
   db.execSQL("INSERT INTO local_hub_tokens(token_hash,device_id,created_at,expires_at) VALUES(?,?,?,?)",new Object[]{hash(replacement),actor.device,now,expires});
   db.execSQL("UPDATE local_hub_tokens SET revoked_at=?,rotated_to_hash=? WHERE token_hash=? AND revoked_at IS NULL",new Object[]{now,hash(replacement),hash(token)});
   JSONObject device=deviceJson(db,actor.device);db.setTransactionSuccessful();
   return json(200,new JSONObject().put("token",replacement).put("tokenType","Bearer").put("expiresAt",iso(expires)).put("device",device));
  }finally{db.endTransaction();}
 }
 private LocalHubHttpsServer.Response revoke(String path,Identity actor)throws Exception{
  if(!"owner".equals(actor.role)&&!"manager".equals(actor.role))return error(403,"role_forbidden");
  String id=decode(path.substring("/v1/devices/".length(),path.length()-"/revoke".length()));SQLiteDatabase db=store.getWritableDatabase();
  db.beginTransaction();try(Cursor c=db.rawQuery("SELECT role FROM local_hub_devices WHERE device_id=? AND business_id=? AND outlet_id=? AND revoked_at IS NULL",new String[]{id,actor.business,actor.outlet})){
   if(!c.moveToFirst())return error(404,"device_not_found");String role=c.getString(0);
   if("manager".equals(actor.role)&&("owner".equals(role)||"manager".equals(role)))return error(403,"role_forbidden");
   long now=System.currentTimeMillis();db.execSQL("UPDATE local_hub_devices SET revoked_at=? WHERE device_id=?",new Object[]{now,id});db.execSQL("UPDATE local_hub_tokens SET revoked_at=? WHERE device_id=? AND revoked_at IS NULL",new Object[]{now,id});db.setTransactionSuccessful();
   return json(200,new JSONObject().put("status","revoked").put("deviceId",id));
  }finally{db.endTransaction();}
 }
 private LocalHubHttpsServer.Response publish(Identity a,JSONObject b)throws Exception{
  if(!oneOf(a.role,"owner","manager","cashier","waiter"))return error(403,"role_forbidden");
  String id=b.optString("localTicketId",""),op=b.optString("orderOperationId","");JSONObject order=b.optJSONObject("order");
  if(!uuid(id)||!uuid(op)||!validOrder(order))return error(400,"local kitchen ticket is invalid");
  SQLiteDatabase db=store.getWritableDatabase();Cursor old=db.rawQuery("SELECT ticket_json FROM local_kitchen_tickets WHERE business_id=? AND outlet_id=? AND local_ticket_id=?",new String[]{a.business,a.outlet,id});
  try{if(old.moveToFirst()){JSONObject existing=new JSONObject(old.getString(0));if(!op.equals(existing.optString("orderOperationId"))||!order.toString().equals(existing.optJSONObject("order").toString()))return error(409,"ticket_conflict");return json(200,new JSONObject().put("ticket",existing).put("replayed",true));}}finally{old.close();}
  long now=System.currentTimeMillis();JSONObject scope=new JSONObject().put("businessId",a.business).put("outletId",a.outlet);
  JSONObject ticket=new JSONObject().put("localTicketId",id).put("orderOperationId",op).put("scope",scope).put("sourceDeviceId",a.device).put("order",order).put("status","queued").put("version",1).put("createdAt",now).put("updatedAt",now);
  try{db.execSQL("INSERT INTO local_kitchen_tickets(business_id,outlet_id,local_ticket_id,order_operation_id,ticket_json,status,version,created_at,updated_at) VALUES(?,?,?,?,?,'queued',1,?,?)",new Object[]{a.business,a.outlet,id,op,ticket.toString(),now,now});return json(201,new JSONObject().put("ticket",ticket).put("replayed",false));}
  catch(Exception e){return error(409,"ticket_conflict");}
 }
 private LocalHubHttpsServer.Response listTickets(Identity a)throws Exception{
  if(!oneOf(a.role,"owner","manager","waiter","kitchen"))return error(403,"role_forbidden");
  JSONArray list=new JSONArray();SQLiteDatabase db=store.getReadableDatabase();
  try(Cursor c=db.rawQuery("SELECT ticket_json FROM local_kitchen_tickets WHERE business_id=? AND outlet_id=? ORDER BY created_at,local_ticket_id",new String[]{a.business,a.outlet})){while(c.moveToNext())list.put(new JSONObject(c.getString(0)));}
  return json(200,new JSONObject().put("tickets",list));
 }
 private LocalHubHttpsServer.Response transition(Identity a,String path,JSONObject b)throws Exception{
  String id=decode(path.substring("/v1/kitchen/tickets/".length(),path.length()-"/status".length()));String eventId=b.optString("eventId",""),status=b.optString("status","");
  int expected=b.optInt("expectedVersion",-1);long created=b.optLong("createdAt",0);
  if(!uuid(id)||!uuid(eventId)||expected<1||!oneOf(status,"preparing","ready","served"))return error(400,"kitchen status event is invalid");
  if(("served".equals(status)&&!oneOf(a.role,"owner","manager","waiter"))||(!"served".equals(status)&&!oneOf(a.role,"owner","manager","kitchen")))return error(403,"role_forbidden");
  SQLiteDatabase db=store.getWritableDatabase();db.beginTransaction();
  try{
   try(Cursor ev=db.rawQuery("SELECT local_ticket_id,expected_version,status FROM local_kitchen_events WHERE business_id=? AND outlet_id=? AND event_id=?",new String[]{a.business,a.outlet,eventId})){
    if(ev.moveToFirst()){if(!id.equals(ev.getString(0))||expected!=ev.getInt(1)||!status.equals(ev.getString(2)))return error(409,"event_conflict");JSONObject t=getTicket(db,a,id);db.setTransactionSuccessful();return json(200,new JSONObject().put("ticket",t).put("replayed",true));}
   }
   JSONObject t=getTicket(db,a,id);if(t==null)return error(404,"ticket_not_found");String current=t.optString("status");
   if(t.optInt("version")!=expected||!(("queued".equals(current)&&"preparing".equals(status))||("preparing".equals(current)&&"ready".equals(status))||("ready".equals(current)&&"served".equals(status))))return error(409,"stale_or_invalid_transition");
   long now=System.currentTimeMillis();t.put("status",status).put("version",expected+1).put("updatedAt",now);
   db.execSQL("INSERT INTO local_kitchen_events(business_id,outlet_id,event_id,local_ticket_id,expected_version,status,device_id,created_at) VALUES(?,?,?,?,?,?,?,?)",new Object[]{a.business,a.outlet,eventId,id,expected,status,a.device,created});
   db.execSQL("UPDATE local_kitchen_tickets SET ticket_json=?,status=?,version=?,updated_at=? WHERE business_id=? AND outlet_id=? AND local_ticket_id=? AND version=?",new Object[]{t.toString(),status,expected+1,now,a.business,a.outlet,id,expected});
   db.setTransactionSuccessful();return json(200,new JSONObject().put("ticket",t).put("replayed",false));
  }finally{db.endTransaction();}
 }
 private LocalHubHttpsServer.Response events(Identity a,String path,String query)throws Exception{
  if(!oneOf(a.role,"owner","manager","waiter","kitchen"))return error(403,"role_forbidden");
  String id=decode(path.substring("/v1/kitchen/tickets/".length(),path.length()-"/events".length()));long after=0;
  if(!query.isEmpty()){for(String part:query.split("&"))if(part.startsWith("after_version=")){String v=part.substring(14);if(!v.matches("0|[1-9][0-9]*"))return error(400,"kitchen event cursor is invalid");after=Long.parseLong(v);}}
  JSONObject t=getTicket(store.getReadableDatabase(),a,id);if(t==null)return error(404,"ticket_not_found");
  JSONArray out=new JSONArray();try(Cursor c=store.getReadableDatabase().rawQuery("SELECT event_id,local_ticket_id,expected_version,status,device_id,created_at FROM local_kitchen_events WHERE business_id=? AND outlet_id=? AND local_ticket_id=? AND expected_version>? ORDER BY expected_version,event_id",new String[]{a.business,a.outlet,id,String.valueOf(after)})){
   while(c.moveToNext())out.put(new JSONObject().put("eventId",c.getString(0)).put("localTicketId",c.getString(1)).put("expectedVersion",c.getInt(2)).put("status",c.getString(3)).put("deviceId",c.getString(4)).put("createdAt",c.getLong(5)));
  }return json(200,new JSONObject().put("events",out));
 }
 private LocalHubHttpsServer.Response reconcile(Identity a,JSONObject b)throws Exception{
  if(!oneOf(a.role,"owner","manager","waiter","cashier"))return error(400,"cloud reconciliation is invalid");
  String id=b.optString("localTicketId",""),op=b.optString("orderOperationId",""),cloud=b.optString("cloudOrderId","");JSONArray ids=b.optJSONArray("cloudTicketIds");if(!uuid(id)||!uuid(op)||cloud.isEmpty()||cloud.length()>128)return error(400,"cloud reconciliation is invalid");
  SQLiteDatabase db=store.getWritableDatabase();db.beginTransaction();try{
   JSONObject t=getTicket(db,a,id);if(t==null)return error(404,"ticket_not_found");if(!op.equals(t.optString("orderOperationId")))return error(409,"ticket_conflict");
   String previous=t.optString("cloudOrderId","");if(!previous.isEmpty()&&!previous.equals(cloud))return error(409,"reconciliation_conflict");
   JSONArray cloudIds=new JSONArray();if(ids!=null)for(int i=0;i<ids.length();i++){String x=ids.optString(i);if(x.isEmpty())return error(400,"cloud reconciliation is invalid");boolean found=false;for(int j=0;j<cloudIds.length();j++)if(x.equals(cloudIds.optString(j)))found=true;if(!found)cloudIds.put(x);}
   t.put("cloudOrderId",cloud).put("cloudTicketIds",cloudIds).put("updatedAt",System.currentTimeMillis());
   db.execSQL("UPDATE local_kitchen_tickets SET ticket_json=?,cloud_order_id=?,updated_at=? WHERE business_id=? AND outlet_id=? AND local_ticket_id=?",new Object[]{t.toString(),cloud,t.optLong("updatedAt"),a.business,a.outlet,id});
   db.setTransactionSuccessful();return json(200,new JSONObject().put("ticket",t));
  }finally{db.endTransaction();}
 }
 private Identity authenticate(String token){
  if(token==null||token.length()<40||token.length()>128)return null;SQLiteDatabase db=store.getWritableDatabase();long now=System.currentTimeMillis();
  try(Cursor c=db.rawQuery("SELECT d.business_id,d.outlet_id,d.device_id,d.role FROM local_hub_tokens t JOIN local_hub_devices d ON d.device_id=t.device_id WHERE t.token_hash=? AND t.revoked_at IS NULL AND d.revoked_at IS NULL AND t.expires_at>?",new String[]{hash(token),String.valueOf(now)})){
   if(!c.moveToFirst())return null;Identity a=new Identity(c.getString(0),c.getString(1),c.getString(2),c.getString(3));db.execSQL("UPDATE local_hub_devices SET last_seen_at=? WHERE device_id=?",new Object[]{now,a.device});return a;
  }
 }
 private JSONObject getTicket(SQLiteDatabase db,Identity a,String id)throws Exception{try(Cursor c=db.rawQuery("SELECT ticket_json FROM local_kitchen_tickets WHERE business_id=? AND outlet_id=? AND local_ticket_id=?",new String[]{a.business,a.outlet,id})){return c.moveToFirst()?new JSONObject(c.getString(0)):null;}}
 private JSONObject deviceJson(SQLiteDatabase db,String id)throws Exception{try(Cursor c=db.rawQuery("SELECT device_id,business_id,outlet_id,role,device_label FROM local_hub_devices WHERE device_id=?",new String[]{id})){if(!c.moveToFirst())throw new IllegalStateException("device_not_found");return new JSONObject().put("deviceId",c.getString(0)).put("businessId",c.getString(1)).put("outletId",c.getString(2)).put("role",c.getString(3)).put("deviceLabel",c.getString(4));}}
 private boolean validOrder(JSONObject o){if(o==null||!oneOf(o.optString("orderType"),"dine_in","takeaway","delivery"))return false;JSONArray lines=o.optJSONArray("lines");if(lines==null||lines.length()<1||lines.length()>100)return false;for(int i=0;i<lines.length();i++){JSONObject l=lines.optJSONObject(i);if(l==null||l.optString("itemId").isEmpty()||l.optString("name").isEmpty()||l.optInt("quantity")<1||l.optInt("quantity")>100000)return false;}return true;}
 private static String bearer(String h){if(h==null||!h.startsWith("Bearer "))return null;String v=h.substring(7);return v.matches("[A-Za-z0-9._~-]{32,256}")?v:null;}
 private String secret(){byte[] b=new byte[32];random.nextBytes(b);return Base64.encodeToString(b,Base64.URL_SAFE|Base64.NO_WRAP|Base64.NO_PADDING);}
 private static String hash(String s){try{byte[] d=MessageDigest.getInstance("SHA-256").digest(s.getBytes(StandardCharsets.UTF_8));StringBuilder b=new StringBuilder();for(byte x:d)b.append(String.format(java.util.Locale.ROOT,"%02x",x&255));return b.toString();}catch(Exception e){throw new IllegalStateException("sha256_unavailable",e);}}
 private static boolean uuid(String s){return s!=null&&s.matches("(?i)[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}");}
 private static boolean validRole(String s){return oneOf(s,ROLES);}
 private static boolean oneOf(String s,String...v){for(String x:v)if(x.equals(s))return true;return false;}
 private static String safeLabel(String s){if(s==null)throw new IllegalArgumentException("device label is required");String v=s.replaceAll("[\\x00-\\x1f\\x7f]","").trim();if(v.isEmpty())throw new IllegalArgumentException("device label is required");return v.substring(0,Math.min(80,v.length()));}
 private static String decode(String s){return s.replace("%2F","/").replace("%2f","/");}
 private static String iso(long ms){return new java.text.SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'",java.util.Locale.US){ {setTimeZone(java.util.TimeZone.getTimeZone("UTC"));} }.format(new java.util.Date(ms));}
 private static LocalHubHttpsServer.Response json(int status,JSONObject o){return LocalHubHttpsServer.Response.json(status,o.toString());}
 private static LocalHubHttpsServer.Response error(int status,String value){try{return json(status,new JSONObject().put("error",value));}catch(Exception e){return LocalHubHttpsServer.Response.json(status,"{}");}}
 private static final class Identity{final String business,outlet,device,role;Identity(String b,String o,String d,String r){business=b;outlet=o;device=d;role=r;}}
}
