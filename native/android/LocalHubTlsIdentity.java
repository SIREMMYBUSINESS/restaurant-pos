package com.siremmybusiness.restaurantpos;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import java.security.*;
import java.security.cert.Certificate;
import java.util.Locale;
import javax.net.ssl.*;
/** Per-install TLS identity. The private key remains non-exportable in Android Keystore. */
public final class LocalHubTlsIdentity {
 private static final String STORE="AndroidKeyStore",ALIAS="restaurant-pos-local-hub-tls-v1";
 private LocalHubTlsIdentity(){}
 private static synchronized KeyStore loadOrCreate()throws Exception{
  KeyStore ks=KeyStore.getInstance(STORE);ks.load(null);
  if(!ks.containsAlias(ALIAS)){
   KeyPairGenerator g=KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_RSA,STORE);
   KeyGenParameterSpec spec=new KeyGenParameterSpec.Builder(ALIAS,KeyProperties.PURPOSE_SIGN|KeyProperties.PURPOSE_VERIFY)
    .setKeySize(2048).setDigests(KeyProperties.DIGEST_SHA256).setSignaturePaddings(KeyProperties.SIGNATURE_PADDING_RSA_PKCS1)
    .setCertificateSubject(new javax.security.auth.x500.X500Principal("CN=Restaurant POS Local Hub"))
    .setCertificateSerialNumber(java.math.BigInteger.ONE).setCertificateNotBefore(new java.util.Date())
    .setCertificateNotAfter(new java.util.Date(System.currentTimeMillis()+315360000000L)).build();
   g.initialize(spec);g.generateKeyPair();
  }
  if(ks.getCertificate(ALIAS)==null||ks.getKey(ALIAS,null)==null)throw new IllegalStateException("local_hub_certificate_unavailable");
  return ks;
 }
 public static synchronized String ensureFingerprint()throws Exception{
  Certificate cert=loadOrCreate().getCertificate(ALIAS);byte[] d=MessageDigest.getInstance("SHA-256").digest(cert.getEncoded());StringBuilder s=new StringBuilder();
  for(byte b:d){if(s.length()>0)s.append(':');s.append(String.format(Locale.ROOT,"%02X",b&255));}return s.toString();
 }
 public static synchronized SSLServerSocketFactory serverSocketFactory()throws Exception{
  KeyManagerFactory kmf=KeyManagerFactory.getInstance(KeyManagerFactory.getDefaultAlgorithm());kmf.init(loadOrCreate(),null);
  SSLContext context=SSLContext.getInstance("TLS");context.init(kmf.getKeyManagers(),null,new SecureRandom());return context.getServerSocketFactory();
 }
}
