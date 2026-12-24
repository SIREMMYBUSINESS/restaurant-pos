package com.siremmybusiness.restaurantpos;
import javax.net.ssl.*;
import java.io.*;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.security.*;
import java.security.cert.X509Certificate;
import java.util.Locale;

/** HTTPS client accepting only the exact leaf certificate fingerprint shown by hub pairing. */
public final class LocalHubPinnedHttpClient {
 public static final class Result { public final int status; public final byte[] body; Result(int s,byte[] b){status=s;body=b;} public String bodyUtf8(){return new String(body,StandardCharsets.UTF_8);} }
 private static final int MAX_BYTES=262144;
 private final URI base; private final String pin; private final SSLContext ssl;
 public LocalHubPinnedHttpClient(String baseUrl,String fingerprint)throws Exception{
  base=URI.create(baseUrl);
  if(!"https".equalsIgnoreCase(base.getScheme())||base.getHost()==null||base.getUserInfo()!=null||base.getQuery()!=null||base.getFragment()!=null)throw new IllegalArgumentException("hub_url_must_be_https");
  pin=normalize(fingerprint);
  X509TrustManager trust=new X509TrustManager(){
   public void checkClientTrusted(X509Certificate[] c,String a)throws java.security.cert.CertificateException{throw new java.security.cert.CertificateException("unexpected_client_certificate");}
   public void checkServerTrusted(X509Certificate[] c,String a)throws java.security.cert.CertificateException{
    try{if(c==null||c.length==0||!pin.equals(fingerprint(c[0])))throw new java.security.cert.CertificateException("hub_certificate_pin_mismatch");c[0].checkValidity();}
    catch(java.security.cert.CertificateException e){throw e;}catch(Exception e){throw new java.security.cert.CertificateException(e);}
   }
   public X509Certificate[] getAcceptedIssuers(){return new X509Certificate[0];}
  };
  ssl=SSLContext.getInstance("TLS");ssl.init(null,new TrustManager[]{trust},new SecureRandom());
 }
 public Result request(String method,String path,String bearer,byte[] body)throws Exception{
  if(!"GET".equals(method)&&!"POST".equals(method))throw new IllegalArgumentException("unsupported_method");
  if(path==null||!path.startsWith("/")||path.startsWith("//")||path.contains("#"))throw new IllegalArgumentException("invalid_path");
  URI target=base.resolve(path);
  if(!"https".equals(target.getScheme())||!target.getHost().equalsIgnoreCase(base.getHost())||target.getPort()!=base.getPort())throw new IllegalArgumentException("cross_origin_hub_request");
  HttpsURLConnection c=(HttpsURLConnection)target.toURL().openConnection();c.setSSLSocketFactory(ssl.getSocketFactory());
  c.setHostnameVerifier((host,session)->{try{return session.getPeerCertificates().length>0&&pin.equals(fingerprint((X509Certificate)session.getPeerCertificates()[0]));}catch(Exception e){return false;}});
  c.setRequestMethod(method);c.setConnectTimeout(8000);c.setReadTimeout(10000);c.setInstanceFollowRedirects(false);c.setUseCaches(false);c.setRequestProperty("Accept","application/json");
  if(bearer!=null){if(!bearer.matches("[A-Za-z0-9._~-]{32,256}"))throw new IllegalArgumentException("invalid_bearer_token");c.setRequestProperty("Authorization","Bearer "+bearer);}
  if(body!=null){if(body.length>MAX_BYTES)throw new IllegalArgumentException("request_too_large");c.setDoOutput(true);c.setRequestProperty("Content-Type","application/json; charset=utf-8");c.setFixedLengthStreamingMode(body.length);try(OutputStream o=c.getOutputStream()){o.write(body);}}
  try{int status=c.getResponseCode();InputStream in=status>=400?c.getErrorStream():c.getInputStream();ByteArrayOutputStream out=new ByteArrayOutputStream();if(in!=null)try(InputStream stream=in){byte[] b=new byte[4096];int n;while((n=stream.read(b))!=-1){if(out.size()+n>MAX_BYTES)throw new IOException("hub_response_too_large");out.write(b,0,n);}}return new Result(status,out.toByteArray());}finally{c.disconnect();}
 }
 public static String fingerprint(X509Certificate cert)throws Exception{byte[] d=MessageDigest.getInstance("SHA-256").digest(cert.getEncoded());StringBuilder s=new StringBuilder();for(byte b:d){if(s.length()>0)s.append(':');s.append(String.format(Locale.ROOT,"%02X",b&255));}return s.toString();}
 private static String normalize(String s){if(s==null||!s.matches("(?i)([0-9a-f]{2}:){31}[0-9a-f]{2}"))throw new IllegalArgumentException("invalid_certificate_fingerprint");return s.toUpperCase(Locale.ROOT);}
}
