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
 * PRIOBY_SDK_ENABLED=1. Everything is read from JFR, in-process (RecordingStream, JDK 14+).
 * Never stops the app: any failure (no jdk.jfr module, unreachable server) is caught and logged.
 * - prioby_async kind=http: java.net.http.HttpClient.send parks the calling thread until the reply; jdk.ThreadPark
 *   events whose stack holds HttpClientImpl.send give the waiting method and the wait. sendAsync too, timed from the
 *   call until its CompletableFuture completes, under the calling method (Http with java.lang.classfile on Java 25+,
 *   HttpAsm with the JDK's internal ASM on 17-24).
 * - prioby_async kind=db: JDBC. Java 25+: every execute* call, timed by a wrapper put around it as the class loads
 *   (Jdbc, the JDK's own java.lang.classfile), with an operation label ("SELECT orders"). Java 17-24: jdk.SocketRead
 *   events (reads over 1 ms) whose stack holds an execute* method of a java.sql.Statement, no operation label.
 * - prioby_memory: jdk.ObjectAllocationSample (throttled allocation samples with stacks, JDK 16+), alloc_space.
 *   PRIOBY_MEMORY=0 leaves it off.
 * - prioby_calls (PRIOBY_COUNT=fn1,fn2, Java 25+): JFR's jdk.MethodTrace event (JEP 520) for the methods named.
 * At exit, one last upload (2 s limits). shortcut: JDK HttpClient and JDBC only (reactive and other async clients are
 * not covered); before Java 25, JDBC calls are reads that waited 1 ms or more, so a
 * query answered faster is not seen.
 */
public final class Agent {
    static final String VERSION = "1.2.1"; // also in build.sh (jar manifest)
    static final String HTTP_SEND = "jdk.internal.net.http.HttpClientImpl.send";
    static final Object LOCK = new Object();
    static final int OPS_MAX = 50; // operation labels per process (cardinality)
    static final java.util.Set<String> ops = java.util.concurrent.ConcurrentHashMap.newKeySet();
    static Map<String, long[]> async = new HashMap<>(); // kind \0 operation \0 stack key -> {ns, calls}; kind "call": PRIOBY_COUNT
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

    static void start() throws Exception {
        String given = env("PRIOBY_SERVER", "http://parca:7070").strip().replaceAll("/+$", ""); // "parca:7070/" as the collector takes it
        String server = given.contains("://") ? given : "http://" + given;
        long asked;
        try { asked = (long) (1000 * Double.parseDouble(env("PRIOBY_FLUSH", "10").strip().replaceAll("s$", ""))); } // "10" or "10s"
        catch (NumberFormatException x) { asked = 0; }
        if (!(asked > 0 && asked <= 86_400_000L)) // unreadable, 0 or negative (0 would spin a CPU)
            System.err.println("prioby: PRIOBY_FLUSH=" + env("PRIOBY_FLUSH", "") + " is not seconds between 0 and 86400: using 10");
        long every = asked > 0 && asked <= 86_400_000L ? asked : 10_000;
        java.util.TreeSet<String> count = new java.util.TreeSet<>();
        for (String n : env("PRIOBY_COUNT", "").split(",")) if (n.trim().matches("[\\w$.]+")) count.add(n.trim());
        boolean java25 = Runtime.version().feature() >= 25, exact = false, async = false, memory = !"0".equals(System.getenv("PRIOBY_MEMORY"));
        boolean sql = ModuleLayer.boot().findModule("java.sql").isPresent(), http = ModuleLayer.boot().findModule("java.net.http").isPresent();
        if (java25 && sql) {
            try { Class.forName("prioby.Jdbc").getMethod("install", Instrumentation.class).invoke(null, inst); exact = true; } catch (Throwable x) { warn("jdbc: " + x); }
        }
        if (http) { // Java 17-24: the same change made with the JDK's internal ASM (HttpAsm)
            try {
                if (!java25) // HttpAsm extends ASM's classes: their package is opened to the agent before it loads
                    inst.redefineModule(Object.class.getModule(), java.util.Set.of(), Map.of("jdk.internal.org.objectweb.asm", java.util.Set.of(Agent.class.getModule())), Map.of(), java.util.Set.of(), Map.of());
                Class.forName(java25 ? "prioby.Http" : "prioby.HttpAsm").getMethod("install", Instrumentation.class).invoke(null, inst); async = true; } catch (Throwable x) { warn("http: " + x); }
        }
        if (!count.isEmpty() && !java25) { System.err.println("prioby: PRIOBY_COUNT needs Java 25 or newer"); count.clear(); }
        Jfr.start(exact, count, memory);
        List<String> hooks = new ArrayList<>(); // what this JVM actually has (a jlink image may lack java.sql or java.net.http)
        if (http) hooks.add(async ? "HttpClient.send, HttpClient.sendAsync" : "HttpClient.send");
        if (sql) hooks.add(exact ? "JDBC" : "JDBC (reads over 1 ms)");
        if (!count.isEmpty()) hooks.add("count " + String.join(" ", count));
        System.err.println("prioby: sdk " + VERSION + " on, sending to " + server + "; hooks: " + (hooks.isEmpty() ? "none" : String.join(", ", hooks)) + "; memory: " + (memory ? "on" : "off (PRIOBY_MEMORY=0)"));
        Thread t = new Thread(() -> {
            while (true) {
                try { Thread.sleep(every); flush(server, 10000); } catch (InterruptedException ie) { return; } catch (Throwable x) { warn("flush: " + x); }
            }
        }, "prioby-flush");
        t.setDaemon(true);
        t.start();
        // the last batch (up to PRIOBY_FLUSH of data) at exit; short limits so a stuck server barely delays shutdown
        try { Runtime.getRuntime().addShutdownHook(new Thread(() -> { try { flush(server, 2000); } catch (Throwable x) { warn("flush: " + x); } }, "prioby-exit")); }
        catch (Throwable x) { warn("exit: " + x); }
    }

    /** Everything that names a jdk.jfr type, in its own class: on a JVM without the jdk.jfr module only this class
     *  fails to load (inside start's try), not Agent itself, which the JVM must load to call premain. */
    static final class Jfr {
        static void start(boolean exactJdbc, java.util.Set<String> count, boolean memory) throws InterruptedException {
            java.util.concurrent.CountDownLatch running = new java.util.concurrent.CountDownLatch(1);
            jdk.jfr.FlightRecorder.addListener(new jdk.jfr.FlightRecorderListener() {
                @Override public void recordingStateChanged(jdk.jfr.Recording r) { if (r.getState() == jdk.jfr.RecordingState.RUNNING) running.countDown(); }
            });
            RecordingStream rs = new RecordingStream();
            rs.enable("jdk.ThreadPark").withThreshold(Duration.ofMillis(1)).withStackTrace();
            rs.onEvent("jdk.ThreadPark", e -> {
                if (e.getStackTrace() == null || "prioby-flush".equals(threadName(e))) return;
                boolean http = false;
                for (RecordedFrame f : e.getStackTrace().getFrames()) if (name(f).equals(HTTP_SEND)) { http = true; break; }
                if (http) add(false, "http\0\0", e, e.getDuration().toNanos(), 1, null);
            });
            if (exactJdbc) { // Jdbc's wrapper: one event per call, threshold 0
                rs.enable("prioby.JdbcQuery").withThreshold(Duration.ZERO).withStackTrace();
                rs.onEvent("prioby.JdbcQuery", e -> {
                    String op = e.getString("operation");
                    if (e.getStackTrace() != null) add(false, "db\0" + (op == null ? "" : op) + "\0", e, e.getDuration().toNanos(), 1, null);
                });
            } else {
                rs.enable("jdk.SocketRead").withThreshold(Duration.ofMillis(1)).withStackTrace();
                rs.onEvent("jdk.SocketRead", e -> {
                    if (e.getStackTrace() == null) return;
                    for (RecordedFrame f : e.getStackTrace().getFrames()) {
                        if (f.isJavaFrame() && f.getMethod().getName().startsWith("execute") && statement(f.getMethod().getType().getName())) {
                            add(false, "db\0\0", e, e.getDuration().toNanos(), 1, null);
                            return;
                        }
                    }
                });
            }
            if (!count.isEmpty()) { // JEP 520: JFR instruments the methods the filter names; "::save" is every method save
                StringBuilder filter = new StringBuilder();
                for (String n : count) {
                    int dot = n.lastIndexOf('.');
                    String cls = dot < 0 ? "" : n.substring(0, dot);
                    filter.append(filter.length() > 0 ? ";" : "").append(cls.contains(".") ? cls : "").append("::").append(n.substring(dot + 1));
                }
                rs.enable("jdk.MethodTrace").with("filter", filter.toString()).withThreshold(Duration.ZERO).withStackTrace();
                rs.onEvent("jdk.MethodTrace", e -> {
                    jdk.jfr.consumer.RecordedMethod m = e.getValue("method");
                    String cls = m.getType().getName(), mn = m.getName(), local = cls.substring(cls.lastIndexOf('.') + 1);
                    if (e.getStackTrace() == null || !(count.contains(mn) || count.contains(cls + "." + mn) || count.contains(local + "." + mn)
                            || count.contains(local.substring(local.lastIndexOf('$') + 1) + "." + mn))) return; // "::save" also brings other classes' save
                    add(false, "call\0\0", e, e.getDuration().toNanos(), 1, new String[]{cls + "." + mn, cls, "0"}); // the stack is the caller's
                });
            }
            if (memory) {
                rs.enable("jdk.ObjectAllocationSample").with("throttle", "150/s").withStackTrace();
                rs.onEvent("jdk.ObjectAllocationSample", e -> {
                    if (e.getStackTrace() != null) add(true, "", e, e.getLong("weight"), 0, null);
                });
            }
            // not rs.startAsync(): its thread is not a daemon, so the JVM would never exit after main returns
            Thread jfr = new Thread(() -> { try { rs.start(); } catch (Throwable x) { warn("jfr: " + x); } }, "prioby-jfr");
            jfr.setDaemon(true);
            jfr.start();
            // JFR takes 1-3 s to start; calls before that are not seen. With PRIOBY_COUNT, main waits, so every call counts
            if (!count.isEmpty() && !running.await(10, java.util.concurrent.TimeUnit.SECONDS)) warn("count: JFR not started after 10 s");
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

        static void add(boolean mem, String kind, RecordedEvent e, long v, long calls, String[] leaf) {
            List<String[]> fs = new ArrayList<>();
            if (leaf != null) fs.add(leaf);
            for (RecordedFrame f : e.getStackTrace().getFrames()) { // leaf first, like pprof
                if (!f.isJavaFrame() || f.getMethod().getType().getName().equals("prioby.Jdbc")) continue;
                fs.add(new String[]{name(f), f.getMethod().getType().getName(), String.valueOf(Math.max(0, f.getLineNumber()))});
            }
            record(mem, kind, fs, v, calls);
        }
    }

    /** HttpClient.sendAsync (Http on Java 25+, HttpAsm on 17-24): HttpClientImpl.sendAsync hands the CompletableFuture
     *  it returns here, found by reflection (the JDK class cannot see the agent's). The caller's stack is taken now;
     *  the time runs until the future completes. Never throws into the app, always returns the future it was given. */
    public static Object httpAsync(Object f) {
        try {
            if (!(f instanceof java.util.concurrent.CompletableFuture<?> cf)) return f;
            List<String[]> fs = StackWalker.getInstance().walk(s -> s.dropWhile(x -> x.getClassName().equals("prioby.Agent") || x.getClassName().startsWith("jdk.internal.net.http."))
                    .limit(64).map(x -> new String[]{x.getClassName() + "." + x.getMethodName(), x.getClassName(), String.valueOf(Math.max(0, x.getLineNumber()))}).toList());
            long t0 = System.nanoTime();
            cf.whenComplete((r, x) -> record(false, "http\0\0", fs, System.nanoTime() - t0, 1));
        } catch (Throwable t) { warn("http: " + t); }
        return f;
    }

    /** Adds v (and calls) to the stack fs ({name, class, line}, leaf first) of this kind. */
    static void record(boolean mem, String kind, List<String[]> fs, long v, long calls) {
        StringBuilder key = new StringBuilder(kind);
        for (String[] f : fs) key.append(f[0]).append(':').append(f[2]).append('\n');
        String k = key.toString();
        synchronized (LOCK) {
            frames.putIfAbsent(k, fs);
            long[] a = (mem ? alloc : async).computeIfAbsent(k, x -> new long[2]);
            a[0] += v;
            a[1] += calls;
        }
    }

    static void flush(String server, int timeoutMs) throws Exception {
        Map<String, long[]> as, al;
        Map<String, List<String[]>> fs;
        long start, now = System.currentTimeMillis();
        synchronized (LOCK) {
            as = async; al = alloc; fs = frames; start = since;
            async = new HashMap<>(); alloc = new HashMap<>(); frames = new HashMap<>(); since = now;
        }
        List<String> series = new ArrayList<>();
        Map<String, Map<String, long[]>> byKind = new TreeMap<>(); // one series per kind and operation
        for (Map.Entry<String, long[]> c : as.entrySet()) byKind.computeIfAbsent(c.getKey().substring(0, c.getKey().indexOf('\0', c.getKey().indexOf('\0') + 1)), k -> new HashMap<>()).put(c.getKey(), c.getValue());
        for (Map.Entry<String, Map<String, long[]>> k : byKind.entrySet()) {
            String[] ko = k.getKey().split("\0", -1);
            series.add(ko[0].equals("call")
                    ? series(labels("prioby_calls", null, null), pprof(new String[][]{{"call_time", "nanoseconds"}, {"calls", "count"}}, new String[]{"calls", "count"}, k.getValue(), fs, start, now - start, 2))
                    : series(labels("prioby_async", ko[0], ko[1]), pprof(new String[][]{{"async_wait", "nanoseconds"}, {"calls", "count"}}, new String[]{"calls", "count"}, k.getValue(), fs, start, now - start, 2)));
        }
        if (!al.isEmpty()) series.add(series(labels("prioby_memory", null, null), pprof(new String[][]{{"alloc_space", "bytes"}}, new String[]{"space", "bytes"}, al, fs, start, now - start, 1)));
        if (series.isEmpty()) return;
        byte[] body = ("{\"series\":[" + String.join(",", series) + "]}").getBytes(StandardCharsets.UTF_8);
        HttpURLConnection c = (HttpURLConnection) URI.create(server + "/api/profiles/writeraw").toURL().openConnection();
        c.setRequestMethod("POST");
        c.setDoOutput(true);
        c.setConnectTimeout(timeoutMs);
        c.setReadTimeout(timeoutMs);
        c.setRequestProperty("content-type", "application/json");
        String token = System.getenv("PRIOBY_TOKEN");
        if (token != null && !token.isEmpty()) c.setRequestProperty("authorization", "Bearer " + token);
        try (OutputStream o = c.getOutputStream()) { o.write(body); }
        int code = c.getResponseCode();
        if (code / 100 != 2) warn("writeraw: " + code); // drop the batch; never block the app
        c.disconnect();
    }

    static Map<String, String> labels(String name, String kind, String op) {
        Map<String, String> l = new TreeMap<>(); // sorted by name
        l.put("__name__", name);
        String comm = read("/proc/self/comm").trim();
        l.put("comm", comm.isEmpty() ? "java" : comm);
        l.put("pid", String.valueOf(ProcessHandle.current().pid()));
        l.put("sdk_version", VERSION);
        if (kind != null) l.put("kind", kind);
        if (op != null && !op.isEmpty()) l.put("operation", op);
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

    static final Pattern SQL_VERB = Pattern.compile("^(?:[\\s(;]|--[^\\n]*+|/\\*(?:[^*]|\\*(?!/))*+\\*/)*+([A-Za-z]+)"); // possessive: no backtracking, no recursion
    static final Map<String, Pattern> SQL_TABLE = new HashMap<>();
    static {
        String name = "([\\w\\p{IsAlphabetic}\\p{IsDigit}\\p{M}$.\"`\\[\\]]+)";
        for (String v : new String[]{"SELECT", "DELETE"}) SQL_TABLE.put(v, Pattern.compile("(?<!\\.)\\bFROM\\s+(?:ONLY\\s+)?" + name, Pattern.CASE_INSENSITIVE));
        for (String v : new String[]{"INSERT", "REPLACE"}) SQL_TABLE.put(v, Pattern.compile("\\bINTO\\s+" + name, Pattern.CASE_INSENSITIVE));
        SQL_TABLE.put("UPDATE", Pattern.compile("^\\s*(?:ONLY\\s+)?" + name, Pattern.CASE_INSENSITIVE));
    }

    // a comment or quoted text with its end, if it has one
    static final Pattern SQL_PART = Pattern.compile("--[^\\n]*+(\\n|\\z)|/\\*(?s:.)*?(\\*/|\\z)|'[^']*+('|\\z)|\"[^\"]*+(\"|\\z)|`[^`]*+(`|\\z)|\\$\\w*+\\$|\\bq'|#(?![>-])", Pattern.CASE_INSENSITIVE);
    static final Pattern SQL_BRACKET = Pattern.compile("\\((\\s*+(?:SELECT|WITH)\\b)?|\\)", Pattern.CASE_INSENSITIVE);
    static final Pattern SQL_OPEN = Pattern.compile("'|\\bDISTINCT\\s*+\\z", Pattern.CASE_INSENSITIVE);

    /** Is the FROM after this text not the statement's? It is in a comment or a quoted value ('mail from bob'), in IS DISTINCT FROM, or in the
     *  brackets of a function (extract(epoch FROM x)). After a backslash, $$, q' or MySQL's # comment it cannot be told: then no table either. */
    static boolean elsewhere(String s) {
        if (s.indexOf('\\') >= 0) return true;
        s = SQL_PART.matcher(s).replaceAll(m -> {
            for (int i = 1; i <= m.groupCount(); i++) if (m.group(i) != null && !m.group(i).isEmpty()) return " ";
            return "'";
        });
        var open = new java.util.ArrayList<Boolean>(); // the brackets open at the end: does a query start in it?
        for (Matcher b = SQL_BRACKET.matcher(s); b.find(); ) {
            if (!b.group().equals(")")) open.add(b.group(1) != null);
            else if (!open.isEmpty()) open.remove(open.size() - 1);
        }
        return SQL_OPEN.matcher(s).find() || (!open.isEmpty() && !open.get(open.size() - 1));
    }

    /** "SELECT orders": the statement's first word and the table after FROM, INTO or UPDATE (as Node and Python). No values. */
    static String sqlOp(String q) {
        Matcher m = SQL_VERB.matcher(q);
        if (!m.find()) return "";
        String verb = m.group(1).toUpperCase(java.util.Locale.ROOT);
        String rest = q.substring(m.end()), op = verb;
        Matcher t = SQL_TABLE.containsKey(verb) ? SQL_TABLE.get(verb).matcher(rest) : null;
        for (int i = 0; t != null && i < 9 && t.find(); i++)
            if (!elsewhere(rest.substring(0, t.start()))) { op = verb + " " + t.group(1).replaceAll("[\"`\\[\\]]", ""); break; }
        return op.length() > 80 ? op.substring(0, 80) : op;
    }

    /** The operation label: the first OPS_MAX different ones in the process get their own, later ones "other". */
    static String operation(String sql) {
        String o = sqlOp(sql);
        if (o.isEmpty() || ops.contains(o)) return o;
        synchronized (ops) { if (ops.size() < OPS_MAX) { ops.add(o); return o; } }
        return "other";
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
    public static void main(String[] a) throws Exception {
        ByteArrayOutputStream o = new ByteArrayOutputStream();
        varint(300, o);
        byte[] b = o.toByteArray();
        if (b.length != 2 || (b[0] & 0xff) != 0xac || b[1] != 0x02) throw new AssertionError("varint");
        Map<String, long[]> cells = Map.of("k", new long[]{5_000_000, 2});
        Map<String, List<String[]>> fs = Map.of("k", List.<String[]>of(new String[]{"App.getShippingQuote", "App", "80"}));
        String p = new String(pprof(new String[][]{{"async_wait", "nanoseconds"}, {"calls", "count"}}, new String[]{"calls", "count"}, cells, fs, 1000, 10000, 2), StandardCharsets.ISO_8859_1);
        if (!p.contains("App.getShippingQuote") || !p.contains("async_wait")) throw new AssertionError("pprof");
        check(sqlOp("/* x */ select a from \"public\".\"orders\" where id = $1"), "SELECT public.orders");
        check(sqlOp("INSERT INTO items(a) VALUES (?)"), "INSERT items");
        check(sqlOp("  UPDATE `carts` SET n = 1"), "UPDATE carts");
        check(sqlOp("BEGIN"), "BEGIN");
        check(sqlOp("SELECT 'hello from alice@x' AS note"), "SELECT"); // no word of a value
        check(sqlOp("SELECT extract(epoch FROM at), count(*) FILTER (WHERE title LIKE '%from bob%') FROM posts"), "SELECT posts");
        check(sqlOp("SELECT a -- the customer's note\n, 'a gift from anna' FROM orders"), "SELECT orders");
        check(sqlOp("SELECT /* don't */ 'a gift from anna' AS note"), "SELECT");
        check(sqlOp("SELECT 1 # don't\n, 'a gift from anna' FROM orders"), "SELECT");
        check(sqlOp("SELECT b IS DISTINCT FROM 4711, substring(lower(c) from 4711) FROM ONLY gr\u00f6\u00dfe"), "SELECT gr\u00f6\u00dfe");
        check(sqlOp("{call x()}"), "");
        String rule = "-".repeat(60) + "\n-- open orders\n/*" + " *".repeat(20_000) + "/" + "-".repeat(60) + "\n"; // a pattern that backtracks takes minutes
        check(sqlOp(rule + "(SELECT a FROM orders) UNION (SELECT 1)"), "SELECT orders");
        check(sqlOp(rule + "?"), "");
        if ("1".equals(System.getenv("PRIOBY_SDK_ENABLED"))) { // run by build.sh as an app with the agent on: let some uploads fail
            List<String> keep = new ArrayList<>();
            for (long t = System.currentTimeMillis(); System.currentTimeMillis() - t < 3000; ) keep.add(String.valueOf(System.nanoTime()));
            if (System.getProperty("prioby.check.jdbc") != null) JdbcCheck.run(); // not with --limit-modules: needs java.sql
            if (System.getProperty("prioby.check.http") != null) HttpCheck.run();
            if (System.getProperty("prioby.check.memory") != null) memoryCheck(!"0".equals(System.getenv("PRIOBY_MEMORY")));
            if (System.getProperty("prioby.check.count") != null) CountCheck.run();
        }
        System.out.println("self-check ok");
    }

    static void check(Object got, Object want) {
        if (!want.equals(got)) throw new AssertionError("got " + got + ", want " + want);
    }

    /** Sums of what was recorded so far, per "kind operation" (kind "call": PRIOBY_COUNT): {ns, calls}, only for stacks holding {@code under}. */
    static Map<String, long[]> recorded(String under) throws InterruptedException {
        Thread.sleep(2500); // JFR hands events over about once a second
        Map<String, long[]> out = new TreeMap<>();
        synchronized (LOCK) {
            for (Map.Entry<String, long[]> e : async.entrySet()) {
                if (frames.get(e.getKey()).stream().noneMatch(f -> f[0].equals(under))) continue;
                String[] ko = e.getKey().split("\0", 3);
                long[] v = out.computeIfAbsent((ko[0] + " " + ko[1]).trim(), k -> new long[2]);
                v[0] += e.getValue()[0];
                v[1] += e.getValue()[1];
            }
        }
        return out;
    }

    /** Allocation samples under fill (PRIOBY_FLUSH=60: none sent yet), or none at all with PRIOBY_MEMORY=0. */
    static void memoryCheck(boolean on) throws InterruptedException {
        List<long[]> kept = fill();
        long bytes = 0;
        Thread.sleep(2500); // JFR hands events over about once a second
        synchronized (LOCK) {
            for (Map.Entry<String, long[]> e : alloc.entrySet()) if (frames.get(e.getKey()).stream().anyMatch(f -> f[0].equals("prioby.Agent.fill"))) bytes += e.getValue()[0];
            if (on ? bytes < 1_000_000 : !alloc.isEmpty()) throw new AssertionError("memory: " + bytes + " bytes under fill, " + alloc.size() + " stacks, " + kept.size());
        }
        System.out.println(on ? "memory ok" : "memory off ok");
    }

    static List<long[]> fill() { // 0.5 s of 1 KB arrays: enough samples at 150 a second
        List<long[]> keep = new ArrayList<>();
        for (long t = System.currentTimeMillis(); System.currentTimeMillis() - t < 500; ) { keep.add(new long[128]); if (keep.size() > 10_000) keep.clear(); }
        return keep;
    }

    /** A local HTTP server that answers after 30 ms: sendAsync x3 in fetchQuotes, joined later in run (3 calls
     *  under fetchQuotes, at least 90 ms in all), and send in fetchOne (the park of the calling thread, 25 ms or more). */
    static final class HttpCheck {
        static void run() {
            com.sun.net.httpserver.HttpServer srv = null;
            try {
                srv = com.sun.net.httpserver.HttpServer.create(new java.net.InetSocketAddress("127.0.0.1", 0), 0);
                srv.createContext("/", x -> {
                    try { Thread.sleep(30); } catch (InterruptedException ie) { /* answer now */ }
                    x.sendResponseHeaders(200, 2);
                    try (OutputStream o = x.getResponseBody()) { o.write("ok".getBytes()); }
                });
                srv.setExecutor(java.util.concurrent.Executors.newCachedThreadPool());
                srv.start();
                java.net.http.HttpClient c = java.net.http.HttpClient.newBuilder().version(java.net.http.HttpClient.Version.HTTP_1_1).build();
                URI u = URI.create("http://127.0.0.1:" + srv.getAddress().getPort() + "/quote");
                for (java.util.concurrent.CompletableFuture<?> f : fetchQuotes(c, u)) f.join();
                fetchOne(c, u);
                Map<String, long[]> async = recorded("prioby.Agent$HttpCheck.fetchQuotes"), sync = recorded("prioby.Agent$HttpCheck.fetchOne");
                if ((async.get("http") == null || async.get("http")[1] != 3 || async.get("http")[0] < 90_000_000L))
                    throw new AssertionError("http: sendAsync: " + (async.get("http") == null ? "none" : async.get("http")[1] + " calls, " + async.get("http")[0] + " ns"));
                if (sync.get("http") == null || sync.get("http")[0] < 25_000_000L) throw new AssertionError("http: send: " + sync.keySet());
                System.out.println("http ok");
            } catch (Exception x) { throw new AssertionError("http", x); }
            finally { if (srv != null) srv.stop(0); }
        }

        static List<java.util.concurrent.CompletableFuture<?>> fetchQuotes(java.net.http.HttpClient c, URI u) {
            List<java.util.concurrent.CompletableFuture<?>> fs = new ArrayList<>();
            for (int i = 0; i < 3; i++) fs.add(c.sendAsync(java.net.http.HttpRequest.newBuilder(u).build(), java.net.http.HttpResponse.BodyHandlers.ofString()));
            return fs;
        }

        static void fetchOne(java.net.http.HttpClient c, URI u) throws Exception {
            c.send(java.net.http.HttpRequest.newBuilder(u).build(), java.net.http.HttpResponse.BodyHandlers.ofString());
        }
    }

    /** java.sql proxies: a Statement whose execute of "... orders" waits 30 ms for a local server's reply, as a driver
     *  does, and answers anything else at once; a Connection whose prepareStatement gives one that answers at once. */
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
                java.sql.Statement st = proxy(java.sql.Statement.class, (p, m, a) -> {
                    if (a != null && a[0] instanceof String q && q.contains("orders")) { c.getOutputStream().write(1); c.getInputStream().read(); }
                    return m.getReturnType() == int.class ? 1 : true;
                });
                java.sql.Connection conn = proxy(java.sql.Connection.class, (p, m, a) -> proxy(java.sql.PreparedStatement.class, (p2, m2, a2) -> true));
                loadOrders(st, conn);
                Map<String, long[]> got = recorded("prioby.Agent$JdbcCheck.loadOrders");
                if (Runtime.version().feature() < 25) { // jdk.SocketRead: only the reads over 1 ms, no operation
                    if (got.size() != 1 || got.get("db")[1] != 3) throw new AssertionError("jdbc: want 3 calls under loadOrders: " + got.keySet());
                } else { // every call, with its operation; 3 + 100 + 2 + 60 calls
                    long[] sel = got.get("db SELECT orders");
                    if (sel == null || sel[1] != 3 || sel[0] < 90_000_000L) throw new AssertionError("jdbc: SELECT orders: " + got.keySet());
                    check(got.get("db UPDATE carts")[1], 100L);
                    check(got.get("db INSERT items")[1], 2L);
                    check(got.get("db other")[1], 60L - (OPS_MAX - 3));
                    check(got.size(), OPS_MAX + 1);
                }
                System.out.println("jdbc ok");
            } catch (Exception x) { throw new AssertionError("jdbc", x); }
        }

        @SuppressWarnings("unchecked")
        static <T> T proxy(Class<T> c, java.lang.reflect.InvocationHandler h) {
            return (T) java.lang.reflect.Proxy.newProxyInstance(Agent.class.getClassLoader(), new Class<?>[]{c}, (p, m, a) ->
                    m.getName().equals("hashCode") ? System.identityHashCode(p) : m.getName().equals("equals") ? p == a[0] : h.invoke(p, m, a));
        }

        static void loadOrders(java.sql.Statement st, java.sql.Connection conn) throws Exception {
            for (int i = 0; i < 3; i++) st.execute("SELECT * FROM orders");
            for (int i = 0; i < 100; i++) st.executeUpdate("UPDATE carts SET n = 1"); // answered at once: every one counts
            for (int i = 0; i < 2; i++) conn.prepareStatement("INSERT INTO items VALUES (?)").execute(); // the SQL from prepareStatement
            for (int i = 0; i < 60; i++) st.execute("select * from t" + i); // more than 50 operations
        }
    }

    /** PRIOBY_COUNT=priced,slow,fails,Repo.save,nothere (build.sh): 1000 + 1 + 1 + 3 calls, at least 20 ms. */
    static final class CountCheck {
        static int priced(int n) { return n * 2; }
        static void slow() throws InterruptedException { Thread.sleep(20); }
        static void fails() { throw new IllegalStateException(); }
        static final class Repo { int save() { return 1; } }

        static void run() throws Exception {
            long sum = 0;
            for (int i = 0; i < 1000; i++) sum += priced(i); // JIT-compiled and inlined on the way: still counted
            slow();
            try { fails(); } catch (IllegalStateException x) { /* counted too */ }
            for (int i = 0; i < 3; i++) sum += new Repo().save();
            long[] c = recorded("prioby.Agent$CountCheck.run").get("call");
            if (c == null || c[1] != 1005 || c[0] < 20_000_000L || sum == 0) throw new AssertionError("count: " + (c == null ? "none" : c[1] + " calls, " + c[0] + " ns"));
            for (String fn : new String[]{"priced", "slow", "fails", "Repo.save"}) {
                synchronized (LOCK) {
                    if (frames.values().stream().noneMatch(f -> f.get(0)[0].equals("prioby.Agent$CountCheck" + (fn.equals("Repo.save") ? "$Repo.save" : "." + fn))))
                        throw new AssertionError("count: no stack with " + fn + " as its leaf");
                }
            }
            System.out.println("count ok");
        }
    }
}
