package prioby;

import com.sun.management.HotSpotDiagnosticMXBean;
import java.io.ByteArrayOutputStream;
import java.io.FileInputStream;
import java.io.IOException;
import java.lang.instrument.Instrumentation;
import java.lang.management.ManagementFactory;
import java.net.InetSocketAddress;
import java.net.Proxy;
import java.net.Socket;
import java.net.URI;
import java.net.URLDecoder;
import java.net.UnknownHostException;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Base64;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.TreeMap;
import java.util.TreeSet;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import java.util.zip.GZIPOutputStream;
import javax.net.ssl.SSLContext;
import javax.net.ssl.SSLParameters;
import javax.net.ssl.SSLSocket;
import javax.net.ssl.SSLSocketFactory;

/**
 * Prioby SDK for Java (docs/sdk/spec.md). Load with {@code -javaagent:prioby.jar}; does nothing unless
 * PRIOBY_SDK_ENABLED=1. Never stops the app: any failure is caught and logged.
 * - prioby_async kind=db: every JDBC execute*, commit, rollback, setAutoCommit and getConnection, with its operation ("SELECT orders", "COMMIT").
 * - prioby_async kind=http: java.net.http.HttpClient, send until the reply, sendAsync until its future is done.
 * - prioby_calls: the methods named in PRIOBY_COUNT.
 *   All three: {@link Patch} puts a call to {@link Hooks} into those methods as their classes load.
 * - prioby_memory: {@link Memory}; PRIOBY_MEMORY=0 leaves it off.
 * This class has the settings, the labels and the upload: every PRIOBY_FLUSH seconds, and at exit within 2 s.
 */
public final class Agent {
    static final String VERSION = "1.3.1"; // also in build.sh (jar manifest)
    static final String WRITE = "/api/profiles/writeraw";
    private static final Object TICK = new Object(); // guards the two below
    private static boolean ending, ended; // the JVM shuts down; the last upload is done
    private static volatile long end; // when the last upload must be done
    private static Address server;
    private static String authorization;
    private static final long STARTED = System.nanoTime();
    private static boolean withMemory;
    private static Memory memory;
    private static Patch patch;
    private static Set<String> count;
    private static long since = System.currentTimeMillis();
    private static Map<String, String> labels;
    private static final Map<String, Long> warned = new HashMap<>();

    static void start(Instrumentation inst) {
        try {
            if (!System.getProperty("java.vm.info", "").contains("sharing") && option("AOTMode").equals("record")) { // Java 25 crashes at every start with a cache from a run in which an agent changed some classes
                System.err.println("prioby: off in this run, which makes an AOT cache; on when the app runs with that cache");
                return;
            }
            server = Address.of(env("PRIOBY_SERVER", "http://parca:7070"));
            if (server == null) {
                System.err.println("prioby: not started: PRIOBY_SERVER is not an address like http://parca:7070 (in a password, / is written %2F and @ is %40)");
                return;
            }
            String token = env("PRIOBY_TOKEN", "").strip();
            for (int i = 0; i < token.length(); i++)
                if (token.charAt(i) <= ' ' || token.charAt(i) > '~') {
                    System.err.println("prioby: not started: PRIOBY_TOKEN has a character no HTTP header can carry");
                    return;
                }
            authorization = !token.isEmpty() ? "Bearer " + token : server.login == null ? null : "Basic " + Base64.getEncoder().encodeToString(server.login.getBytes(StandardCharsets.UTF_8));
            long every = seconds();
            count = new TreeSet<>();
            for (String n : env("PRIOBY_COUNT", "").split(",")) {
                n = n.strip();
                if (n.matches("[\\p{javaJavaIdentifierPart}.]*[\\p{javaJavaIdentifierPart}]")) count.add(n);
                else if (!n.isEmpty()) System.err.println("prioby: PRIOBY_COUNT: " + n + " is not a method name: write save, Repo.save or com.shop.Repo.save");
            }
            boolean http = has("java.net.http"), sql = has("java.sql"); // a jlink image may lack them
            Hooks.take(); // loaded now: a class that names it must never fail on it
            patch = new Patch(http, sql, count);
            String mem = "0".equals(env("PRIOBY_MEMORY", "").strip()) ? "off (PRIOBY_MEMORY=0)" : has("jdk.jfr") ? "on" : "off (this Java has no jdk.jfr module)";
            List<String> hooks = new ArrayList<>();
            if (http) hooks.add("HttpClient");
            if (sql) hooks.add("JDBC");
            if (!count.isEmpty()) hooks.add("count " + String.join(" ", count));
            withMemory = mem.equals("on");
            Thread t = new Thread("prioby-flush") { @Override public void run() { uploads(every); } };
            t.setDaemon(true);
            t.start();
            Runtime.getRuntime().addShutdownHook(new Thread("prioby-exit") { @Override public void run() { lastUpload(); } });
            inst.addTransformer(patch, true); // last: hooks only when there is a thread that sends what they collect
            early(inst);
            System.err.println("prioby: sdk " + VERSION + " on, sending to " + server + "; hooks: " + (hooks.isEmpty() ? "none" : String.join(", ", hooks)) + "; memory: " + mem);
        } catch (Throwable t) { System.err.println("prioby: not started: " + t); }
    }

    /** With an AOT cache (Java 25 and newer) the app's classes have loaded before any agent runs: they are changed now. */
    private static void early(Instrumentation inst) {
        for (Class<?> c : patch.early(inst.getAllLoadedClasses()))
            try { inst.retransformClasses(c); } catch (Throwable t) { warn("hooks", c.getName() + " not changed: " + t); }
        for (String n : count) if (n.indexOf('.') < 0 && !option("AOTCache").isEmpty()) System.err.println("prioby: PRIOBY_COUNT: write Repo." + n + ", not " + n + ": of the classes in the AOT cache, only named ones are searched");
    }

    /** A setting of the JVM itself; "": not set, or unknown to this Java. Takes 10 ms, so not at every start. */
    private static String option(String name) {
        try { return ManagementFactory.getPlatformMXBean(HotSpotDiagnosticMXBean.class).getVMOption(name).getValue(); } catch (Throwable t) { return ""; }
    }

    private static boolean has(String module) { return ModuleLayer.boot().findModule(module).isPresent(); }

    /** PRIOBY_FLUSH in ms: "10" or "10s". */
    private static long seconds() {
        String given = env("PRIOBY_FLUSH", "10").strip();
        double s = 0;
        try { s = Double.parseDouble(given.endsWith("s") ? given.substring(0, given.length() - 1) : given); } catch (NumberFormatException x) { /* 0 */ }
        if (s > 0 && s <= 86_400) return Math.max(1, (long) (1000 * s));
        System.err.println("prioby: PRIOBY_FLUSH=" + given + " is not seconds between 0 and 86400: using 10");
        return 10_000;
    }

    // --- the upload thread ---
    private static void uploads(long every) {
        long next = STARTED + every * 1_000_000, names = STARTED + 60_000_000_000L;
        boolean end = pause(Math.min(every, 3000));
        if (!end) memory();
        while (true) {
            if (!end) end = pause((next - System.nanoTime()) / 1_000_000);
            if (count != null && (end || System.nanoTime() > names)) missing();
            try { upload(end); } catch (Throwable t) { warn("upload", t.toString()); }
            next = System.nanoTime() + (end ? 1000 : every) * 1_000_000;
            if (!end) continue;
            synchronized (TICK) { ended = true; TICK.notifyAll(); }
            try { Thread.sleep(1000); } catch (InterruptedException x) { return; } // what still runs while the app shuts down
        }
    }

    /** Waits; true: the JVM shuts down. */
    private static boolean pause(long ms) {
        long until = System.nanoTime() + ms * 1_000_000;
        synchronized (TICK) {
            for (long left; !ending && (left = until - System.nanoTime()) > 0; ) try { TICK.wait(left / 1_000_000 + 1); } catch (InterruptedException x) { /* nobody's business but ours */ }
            return ending;
        }
    }

    /** The shutdown hook: 2 s for everything, also for a name server that does not answer. */
    private static void lastUpload() {
        long until = System.nanoTime() + 2_000_000_000L;
        end = until - 200_000_000; // it has time to say that it failed
        synchronized (TICK) {
            ending = true;
            TICK.notifyAll();
            for (long left; !ended && (left = until - System.nanoTime()) > 0; ) try { TICK.wait(left / 1_000_000 + 1); } catch (InterruptedException x) { return; }
        }
    }

    /** Says once which names of PRIOBY_COUNT no class had, a minute after the start or at the end: a typing error would read as "never called". */
    private static void missing() {
        Set<String> not = new TreeSet<>(count);
        not.removeAll(patch.found);
        if (!not.isEmpty()) System.err.println("prioby: PRIOBY_COUNT: no class loaded so far has " + String.join(", ", not));
        count = null;
    }

    /** The allocation samples since the last time; the first call only starts them. Not in the JVM's first 3 s: JFR takes 0.2 s of CPU to start and fixes the time zone, which the app's main may still set. */
    private static Map<List<Frame>, long[]> memory() {
        if (!withMemory || System.nanoTime() - STARTED < 3_000_000_000L) return Map.of();
        try {
            if (memory == null) memory = new Memory();
            return memory.take();
        } catch (Throwable t) { // no Flight Recorder in this Java, or no temp folder to write to
            if (pause(100)) return Map.of(); // "Shutdown in progress"
            System.err.println("prioby: memory: off: " + t);
            withMemory = false;
            return Map.of();
        }
    }

    private static void upload(boolean last) throws Exception {
        long start = since, now = System.currentTimeMillis();
        since = now;
        StringBuilder body = new StringBuilder("{\"series\":[");
        Map<List<Frame>, long[]> counted = new HashMap<>();
        String[][] wait = {{"async_wait", "nanoseconds"}, {"calls", "count"}}, call = {{"call_time", "nanoseconds"}, {"calls", "count"}}, space = {{"alloc_space", "bytes"}};
        for (Map.Entry<Hooks.Series, Map<List<Frame>, long[]>> s : Hooks.take().entrySet()) {
            if (s.getKey().kind.equals("call")) counted.putAll(s.getValue()); // each has its own function as the leaf
            else series(body, "prioby_async", s.getKey().kind, s.getKey().operation, pprof(wait, wait[1], s.getValue(), start, now - start));
        }
        if (!counted.isEmpty()) series(body, "prioby_calls", null, "", pprof(call, call[1], counted, start, now - start));
        Map<List<Frame>, long[]> bytes = last ? Map.of() : memory(); // JFR has ended before us
        if (!bytes.isEmpty()) series(body, "prioby_memory", null, "", pprof(space, new String[]{"space", "bytes"}, bytes, memory.from, memory.to - memory.from));
        if (body.charAt(body.length() - 1) == '[') return;
        Post p = new Post(body.append("]}").toString().getBytes(StandardCharsets.UTF_8));
        p.setDaemon(true);
        p.start();
        p.join(last ? Math.max(1, (end - System.nanoTime()) / 1_000_000) : 10_000); // for the whole of it: looking up the name, connecting, sending to a server that does not read
        if (p.isAlive()) {
            warn("writeraw", "no answer from " + server + " in " + (last ? 2 : 10) + " s");
            p.give(null);
        } else if (p.problem != null) warn("writeraw", p.problem);
    }

    /**
     * One upload, over a connection of its own: HttpURLConnection, HttpClient and the default SSLContext read their settings
     * once per JVM, and those are the app's to make. A redirect (mostly from http to https) is followed with the same body;
     * after a 301 or 302 only to the same endpoint of the same host: others are login pages, which take anything and say 200.
     * The login goes to the host of PRIOBY_SERVER only, and never from https to http.
     */
    private static final class Post extends Thread {
        private static SSLSocketFactory tls;
        final byte[] body;
        String problem;
        private Socket socket;
        private boolean given;

        Post(byte[] body) {
            super("prioby-upload");
            this.body = body;
        }

        @Override public void run() {
            try { problem = send(); } catch (UnknownHostException x) { problem = "no host " + server.host + " (PRIOBY_SERVER is " + server + ")"; } catch (Throwable t) {
                String m = String.valueOf(t.getMessage());
                tls = null; // the app may still name its trust store
                problem = server + ": " + (m.contains("certification path") || m.contains("trustAnchors") ? "this Java does not trust its certificate: add its CA to the trust store (-Djavax.net.ssl.trustStore and trustStorePassword)"
                        : m.contains("unrecognized SSL message") ? "the TLS handshake failed (a server without TLS has an http:// address)" : hide(t.toString()));
            }
        }

        /** Keeps the socket to be closed from outside; null: time is up. */
        synchronized void give(Socket s) throws IOException {
            if (s == null) given = true;
            else socket = s;
            if (given && socket != null) socket.close();
        }

        private String send() throws Exception {
            Address to = server;
            String auth = authorization;
            for (int hop = 0; ; hop++) {
                String answer = answer(to, auth), location = header(answer, "location");
                int status = Integer.parseInt(answer.substring(9, 12)), end = answer.indexOf("\r\n\r\n");
                String text = answer.substring(end + 4);
                if (header(answer, "transfer-encoding").toLowerCase(Locale.ROOT).contains("chunked")) text = text.substring(text.indexOf('\n') + 1).replaceFirst("\r\n0\r\n\r\n$", "");
                text = text.replaceAll("\\s+", " ").strip();
                if ((status == 301 || status == 302 || status == 307 || status == 308) && !location.isEmpty()) {
                    Address next = Address.of(new URI(to.tls ? "https" : "http", null, to.name, to.port, to.path + WRITE, null, null).resolve(location.replaceFirst("[?#].*", "")).toString());
                    boolean same = next != null && next.host.equalsIgnoreCase(to.host), endpoint = next != null && next.path.endsWith(WRITE);
                    if (hop == 5 || !endpoint || status < 307 && !same) return status + " " + to + " moved to " + (next == null ? "another place" : next) + ": set PRIOBY_SERVER to the new address";
                    if (!same || to.tls && !next.tls) auth = null;
                    to = next.without(WRITE);
                    continue;
                }
                if (status / 100 != 2) return status + " from " + to + (status == 401 || status == 403 ? " (is PRIOBY_TOKEN right?)" : "") + ": " + text.substring(0, Math.min(200, text.length()));
                return text.startsWith("{") ? null : to + " is not Parca: it answered " + status + ", but not in JSON (a login page, another port?): nothing stored";
            }
        }

        private String answer(Address to, String auth) throws Exception {
            try (Socket plain = new Socket(Proxy.NO_PROXY)) {
                give(plain);
                plain.connect(new InetSocketAddress(java.net.InetAddress.getByName(to.name), to.port));
                Socket s = plain;
                if (to.tls) {
                    if (tls == null) {
                        SSLContext c = SSLContext.getInstance("TLS");
                        c.init(null, null, null);
                        tls = c.getSocketFactory();
                    }
                    SSLSocket t = (SSLSocket) tls.createSocket(plain, to.name, to.port, true);
                    SSLParameters p = t.getSSLParameters();
                    p.setEndpointIdentificationAlgorithm("HTTPS");
                    t.setSSLParameters(p);
                    s = t;
                }
                String head = "POST " + to.path + WRITE + " HTTP/1.1\r\nHost: " + to.host + ":" + to.port + "\r\nUser-Agent: prioby-java/" + VERSION
                        + "\r\nContent-Type: application/json\r\nContent-Length: " + body.length + (auth == null ? "" : "\r\nAuthorization: " + auth) + "\r\nConnection: close\r\n\r\n";
                java.io.OutputStream o = s.getOutputStream();
                o.write(head.getBytes(StandardCharsets.ISO_8859_1));
                o.write(body);
                o.flush();
                ByteArrayOutputStream in = new ByteArrayOutputStream();
                byte[] part = new byte[4096];
                String got = "";
                for (int n; in.size() < 65536 && !complete(got) && (n = s.getInputStream().read(part)) >= 0; got = in.toString(StandardCharsets.UTF_8)) in.write(part, 0, n);
                if (!got.startsWith("HTTP/1.") || !got.contains("\r\n\r\n")) throw new IOException("no HTTP answer");
                return got;
            }
        }

        private static boolean complete(String answer) {
            int end = answer.indexOf("\r\n\r\n");
            if (end < 0) return false;
            String length = header(answer, "content-length");
            return length.isEmpty() ? answer.endsWith("\r\n0\r\n\r\n") : answer.length() - end - 4 >= Long.parseLong(length);
        }

        private static String header(String answer, String name) {
            for (String l : answer.substring(0, Math.max(0, answer.indexOf("\r\n\r\n"))).split("\r\n"))
                if (l.regionMatches(true, 0, name + ":", 0, name.length() + 1)) return l.substring(name.length() + 1).strip();
            return "";
        }
    }

    /** PRIOBY_SERVER, taken apart by hand: java.net.URI knows no host with an underscore (my_parca), Docker does. */
    static final class Address {
        private static final Pattern FORM = Pattern.compile("(?i)(https?)://(?:([^/]*)@)?(\\[[0-9a-f:.%]+]|[^/:@\\s\\[\\]?#]+)(?::(\\d{1,5}))?(/[^\\s?#@]*)?"); // no @ in the path: that is a / in the password
        final boolean tls;
        final String login, host, name, path; // name: the host without the [] of an IPv6 address
        final int port;

        private Address(boolean tls, String login, String host, int port, String path) {
            this.tls = tls;
            this.login = login;
            this.host = host;
            this.name = host.startsWith("[") ? host.substring(1, host.length() - 1) : host;
            this.port = port;
            this.path = path;
        }

        /** null: it is none. "parca:7070/" as the collector takes it. */
        static Address of(String s) {
            s = s.strip();
            Matcher m = FORM.matcher(s.contains("://") ? s : "http://" + s);
            if (!m.matches()) return null;
            boolean tls = m.group(1).equalsIgnoreCase("https");
            int port = m.group(4) == null ? tls ? 443 : 80 : Integer.parseInt(m.group(4));
            String login = m.group(2);
            if (login != null) {
                try { login = URLDecoder.decode(login.replace("+", "%2B"), StandardCharsets.UTF_8); } catch (IllegalArgumentException x) { /* a % that is only a % */ }
                if (!login.contains(":")) login += ":";
            }
            return port < 1 || port > 65535 ? null : new Address(tls, login, m.group(3), port, m.group(5) == null ? "" : m.group(5).replaceAll("/+$", ""));
        }

        Address without(String end) { return new Address(tls, null, host, port, path.substring(0, path.length() - end.length())); }

        /** For the log: without the login. */
        @Override public String toString() { return (tls ? "https://" : "http://") + host + (port == (tls ? 443 : 80) ? "" : ":" + port) + path; }
    }

    static String hide(String s) { return s.replaceAll("//.*@", "//"); }

    // --- labels ---
    static Map<String, String> labels() {
        if (labels != null) return labels;
        Map<String, String> l = new TreeMap<>(identity(read("/proc/self/cgroup"), read("/proc/self/mountinfo"), env("POD_NAME", ""), env("HOSTNAME", read("/proc/sys/kernel/hostname").strip()),
                read("/var/run/secrets/kubernetes.io/serviceaccount/namespace"))); // sorted by name
        String stat = read("/proc/self/stat"); // "7 (java) S 1 ..."; ProcessHandle starts a thread pool to tell the same
        int comm = stat.lastIndexOf(')');
        l.put("comm", comm < 0 ? "java" : stat.substring(stat.indexOf('(') + 1, comm));
        l.put("pid", comm < 0 ? String.valueOf(ProcessHandle.current().pid()) : stat.substring(0, stat.indexOf(' ')));
        l.put("sdk_version", VERSION);
        if (!env("PRIOBY_VERSION", "").isEmpty()) l.put("version", env("PRIOBY_VERSION", ""));
        if (!env("PRIOBY_SERVICE", "").isEmpty()) l.put("service", env("PRIOBY_SERVICE", ""));
        return labels = l;
    }

    /** The labels that tie the data to the app's other series (docs/sdk/spec.md, section 5; examples: sdk/testdata/identity.tsv). */
    static Map<String, String> identity(String cgroup, String mounts, String pod, String host, String namespace) {
        String id = null;
        for (Matcher m = Pattern.compile("[0-9a-f]{64}").matcher(cgroup); m.find(); ) id = m.group(); // the last: in kind, the first is the node's
        Matcher k = Pattern.compile("/pods/[^/\\s]+/containers/([^/\\s]+)/").matcher(mounts), d = Pattern.compile("containers/([0-9a-f]{64})/").matcher(mounts);
        Map<String, String> l = new TreeMap<>();
        if (id == null && k.find()) { // a pod on cgroup v2: nothing in it names its container id
            l.put("container", k.group(1));
            l.put("pod", pod.isEmpty() ? host : pod);
            if (!namespace.isBlank()) l.put("namespace", namespace.strip());
            return l;
        }
        if (id == null && d.find()) id = d.group(1); // cgroup v2 hides the id in Docker too, whose /etc/hostname mount still names it
        if (id == null) { // outside a container: its systemd service, or the user who started it
            Matcher user = Pattern.compile("user-\\d+\\.slice").matcher(cgroup);
            if (user.find()) id = user.group();
            for (Matcher m = Pattern.compile("/(?!user@)([^/\\s]+\\.service)(?=[/\\s])").matcher(cgroup); m.find(); ) id = m.group(1);
        }
        if (id != null) l.put("container_id", id);
        return l;
    }

    private static void series(StringBuilder out, String name, String kind, String operation, byte[] profile) throws IOException {
        Map<String, String> l = new TreeMap<>(labels());
        l.put("__name__", name);
        if (kind != null) l.put("kind", kind);
        if (!operation.isEmpty()) l.put("operation", operation);
        ByteArrayOutputStream z = new ByteArrayOutputStream();
        try (GZIPOutputStream g = new GZIPOutputStream(z)) { g.write(profile); }
        out.append(out.charAt(out.length() - 1) == '[' ? "" : ",").append("{\"labels\":{\"labels\":[");
        for (Map.Entry<String, String> e : l.entrySet()) {
            out.append(out.charAt(out.length() - 1) == '[' ? "" : ",").append("{\"name\":").append(json(e.getKey())).append(",\"value\":").append(json(e.getValue())).append('}');
        }
        out.append("]},\"samples\":[{\"rawProfile\":\"").append(Base64.getEncoder().encodeToString(z.toByteArray())).append("\"}]}");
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

    private static void u(int no, long n, ByteArrayOutputStream o) {
        if (n == 0) return;
        varint((long) no << 3, o);
        varint(n, o);
    }

    private static void bytes(int no, byte[] b, ByteArrayOutputStream o) {
        varint(((long) no << 3) | 2, o);
        varint(b.length, o);
        o.writeBytes(b);
    }

    private static void packed(int no, long[] ns, ByteArrayOutputStream o) {
        ByteArrayOutputStream t = new ByteArrayOutputStream();
        for (long n : ns) varint(n, t);
        bytes(no, t.toByteArray(), o);
    }

    private static <T> int index(Map<T, Integer> m, T key) {
        Integer i = m.get(key);
        if (i == null) m.put(key, i = m.size());
        return i;
    }

    private static byte[] type(String[] t, Map<String, Integer> strings) {
        ByteArrayOutputStream o = new ByteArrayOutputStream();
        u(1, index(strings, t[0]), o);
        u(2, index(strings, t[1]), o);
        return o.toByteArray();
    }

    static byte[] pprof(String[][] types, String[] period, Map<List<Frame>, long[]> cells, long startMs, long durMs) {
        Map<String, Integer> strings = new LinkedHashMap<>();
        index(strings, "");
        Map<List<String>, Integer> functions = new LinkedHashMap<>(); // {name, file} and their ids - 1
        Map<Frame, Integer> places = new LinkedHashMap<>();
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        for (String[] t : types) bytes(1, type(t, strings), out);
        for (Map.Entry<List<Frame>, long[]> c : cells.entrySet()) {
            long[] ids = new long[c.getKey().size()];
            int i = 0;
            for (Frame f : c.getKey()) ids[i++] = 1 + index(places, f);
            ByteArrayOutputStream s = new ByteArrayOutputStream();
            packed(1, ids, s);
            packed(2, c.getValue(), s);
            bytes(2, s.toByteArray(), out);
        }
        for (Map.Entry<Frame, Integer> p : places.entrySet()) {
            ByteArrayOutputStream line = new ByteArrayOutputStream(), place = new ByteArrayOutputStream();
            u(1, 1 + index(functions, List.of(p.getKey().function, p.getKey().file)), line);
            u(2, p.getKey().line, line);
            u(1, 1 + p.getValue(), place);
            bytes(4, line.toByteArray(), place);
            bytes(4, place.toByteArray(), out);
        }
        for (Map.Entry<List<String>, Integer> f : functions.entrySet()) {
            ByteArrayOutputStream o = new ByteArrayOutputStream();
            u(1, 1 + f.getValue(), o);
            u(2, index(strings, f.getKey().get(0)), o);
            u(3, index(strings, f.getKey().get(0)), o);
            u(4, index(strings, f.getKey().get(1)), o);
            bytes(5, o.toByteArray(), out);
        }
        byte[] pt = type(period, strings);
        for (String s : strings.keySet()) bytes(6, s.getBytes(StandardCharsets.UTF_8), out);
        u(9, startMs * 1_000_000L, out);
        u(10, durMs * 1_000_000L, out);
        bytes(11, pt, out);
        u(12, 1, out);
        return out.toByteArray();
    }

    // --- the operation of an SQL statement ---
    private static final Set<String> BEFORE_NAME = Set.of("ONLY", "LOW_PRIORITY", "IGNORE", "OR", "ROLLBACK", "ABORT", "FAIL", "REPLACE"); // UPDATE LOW_PRIORITY orders

    /**
     * "SELECT orders": the first word and the table, no value (docs/sdk/spec.md, section 5; examples: sdk/testdata/labels.tsv).
     * One pass that knows comments, quoted text and brackets; where the text can be read in two ways, no table.
     */
    static String sqlOp(String s) {
        String verb = "", from = "", name = ""; // from: the word before the table; UPDATE has none
        int level = 0, n = s.length(), last = 0; // last: what came before: '.', 'D' (DISTINCT), 'q', or 0
        boolean want = false, fresh = true; // want: the next name is the table; fresh: a query starts here, its own brackets do not count
        for (int i = n > 0 && s.charAt(0) == '\ufeff' ? 1 : 0, end, words = 0; i < n && words < 2000; i = end, words++) { // shortcut: a table after 2,000 words and signs is not named
            int c = s.codePointAt(i);
            end = i + Character.charCount(c);
            if (space(c)) {
                while (end < n && space(s.charAt(end))) end++;
                if (!name.isEmpty()) break;
                continue;
            }
            if (c == '-' && s.startsWith("--", i)) {
                end = s.indexOf('\n', i) < 0 ? n : s.indexOf('\n', i);
                if (!name.isEmpty()) break;
                continue;
            }
            if (c == '/' && s.startsWith("/*", i)) {
                end = s.indexOf("*/", i + 2) + 2;
                if (end < 2 || !name.isEmpty()) break; // it does not end
                continue;
            }
            if (c == '\'' || c == '"' || c == '`') {
                int close = s.indexOf(c, end), slashes = 0;
                if (close < 0) return cut(verb);
                while (s.charAt(close - 1 - slashes) == '\\') slashes++;
                if (c != '`' && slashes % 2 == 1 || c == '\'' && last == 'q') return cut(verb);
                if (want && c != '\'') name += s.substring(end, close);
                else if (!name.isEmpty()) break;
                else if (want) return cut(verb);
                end = close + 1;
                last = 0;
                continue;
            }
            if (c == '$') { // $$ or $tag$: PostgreSQL's quotes
                int e = end;
                while (e < n && s.charAt(e) < 128 && s.charAt(e) != '$' && word(s.charAt(e)) && (e > end || s.charAt(e) > '9')) e++;
                if (e < n && s.charAt(e) == '$') {
                    String tag = s.substring(i, e + 1);
                    end = e + 1;
                    if (!want) {
                        end = s.indexOf(tag, end) + tag.length();
                        if (end < tag.length()) return cut(verb);
                        last = 0;
                        continue;
                    }
                }
            }
            if (want && c == '[') {
                int close = s.indexOf(']', end);
                if (close < 0) return cut(verb);
                name += s.substring(end, close);
                end = close + 1;
                continue;
            }
            if (want && c == '.') {
                name += '.';
                last = '.';
                continue;
            }
            if (!name.isEmpty() && !name.endsWith(".")) break;
            if (c == '(') {
                if (want) { level = 0; want = false; fresh = true; } else if (!fresh) level++;
                last = 0;
                continue;
            }
            if (c == '[') { level++; last = 0; continue; }
            if (c == ')' || c == ']') {
                if (!verb.isEmpty() && --level < 0) return cut(verb);
                last = 0;
                continue;
            }
            if (c == ';') { if (!verb.isEmpty()) return cut(verb); continue; }
            if (c == '#' && (end == n || s.charAt(end) != '>' && s.charAt(end) != '-')) return cut(verb);
            if (!word(c)) { last = c; continue; }
            if (end == i + Character.charCount(c)) while (end < n && word(s.codePointAt(end))) end += Character.charCount(s.codePointAt(end));
            fresh = false;
            if (verb.isEmpty()) {
                String w = s.substring(i, end).toUpperCase(Locale.ROOT);
                int l = 0;
                while (l < w.length() && w.charAt(l) >= 'A' && w.charAt(l) <= 'Z') l++;
                if (l == 0) return "";
                verb = w.substring(0, l);
                want = verb.equals("UPDATE");
                from = verb.equals("SELECT") || verb.equals("DELETE") ? "FROM" : verb.equals("INSERT") || verb.equals("REPLACE") ? "INTO" : "";
                if (from.isEmpty() && !want) return cut(verb);
            } else if (want) {
                String w = s.substring(i, end), u = w.toUpperCase(Locale.ROOT);
                if (name.isEmpty() && (from.isEmpty() ? BEFORE_NAME.contains(u) : from.equals("FROM") && u.equals("ONLY"))) continue;
                name += w;
                continue;
            } else if (level == 0 && is(s, i, end, from) && last != '.' && last != 'D') want = true;
            last = is(s, i, end, "DISTINCT") ? 'D' : is(s, i, end, "Q") ? 'q' : 0;
        }
        boolean number = true;
        for (int i = 0; i < name.length(); i++) number &= name.charAt(i) >= '0' && name.charAt(i) <= '9';
        return cut(number ? verb : verb + ' ' + name);
    }

    private static boolean is(String s, int from, int to, String word) { return to - from == word.length() && s.regionMatches(true, from, word, 0, to - from); }
    private static boolean space(int c) { return c == ' ' || c >= 9 && c <= 13 || c > 127 && (Character.isSpaceChar(c) || c == 0xfeff); }
    private static boolean word(int c) {
        return c < 128 ? c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || c == '_' || c == '$'
                : Character.isUnicodeIdentifierPart(c) && !Character.isIdentifierIgnorable(c) || c == 0x200c || c == 0x200d; // the joiners of Persian and Hindi words
    }
    private static String cut(String s) { return s.length() <= 80 ? s : s.substring(0, Character.isHighSurrogate(s.charAt(79)) ? 79 : 80); }

    // --- small things ---
    static String env(String k, String d) {
        String v = System.getenv(k);
        return v == null || v.isEmpty() ? d : v;
    }

    private static String read(String p) {
        try (FileInputStream in = new FileInputStream(p)) { return new String(in.readAllBytes(), StandardCharsets.UTF_8); } catch (Exception e) { return ""; }
    }

    /** One line a minute for each thing that goes wrong. */
    static void warn(String what, String m) {
        synchronized (warned) {
            long now = System.nanoTime();
            Long at = warned.get(what);
            if (at != null && now - at < 60_000_000_000L) return;
            warned.put(what, now);
        }
        System.err.println("prioby: " + what + ": " + m);
    }
}
