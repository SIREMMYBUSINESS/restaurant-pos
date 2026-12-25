package com.siremmybusiness.restaurantpos;
import android.app.*;
import android.content.Intent;
import android.os.Build;
import android.os.IBinder;
import java.net.*;
import java.util.Enumeration;

/** Foreground lifecycle for the native HTTPS hub. */
public final class LocalHubForegroundService extends Service {
 public static final String ACTION_START="com.siremmybusiness.restaurantpos.LOCAL_HUB_START";
 public static final String ACTION_STOP="com.siremmybusiness.restaurantpos.LOCAL_HUB_STOP";
 private static final String CHANNEL_ID="local_hub";private static final int NOTIFICATION_ID=7314;
 private static volatile String state="stopped",lastError="";
 private static LocalHubHttpsServer listener;private static LocalHubApiHandler api;private static String hubUrl="";
 public static String getState(){return state;}public static String getLastError(){return lastError;}public static String getHubUrl(){return hubUrl;}
 public static synchronized org.json.JSONObject createPairingCode(String business,String outlet,String role,String label,int ttl)throws Exception{
  if(!"running".equals(state)||api==null)throw new IllegalStateException("local_hub_not_running");
  return api.createPairingCode(business,outlet,role,label,ttl);
 }
 public static synchronized org.json.JSONObject listDevices(String business,String outlet)throws Exception{
  if(!"running".equals(state)||api==null)throw new IllegalStateException("local_hub_not_running");
  return api.listDevices(business,outlet);
 }
 public static synchronized org.json.JSONObject revokeDevice(String business,String outlet,String actorRole,String deviceId)throws Exception{
  if(!"running".equals(state)||api==null)throw new IllegalStateException("local_hub_not_running");
  return api.revokeDevice(business,outlet,actorRole,deviceId);
 }
 @Override public void onCreate(){super.onCreate();createNotificationChannel();}
 @Override public int onStartCommand(Intent intent,int flags,int startId){
  String action=intent==null?ACTION_START:intent.getAction();
  if(ACTION_STOP.equals(action)){stopHub();stopForeground(STOP_FOREGROUND_REMOVE);stopSelf();return START_NOT_STICKY;}
  if("running".equals(state))return START_STICKY;
  state="starting";lastError="";startForeground(NOTIFICATION_ID,notification("Starting local hub","Opening secure LAN listener."));
  try{api=new LocalHubApiHandler(this);LocalHubTlsIdentity.ensureFingerprint();InetAddress lan=findLanAddress();listener=new LocalHubHttpsServer(lan,4318,api);listener.start();hubUrl="https://"+lan.getHostAddress()+":4318";state="running";updateNotification("Local hub running","Secure kitchen LAN service active on port 4318.");}
  catch(Exception error){lastError=error.getClass().getSimpleName();state="error";stopHub();updateNotification("Local hub unavailable","Could not start secure LAN service.");stopForeground(STOP_FOREGROUND_REMOVE);stopSelf();}
  return START_STICKY;
 }
 private static InetAddress findLanAddress()throws Exception{
  Enumeration<NetworkInterface> interfaces=NetworkInterface.getNetworkInterfaces();
  while(interfaces.hasMoreElements()){NetworkInterface network=interfaces.nextElement();if(!network.isUp()||network.isLoopback()||network.isVirtual())continue;Enumeration<InetAddress> addresses=network.getInetAddresses();while(addresses.hasMoreElements()){InetAddress a=addresses.nextElement();if(a instanceof Inet4Address&&a.isSiteLocalAddress()&&!a.isLoopbackAddress())return a;}}
  throw new IllegalStateException("no_private_lan_ipv4_address");
 }
 private static synchronized void stopHub(){if(listener!=null){listener.close();listener=null;}hubUrl="";if(api!=null){api.close();api=null;}if(!"error".equals(state))state="stopped";}
 @Override public void onDestroy(){stopHub();super.onDestroy();}
 @Override public IBinder onBind(Intent intent){return null;}
 private void createNotificationChannel(){if(Build.VERSION.SDK_INT>=Build.VERSION_CODES.O){NotificationChannel c=new NotificationChannel(CHANNEL_ID,"Local hub",NotificationManager.IMPORTANCE_LOW);c.setDescription("Shows local hub service status.");getSystemService(NotificationManager.class).createNotificationChannel(c);}}
 private Notification notification(String title,String body){Intent stop=new Intent(this,LocalHubForegroundService.class);stop.setAction(ACTION_STOP);PendingIntent pending=PendingIntent.getService(this,1,stop,PendingIntent.FLAG_UPDATE_CURRENT|PendingIntent.FLAG_IMMUTABLE);Notification.Builder b=Build.VERSION.SDK_INT>=Build.VERSION_CODES.O?new Notification.Builder(this,CHANNEL_ID):new Notification.Builder(this);return b.setSmallIcon(getApplicationInfo().icon).setContentTitle(title).setContentText(body).setOngoing(true).addAction(new Notification.Action.Builder(null,"Stop",pending).build()).build();}
 private void updateNotification(String title,String body){getSystemService(NotificationManager.class).notify(NOTIFICATION_ID,notification(title,body));}
}
