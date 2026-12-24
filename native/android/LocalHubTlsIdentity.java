package com.siremmybusiness.restaurantpos;

import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import java.security.KeyPairGenerator;
import java.security.KeyStore;
import java.security.cert.Certificate;
import java.security.MessageDigest;
import java.util.Locale;

/**
 * Creates and reads a per-install Android Keystore signing identity.
 * The private key is non-exportable; this class does not start a TLS listener.
 */
public final class LocalHubTlsIdentity {
    private static final String STORE = "AndroidKeyStore";
    private static final String ALIAS = "restaurant-pos-local-hub-tls-v1";

    private LocalHubTlsIdentity() {}

    public static synchronized String ensureFingerprint() throws Exception {
        KeyStore keyStore = KeyStore.getInstance(STORE);
        keyStore.load(null);
        if (!keyStore.containsAlias(ALIAS)) {
            KeyPairGenerator generator = KeyPairGenerator.getInstance(
                KeyProperties.KEY_ALGORITHM_RSA, STORE
            );
            KeyGenParameterSpec spec = new KeyGenParameterSpec.Builder(
                ALIAS,
                KeyProperties.PURPOSE_SIGN | KeyProperties.PURPOSE_VERIFY
            )
                .setKeySize(2048)
                .setDigests(KeyProperties.DIGEST_SHA256)
                .setSignaturePaddings(KeyProperties.SIGNATURE_PADDING_RSA_PKCS1)
                .setCertificateSubject(new javax.security.auth.x500.X500Principal(
                    "CN=Restaurant POS Local Hub"
                ))
                .setCertificateSerialNumber(java.math.BigInteger.ONE)
                .setCertificateNotBefore(new java.util.Date())
                .setCertificateNotAfter(new java.util.Date(
                    System.currentTimeMillis() + 10L * 365L * 24L * 60L * 60L * 1000L
                ))
                .build();
            generator.initialize(spec);
            generator.generateKeyPair();
        }
        Certificate certificate = keyStore.getCertificate(ALIAS);
        if (certificate == null) throw new IllegalStateException("local_hub_certificate_unavailable");
        byte[] digest = MessageDigest.getInstance("SHA-256").digest(certificate.getEncoded());
        StringBuilder value = new StringBuilder();
        for (byte item : digest) {
            if (value.length() > 0) value.append(':');
            value.append(String.format(Locale.ROOT, "%02X", item & 0xff));
        }
        return value.toString();
    }
}
