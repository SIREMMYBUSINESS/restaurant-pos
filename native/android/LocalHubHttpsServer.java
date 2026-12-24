package com.siremmybusiness.restaurantpos;

import javax.net.ssl.SSLServerSocket;
import javax.net.ssl.SSLSocket;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Bounded HTTPS/1.1 LAN listener. Route/business logic is injected through
 * RequestHandler so Android and Node can share the same route contract fixtures.
 * The listener never binds wildcard addresses: callers must supply a LAN address.
 */
public final class LocalHubHttpsServer implements AutoCloseable {
    public interface RequestHandler { Response handle(Request request) throws Exception; }
    public static final class Request {
        public final String method, target;
        public final java.util.Map<String,String> headers;
        public final byte[] body;
        Request(String method, String target, java.util.Map<String,String> headers, byte[] body) {
            this.method=method; this.target=target; this.headers=headers; this.body=body;
        }
    }
    public static final class Response {
        public final int status; public final String contentType; public final byte[] body;
        public Response(int status, String contentType, byte[] body) {
            this.status=status; this.contentType=contentType == null ? "application/json; charset=utf-8" : contentType;
            this.body=body == null ? new byte[0] : body;
        }
        public static Response json(int status, String json) {
            return new Response(status, "application/json; charset=utf-8", json.getBytes(StandardCharsets.UTF_8));
        }
    }
    private static final int MAX_HEADERS=16384, MAX_BODY=262144;
    private final SSLServerSocket server;
    private final RequestHandler handler;
    private final ExecutorService workers=Executors.newFixedThreadPool(4);
    private final AtomicBoolean closed=new AtomicBoolean();
    private Thread acceptThread;

    public LocalHubHttpsServer(InetAddress lanAddress, int port, RequestHandler handler) throws Exception {
        if (lanAddress == null || lanAddress.isAnyLocalAddress() || lanAddress.isLoopbackAddress())
            throw new IllegalArgumentException("A concrete non-loopback LAN address is required");
        if (port < 1 || port > 65535 || handler == null) throw new IllegalArgumentException("Invalid listener configuration");
        server=(SSLServerSocket) LocalHubTlsIdentity.serverSocketFactory().createServerSocket(port, 32, lanAddress);
        server.setEnabledProtocols(new String[]{"TLSv1.3","TLSv1.2"});
        this.handler=handler;
    }
    public synchronized void start() {
        if (acceptThread != null) throw new IllegalStateException("listener_already_started");
        acceptThread=new Thread(() -> {
            while (!closed.get()) {
                try {
                    Socket socket=server.accept();
                    workers.execute(() -> serve((SSLSocket)socket));
                } catch (Exception error) { if (!closed.get()) close(); }
            }
        }, "local-hub-https-accept");
        acceptThread.setDaemon(true); acceptThread.start();
    }
    public int getPort() { return server.getLocalPort(); }

    private void serve(SSLSocket socket) {
        try (SSLSocket client=socket) {
            client.setSoTimeout(10000);
            client.startHandshake();
            InputStream in=client.getInputStream(); OutputStream out=client.getOutputStream();
            byte[] headerBytes=readHeaders(in);
            String raw=new String(headerBytes, StandardCharsets.US_ASCII);
            String[] lines=raw.split("\\r\\n");
            String[] first=lines[0].split(" ",3);
            if (first.length != 3 || !"HTTP/1.1".equals(first[2])) { write(out, Response.json(400,"{\"error\":\"invalid_request\"}")); return; }
            java.util.Map<String,String> headers=new java.util.HashMap<>();
            for(int i=1;i<lines.length;i++) {
                int colon=lines[i].indexOf(':'); if(colon<=0) continue;
                headers.put(lines[i].substring(0,colon).trim().toLowerCase(Locale.ROOT),lines[i].substring(colon+1).trim());
            }
            if (headers.containsKey("transfer-encoding")) { write(out,Response.json(400,"{\"error\":\"unsupported_transfer_encoding\"}")); return; }
            int length=0;
            if(headers.containsKey("content-length")) {
                try { length=Integer.parseInt(headers.get("content-length")); } catch(NumberFormatException e) { length=-1; }
            }
            if(length<0 || length>MAX_BODY) { write(out,Response.json(length>MAX_BODY?413:400,"{\"error\":\"request_too_large_or_invalid\"}")); return; }
            byte[] body=readExact(in,length);
            Response response;
            try { response=handler.handle(new Request(first[0],first[1],headers,body)); }
            catch(Exception error) { response=Response.json(500,"{\"error\":\"local_hub_unavailable\"}"); }
            write(out,response);
        } catch(Exception ignored) { /* malformed/disconnected LAN clients are isolated */ }
    }
    private static byte[] readHeaders(InputStream in) throws Exception {
        ByteArrayOutputStream out=new ByteArrayOutputStream(); int state=0, value;
        while((value=in.read())!=-1) {
            out.write(value);
            if(out.size()>MAX_HEADERS) throw new IllegalArgumentException("headers_too_large");
            state = (state==0 && value==13)?1 : (state==1 && value==10)?2 :
                    (state==2 && value==13)?3 : (state==3 && value==10)?4 : 0;
            if(state==4) return out.toByteArray();
        }
        throw new IllegalArgumentException("incomplete_headers");
    }
    private static byte[] readExact(InputStream in,int length) throws Exception {
        byte[] bytes=new byte[length]; int offset=0;
        while(offset<length) { int n=in.read(bytes,offset,length-offset); if(n<0) throw new IllegalArgumentException("incomplete_body"); offset+=n; }
        return bytes;
    }
    private static void write(OutputStream out,Response response) throws Exception {
        byte[] body=response.body;
        String headers="HTTP/1.1 "+response.status+" "+reason(response.status)+"\r\n"+
            "Content-Type: "+response.contentType+"\r\nContent-Length: "+body.length+
            "\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nConnection: close\r\n\r\n";
        out.write(headers.getBytes(StandardCharsets.US_ASCII)); out.write(body); out.flush();
    }
    private static String reason(int status) {
        switch(status) { case 200:return "OK"; case 201:return "Created"; case 204:return "No Content";
            case 400:return "Bad Request"; case 401:return "Unauthorized"; case 403:return "Forbidden";
            case 404:return "Not Found"; case 409:return "Conflict"; case 413:return "Payload Too Large";
            case 503:return "Service Unavailable"; default:return "Internal Server Error"; }
    }
    @Override public void close() {
        if(!closed.compareAndSet(false,true)) return;
        try { server.close(); } catch(Exception ignored) {}
        workers.shutdownNow();
    }
}
