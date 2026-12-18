package prioby;

import java.io.ByteArrayOutputStream;
import java.io.OutputStream;
import java.lang.instrument.Instrumentation;
import java.net.HttpURLConnection;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Base64;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.TreeMap;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import java.util.zip.GZIPOutputStream;
import jdk.jfr.consumer.RecordedEvent;
import jdk.jfr.consumer.RecordedFrame;
import jdk.jfr.consumer.RecordingStream;

/**
 * Prioby SDK for Java (docs/sdk/spec.md). Load with {@code -javaagent:prioby.jar}; does nothing unless
 * PRIOBY_SDK_ENABLED=1. No bytecode changes: everything comes from JFR, in-process (RecordingStream, JDK 14+).
 * Never stops the app: any failure (no jdk.jfr module, unreachable server) is caught and logged.
 * - prioby_async kind=http: java.net.http.HttpClient.send parks the calling thread until the reply; jdk.ThreadPark
 *   events whose stack holds HttpClientImpl.send give the waiting method and the wait.
 * - prioby_async kind=db: JDBC. jdk.SocketRead events (reads over 1 ms) whose stack holds an execute* method of a
 *   java.sql.Statement: the driver reads the reply in the calling thread; JFR stamps the read, the SDK times no socket.
 * - prioby_memory: jdk.ObjectAllocationSample (throttled allocation samples with stacks, JDK 16+), alloc_space.
 * shortcut: HttpClient.send and JDBC only (sendAsync with no later wait and other clients are not covered); JDBC calls
 * are reads that waited 1 ms or more, so a query answered faster is not seen; no operation label (JFR does not see the
 * SQL); no call counts (spec §6).
 */
public final class Agent {
    static final String VERSION = "0.1.0"; // also in build.sh (jar manifest)
    static final String HTTP_SEND = "jdk.internal.net.http.HttpClientImpl.send";
    static final Object LOCK = new Object();
    static Map<String, long[]> async = new HashMap<>(); // kind \0 stack key -> {ns, calls}
    static Map<String, long[]> alloc = new HashMap<>(); // stack key -> {bytes}
    static Map<String, List<String[]>> frames = new HashMap<>(); // stack key -> frames, leaf first
    static long since = System.currentTimeMillis();
    static long warned;
    static Instrumentation inst;

    public static void premain(String args, Instrumentation inst) {
        if (!"1".equals(System.getenv("PRIOBY_SDK_ENABLED"))) return;
        Agent.inst = inst;
        try { start(); } catch (Throwable t) { System.err.println("prioby: not started: " + t); } // e.g. a JRE without jdk.jfr
    }

    static void start() {
        String server = env("PRIOBY_SERVER", "http://parca:7070");
        long every = (long) (1000 * Double.parseDouble(env("PRIOBY_FLUSH", "10")));
        Jfr.start();
        System.err.println("prioby: sdk " + VERSION + " on, sending to " + server + "; hooks: HttpClient.send, JDBC; memory: on");
        Thread t = new Thread(() -> {
            while (true) {
                try { Thread.sleep(every); flush(server); } catch (InterruptedException ie) { return; } catch (Throwable x) { warn("flush: " + x); }
            }
        }, "prioby-flush");
        t.setDaemon(true);
        t.start();
    }

    /** Everything that names a jdk.jfr type, in its own class: on a JVM without the jdk.jfr module only this class
     *  fails to load (inside start's try), not Agent itself, which the JVM must load to call premain. */
    static final class Jfr {
        static void start() {
            RecordingStream rs = new RecordingStream();
            rs.enable("jdk.ThreadPark").withThreshold(Duration.ofMillis(1)).withStackTrace();
            rs.enable("jdk.SocketRead").withThreshold(Duration.ofMillis(1)).withStackTrace();
            rs.enable("jdk.ObjectAllocationSample").with("throttle", "150/s").withStackTrace();
            rs.onEvent("jdk.ThreadPark", e -> {
                if (e.getStackTrace() == null || "prioby-flush".equals(threadName(e))) return;
                boolean http = false;
                for (RecordedFrame f : e.getStackTrace().getFrames()) if (name(f).equals(HTTP_SEND)) { http = true; break; }
                if (http) add(async, "http\0", e, e.getDuration().toNanos(), 1);
            });
            rs.onEvent("jdk.SocketRead", e -> {
                if (e.getStackTrace() == null) return;
                for (RecordedFrame f : e.getStackTrace().getFrames()) {
                    if (f.isJavaFrame() && f.getMethod().getName().startsWith("execute") && statement(f.getMethod().getType().getName())) {
                        add(async, "db\0", e, e.getDuration().toNanos(), 1);
                        return;
                    }
                }
            });
            rs.onEvent("jdk.ObjectAllocationSample", e -> {
                if (e.getStackTrace() != null) add(alloc, "", e, e.getLong("weight"), 0);
            });
            // not rs.startAsync(): its thread is not a daemon, so the JVM would never exit after main returns
            Thread jfr = new Thread(() -> { try { rs.start(); } catch (Throwable x) { warn("jfr: " + x); } }, "prioby-jfr");
            jfr.setDaemon(true);
            jfr.start();
        }

        static final Map<String, Boolean> statements = new HashMap<>(); // class name -> implements java.sql.Statement (JFR thread only)

        /** JFR gives only the class name: the loaded class is looked up once per name. By name, so java.sql need not be present. */
        static boolean statement(String name) {
            return statements.computeIfAbsent(name, n -> {
                for (Class<?> c : inst.getAllLoadedClasses()) if (c.getName().equals(n) && isStatement(c)) return true;
                return false;
            });
        }

        static boolean isStatement(Class<?> c) {
            for (; c != null; c = c.getSuperclass()) {
                if (c.getName().equals("java.sql.Statement")) return true;
                for (Class<?> i : c.getInterfaces()) if (isStatement(i)) return true;
            }
            return false;
        }

        static String threadName(RecordedEvent e) {
            return e.getThread() == null ? "" : e.getThread().getJavaName();
        }

        static String name(RecordedFrame f) {
            return f.getMethod().getType().getName() + "." + f.getMethod().getName();
        }

        static void add(Map<String, long[]> into, String kind, RecordedEvent e, long v, long calls) {
            List<String[]> fs = new ArrayList<>();
            StringBuilder key = new StringBuilder(kind);
            for (RecordedFrame f : e.getStackTrace().getFrames()) { // leaf first, like pprof
                if (!f.isJavaFrame()) continue;
                String[] fr = {name(f), f.getMethod().getType().getName(), String.valueOf(Math.max(0, f.getLineNumber()))};
                fs.add(fr);
                key.append(fr[0]).append(':').append(fr[2]).append('\n');
            }
            String k = key.toString();
            synchronized (LOCK) {
                frames.putIfAbsent(k, fs);
                long[] a = into.computeIfAbsent(k, x -> new long[2]);
                a[0] += v;
                a[1] += calls;
            }
        }
    }

    static void flush(String server) throws Exception {
        Map<String, long[]> as, al;
        Map<String, List<String[]>> fs;
        long start, now = System.currentTimeMillis();
        synchronized (LOCK) {
            as = async; al = alloc; fs = frames; start = since;
            async = new HashMap<>(); alloc = new HashMap<>(); frames = new HashMap<>(); since = now;
        }
        List<String> series = new ArrayList<>();
        Map<String, Map<String, long[]>> byKind = new TreeMap<>();
        for (Map.Entry<String, long[]> c : as.entrySet()) byKind.computeIfAbsent(c.getKey().substring(0, c.getKey().indexOf('\0')), k -> new HashMap<>()).put(c.getKey(), c.getValue());
        for (Map.Entry<String, Map<String, long[]>> k : byKind.entrySet()) series.add(series(labels("prioby_async", k.getKey()), pprof(new String[][]{{"async_wait", "nanoseconds"}, {"calls", "count"}}, new String[]{"calls", "count"}, k.getValue(), fs, start, now - start, 2)));
        if (!al.isEmpty()) series.add(series(labels("prioby_memory", null), pprof(new String[][]{{"alloc_space", "bytes"}}, new String[]{"space", "bytes"}, al, fs, start, now - start, 1)));
        if (series.isEmpty()) return;
        byte[] body = ("{\"series\":[" + String.join(",", series) + "]}").getBytes(StandardCharsets.UTF_8);
        HttpURLConnection c = (HttpURLConnection) URI.create(server + "/api/profiles/writeraw").toURL().openConnection();
        c.setRequestMethod("POST");
        c.setDoOutput(true);
        c.setConnectTimeout(10000);
        c.setReadTimeout(10000);
        c.setRequestProperty("content-type", "application/json");
        String token = System.getenv("PRIOBY_TOKEN");
        if (token != null && !token.isEmpty()) c.setRequestProperty("authorization", "Bearer " + token);
        try (OutputStream o = c.getOutputStream()) { o.write(body); }
        int code = c.getResponseCode();
        if (code / 100 != 2) warn("writeraw: " + code); // drop the batch; never block the app
        c.disconnect();
    }

    static Map<String, String> labels(String name, String kind) {
        Map<String, String> l = new TreeMap<>(); // sorted by name
        l.put("__name__", name);
        String comm = read("/proc/self/comm").trim();
        l.put("comm", comm.isEmpty() ? "java" : comm);
        l.put("pid", String.valueOf(ProcessHandle.current().pid()));
        l.put("sdk_version", VERSION);
        if (kind != null) l.put("kind", kind);
        // cgroup v2 with a private namespace hides the id in /proc/self/cgroup; Docker's /etc/hostname mount still names it
        Matcher m = Pattern.compile("[0-9a-f]{64}").matcher(read("/proc/self/cgroup"));
        Matcher m2 = Pattern.compile("containers/([0-9a-f]{64})/").matcher(read("/proc/self/mountinfo"));
        if (m.find()) l.put("container_id", m.group()); else if (m2.find()) l.put("container_id", m2.group(1));
        String v = System.getenv("PRIOBY_VERSION");
        if (v != null && !v.isEmpty()) l.put("version", v);
        String svc = System.getenv("PRIOBY_SERVICE");
        if (svc != null && !svc.isEmpty()) l.put("service", svc);
        return l;
    }

    static String series(Map<String, String> labels, byte[] prof) throws Exception {
        ByteArrayOutputStream z = new ByteArrayOutputStream();
        try (GZIPOutputStream g = new GZIPOutputStream(z)) { g.write(prof); }
        StringBuilder sb = new StringBuilder("{\"labels\":{\"labels\":[");
        int i = 0;
        for (Map.Entry<String, String> e : labels.entrySet()) {
            if (i++ > 0) sb.append(',');
            sb.append("{\"name\":").append(json(e.getKey())).append(",\"value\":").append(json(e.getValue())).append('}');
        }
        return sb.append("]},\"samples\":[{\"rawProfile\":\"").append(Base64.getEncoder().encodeToString(z.toByteArray())).append("\"}]}").toString();
    }

    static String json(String s) {
        StringBuilder sb = new StringBuilder("\"");
        for (char ch : s.toCharArray()) {
            if (ch == '"' || ch == '\\') sb.append('\\').append(ch);
            else if (ch < 0x20) sb.append(String.format("\\u%04x", (int) ch));
            else sb.append(ch);
        }
        return sb.append('"').toString();
    }

    // --- minimal pprof (profile.proto) encoder: the fields the collector writes ---
    static void varint(long n, ByteArrayOutputStream o) {
        while ((n & ~0x7FL) != 0) { o.write((int) ((n & 0x7F) | 0x80)); n >>>= 7; }
        o.write((int) n);
    }

    static void u(int no, long n, ByteArrayOutputStream o) {
        if (n == 0) return;
        varint((long) no << 3, o);
        varint(n, o);
    }

    static void bytes(int no, byte[] b, ByteArrayOutputStream o) {
        varint(((long) no << 3) | 2, o);
        varint(b.length, o);
        o.writeBytes(b);
    }

    static void packed(int no, long[] ns, ByteArrayOutputStream o) {
        ByteArrayOutputStream t = new ByteArrayOutputStream();
        for (long n : ns) varint(n, t);
        bytes(no, t.toByteArray(), o);
    }

    static byte[] pprof(String[][] types, String[] period, Map<String, long[]> cells, Map<String, List<String[]>> frames, long startMs, long durMs, int nvalues) {
        Map<String, Integer> sidx = new LinkedHashMap<>();
        sidx.put("", 0);
        java.util.function.Function<String, Integer> s = x -> sidx.computeIfAbsent(x, y -> sidx.size());
        java.util.function.BiFunction<String, String, byte[]> vt = (t, unit) -> { ByteArrayOutputStream o = new ByteArrayOutputStream(); u(1, s.apply(t), o); u(2, s.apply(unit), o); return o.toByteArray(); };
        Map<String, Integer> funcs = new LinkedHashMap<>(); // name \0 file -> id
        Map<String, long[]> locs = new LinkedHashMap<>(); // name \0 file \0 line -> {id, func, line}
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        for (String[] t : types) bytes(1, vt.apply(t[0], t[1]), out);
        for (Map.Entry<String, long[]> c : cells.entrySet()) {
            List<String[]> fs = frames.get(c.getKey());
            long[] ids = new long[fs.size()];
            for (int i = 0; i < fs.size(); i++) {
                String[] f = fs.get(i);
                int fid = funcs.computeIfAbsent(f[0] + "\0" + f[1], x -> funcs.size() + 1);
                ids[i] = locs.computeIfAbsent(f[0] + "\0" + f[1] + "\0" + f[2], x -> new long[]{locs.size() + 1, fid, Long.parseLong(f[2])})[0];
            }
            ByteArrayOutputStream smp = new ByteArrayOutputStream();
            packed(1, ids, smp);
            packed(2, nvalues == 2 ? c.getValue() : new long[]{c.getValue()[0]}, smp);
            bytes(2, smp.toByteArray(), out);
        }
        for (long[] l : locs.values()) {
            ByteArrayOutputStream ln = new ByteArrayOutputStream(), lo = new ByteArrayOutputStream();
            u(1, l[1], ln);
            u(2, l[2], ln);
            u(1, l[0], lo);
            bytes(4, ln.toByteArray(), lo);
            bytes(4, lo.toByteArray(), out);
        }
        for (Map.Entry<String, Integer> f : funcs.entrySet()) {
            String[] nf = f.getKey().split("\0", 2);
            ByteArrayOutputStream fo = new ByteArrayOutputStream();
            u(1, f.getValue(), fo);
            u(2, s.apply(nf[0]), fo);
            u(3, s.apply(nf[0]), fo);
            u(4, s.apply(nf[1]), fo);
            bytes(5, fo.toByteArray(), out);
        }
        byte[] pt = vt.apply(period[0], period[1]);
        for (String x : new ArrayList<>(sidx.keySet())) bytes(6, x.getBytes(StandardCharsets.UTF_8), out);
        u(9, startMs * 1_000_000L, out);
        u(10, durMs * 1_000_000L, out);
        bytes(11, pt, out);
        u(12, 1, out);
        return out.toByteArray();
    }

    static String env(String k, String d) {
        String v = System.getenv(k);
        return v == null || v.isEmpty() ? d : v;
    }

    static String read(String p) {
        try { return Files.readString(Path.of(p)); } catch (Exception e) { return ""; }
    }

    static void warn(String m) {
        if (System.currentTimeMillis() - warned < 60_000) return;
        warned = System.currentTimeMillis();
        System.err.println("prioby: " + m);
    }

    /** Self-check: java -cp prioby.jar prioby.Agent */
    public static void main(String[] a) {
        ByteArrayOutputStream o = new ByteArrayOutputStream();
        varint(300, o);
        byte[] b = o.toByteArray();
        if (b.length != 2 || (b[0] & 0xff) != 0xac || b[1] != 0x02) throw new AssertionError("varint");
        Map<String, long[]> cells = Map.of("k", new long[]{5_000_000, 2});
        Map<String, List<String[]>> fs = Map.of("k", List.<String[]>of(new String[]{"App.getShippingQuote", "App", "80"}));
        String p = new String(pprof(new String[][]{{"async_wait", "nanoseconds"}, {"calls", "count"}}, new String[]{"calls", "count"}, cells, fs, 1000, 10000, 2), StandardCharsets.ISO_8859_1);
        if (!p.contains("App.getShippingQuote") || !p.contains("async_wait")) throw new AssertionError("pprof");
        if ("1".equals(System.getenv("PRIOBY_SDK_ENABLED"))) { // run by build.sh as an app with the agent on: let some uploads fail
            List<String> keep = new ArrayList<>();
            for (long t = System.currentTimeMillis(); System.currentTimeMillis() - t < 1500; ) keep.add(String.valueOf(System.nanoTime()));
            if (System.getProperty("prioby.check.jdbc") != null) JdbcCheck.run(); // not with --limit-modules: needs java.sql
        }
        System.out.println("self-check ok");
    }

    /** A java.sql.Statement (a proxy) whose execute* waits 30 ms for a local server's reply, as a driver does. */
    static final class JdbcCheck {
        static void run() {
            try (java.net.ServerSocket srv = new java.net.ServerSocket(0)) {
                Thread db = new Thread(() -> {
                    try (java.net.Socket s = srv.accept()) {
                        while (s.getInputStream().read() >= 0) { Thread.sleep(30); s.getOutputStream().write(1); }
                    } catch (Exception x) { /* the check ends */ }
                });
                db.setDaemon(true);
                db.start();
                java.net.Socket c = new java.net.Socket("127.0.0.1", srv.getLocalPort());
                java.sql.Statement st = (java.sql.Statement) java.lang.reflect.Proxy.newProxyInstance(Agent.class.getClassLoader(), new Class<?>[]{java.sql.Statement.class}, (p, m, a) -> {
                    c.getOutputStream().write(1);
                    return c.getInputStream().read() >= 0;
                });
                loadOrders(st);
                Thread.sleep(2500); // JFR hands events over about once a second
                long calls = 0;
                synchronized (LOCK) {
                    for (Map.Entry<String, long[]> e : async.entrySet()) {
                        if (e.getKey().startsWith("db\0") && frames.get(e.getKey()).stream().anyMatch(f -> f[0].equals("prioby.Agent$JdbcCheck.loadOrders"))) calls += e.getValue()[1];
                    }
                }
                if (calls != 3) throw new AssertionError("jdbc: " + calls + " calls under loadOrders, want 3: " + async.keySet());
                System.out.println("jdbc ok");
            } catch (Exception x) { throw new AssertionError("jdbc", x); }
        }

        static void loadOrders(java.sql.Statement st) throws Exception {
            for (int i = 0; i < 3; i++) st.execute("SELECT * FROM orders");
        }
    }
}
