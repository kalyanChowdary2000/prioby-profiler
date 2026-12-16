import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;

import java.io.FileOutputStream;
import java.net.InetSocketAddress;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.sql.Connection;
import java.sql.DriverManager;
import java.sql.ResultSet;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.Callable;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicLong;

public class App {
    // Calibrated in the container (Apple Silicon, JIT-warm, min latency on a busy host): ~10 ms per call.
    static final int CPU_ITERATIONS = 4_000_000;
    static final String DB_URL = "jdbc:postgresql://tm-db:5432/shop?user=postgres&password=shop";
    static final String SHIPPING_URL = "http://tm-shipping:8080/quote?items=3";

    static final ObjectMapper JSON = new ObjectMapper();
    static final HttpClient HTTP = HttpClient.newHttpClient();
    static final ArrayDeque<List<String>> CATALOG_CACHE = new ArrayDeque<>();
    // One connection per worker thread (the server has a fixed pool, so this is bounded).
    static final ThreadLocal<Connection> DB = new ThreadLocal<>();

    // name -> {calls, totalNanos}
    static final Map<String, AtomicLong[]> STATS = new LinkedHashMap<>();
    static {
        for (String n : List.of("scoreOrders", "renderCatalogRows", "saveReceiptSync", "listProducts", "getShippingQuote"))
            STATS.put(n, new AtomicLong[]{new AtomicLong(), new AtomicLong()});
    }

    static double scoreOrders() {
        double s = 0;
        for (int i = 0; i < CPU_ITERATIONS; i++) s += Math.sqrt(i * 7.3) % 3;
        return s;
    }

    static int renderCatalogRows() {
        List<String> rows = new ArrayList<>(10_000);
        for (int i = 0; i < 10_000; i++)
            rows.add(i + ",Product " + i + ",variant-" + (i % 7) + "," + (100 + (i * 37) % 9900) + ",A sturdy everyday item.");
        synchronized (CATALOG_CACHE) {
            CATALOG_CACHE.addLast(rows);
            while (CATALOG_CACHE.size() > 60) CATALOG_CACHE.removeFirst();
        }
        return rows.size();
    }

    static void saveReceiptSync() throws Exception {
        try (FileOutputStream out = new FileOutputStream("/tmp/receipts.log", true)) {
            out.write(("receipt " + System.nanoTime() + "\n").getBytes(StandardCharsets.UTF_8));
            out.getFD().sync();
        }
    }

    static int listProducts() throws Exception {
        Connection c = DB.get();
        if (c == null || c.isClosed()) { c = DriverManager.getConnection(DB_URL); DB.set(c); }
        int n = 0;
        try (var st = c.createStatement();
             ResultSet rs = st.executeQuery("SELECT p.id, p.name, p.price_cents, p.stock, p.description FROM products p, (SELECT pg_sleep(0.03)) s ORDER BY p.id LIMIT 200")) {
            while (rs.next()) n++;
        }
        return n;
    }

    static JsonNode getShippingQuote() throws Exception {
        HttpResponse<String> r = HTTP.send(HttpRequest.newBuilder(URI.create(SHIPPING_URL)).GET().build(), HttpResponse.BodyHandlers.ofString());
        return JSON.readTree(r.body());
    }

    static <T> T timed(String name, Callable<T> fn) throws Exception {
        long t0 = System.nanoTime();
        try { return fn.call(); }
        finally {
            AtomicLong[] s = STATS.get(name);
            s[0].incrementAndGet();
            s[1].addAndGet(System.nanoTime() - t0);
        }
    }

    static void send(HttpExchange ex, int code, String body, String type) throws java.io.IOException {
        byte[] b = body.getBytes(StandardCharsets.UTF_8);
        ex.getResponseHeaders().set("content-type", type);
        ex.sendResponseHeaders(code, b.length);
        ex.getResponseBody().write(b);
        ex.close();
    }

    interface Handler { String handle() throws Exception; }

    static void route(HttpServer server, String method, String path, Handler h) {
        server.createContext(path, ex -> {
            try {
                if (!ex.getRequestURI().getPath().equals(path)) { send(ex, 404, "not found", "text/plain"); return; }
                if (!ex.getRequestMethod().equals(method)) { send(ex, 405, "method not allowed", "text/plain"); return; }
                ex.getRequestBody().readAllBytes();
                String body = h.handle();
                send(ex, 200, body, body.startsWith("{") ? "application/json" : "text/plain");
            } catch (Exception e) {
                e.printStackTrace();
                send(ex, 500, String.valueOf(e), "text/plain");
            }
        });
    }

    public static void main(String[] args) throws Exception {
        HttpServer server = HttpServer.create(new InetSocketAddress(8080), 128);
        server.setExecutor(Executors.newFixedThreadPool(16));
        route(server, "GET", "/cpu", () -> "{\"score\":" + timed("scoreOrders", App::scoreOrders) + "}");
        route(server, "POST", "/memory", () -> "{\"count\":" + timed("renderCatalogRows", App::renderCatalogRows) + "}");
        route(server, "POST", "/disk", () -> { timed("saveReceiptSync", () -> { saveReceiptSync(); return null; }); return "{\"saved\":true}"; });
        route(server, "GET", "/db", () -> "{\"rows\":" + timed("listProducts", App::listProducts) + "}");
        route(server, "GET", "/net", () -> JSON.writeValueAsString(timed("getShippingQuote", App::getShippingQuote)));
        route(server, "GET", "/health", () -> "ok");
        route(server, "GET", "/stats", () -> {
            Map<String, Map<String, Object>> out = new LinkedHashMap<>();
            STATS.forEach((k, v) -> out.put(k, Map.of("calls", v[0].get(), "totalMs", v[1].get() / 1e6)));
            return JSON.writeValueAsString(out);
        });
        route(server, "POST", "/stats/reset", () -> {
            STATS.values().forEach(v -> { v[0].set(0); v[1].set(0); });
            return "{\"reset\":true}";
        });
        server.start();
        System.out.println("tm-java listening on :8080");
    }
}
