package prioby;

import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import com.sun.net.httpserver.HttpsConfigurator;
import com.sun.net.httpserver.HttpsServer;
import java.io.BufferedReader;
import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.lang.reflect.Proxy;
import java.net.InetSocketAddress;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.KeyStore;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Base64;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.TreeMap;
import java.util.TreeSet;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.function.BiConsumer;
import java.util.function.Consumer;
import java.util.function.Predicate;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import java.util.stream.Collectors;
import java.util.stream.Stream;
import java.util.zip.GZIPInputStream;
import javax.net.ssl.KeyManagerFactory;
import javax.net.ssl.SSLContext;

/**
 * The SDK's self-check (sdk/java/build.sh). First the rules by themselves; then the app ../shop/Shop.java with the agent, in a
 * JVM of its own for each case, against a stand-in for Parca that decodes what it gets.
 * java -cp build/prioby.jar:build/check.jar prioby.Check ../testdata [case...]
 */
final class Check {
    record Sample(List<String> stack, List<Long> values) { } // leaf first: "function file:line"
    record Series(Map<String, String> labels, List<Sample> samples, long from, long to, String auth) { } // ms
    record Run(String out, List<String> said, double ending, List<Series> got) { } // said: the SDK's lines; ending: s from the end of main to the end of the JVM

    interface Case { void run(String name) throws Exception; }

    private static final int JAVA = Runtime.version().feature();
    private static final Path BIN = Path.of(System.getProperty("java.home"), "bin");
    private static final Map<String, List<Series>> GOT = new ConcurrentHashMap<>(); // case -> what the stand-in received
    private static String agent, server, tls, store;

    public static void main(String[] a) throws Exception {
        rules(Path.of(a[0]));
        Map<String, Case> cases = cases();
        if (a.length > 1) cases.keySet().retainAll(Arrays.asList(a));
        that(!cases.isEmpty(), "no such case: " + Arrays.toString(a));
        agent = Path.of(Agent.class.getProtectionDomain().getCodeSource().getLocation().toURI()).toString();
        ExecutorService threads = Executors.newCachedThreadPool(r -> { Thread t = new Thread(r); t.setDaemon(true); return t; });
        store = Files.createTempDirectory("prioby-check").resolve("store.p12").toString();
        String[] keytool = {BIN.resolve("keytool").toString(), "-genkeypair", "-keyalg", "EC", "-alias", "a", "-dname", "CN=localhost", "-ext", "SAN=dns:localhost", "-storepass", "changeit", "-keystore", store};
        if (new ProcessBuilder(keytool).redirectErrorStream(true).redirectOutput(ProcessBuilder.Redirect.DISCARD).start().waitFor() != 0) throw new IOException("keytool failed");
        KeyStore keys = KeyStore.getInstance(Path.of(store).toFile(), "changeit".toCharArray());
        KeyManagerFactory k = KeyManagerFactory.getInstance("PKIX");
        k.init(keys, "changeit".toCharArray());
        SSLContext c = SSLContext.getInstance("TLS");
        c.init(k.getKeyManagers(), null, null);
        HttpServer plain = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        HttpsServer safe = HttpsServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        safe.setHttpsConfigurator(new HttpsConfigurator(c));
        for (HttpServer s : List.of(plain, safe)) {
            s.setExecutor(threads);
            s.createContext("/", Check::parca);
            s.start();
        }
        server = "http://127.0.0.1:" + plain.getAddress().getPort();
        tls = "https://localhost:" + safe.getAddress().getPort();

        Map<String, Future<?>> all = new LinkedHashMap<>();
        for (boolean alone : new boolean[]{true, false}) { // the two that have only 2 s, one after the other; then the others, two at a time
            ExecutorService some = Executors.newFixedThreadPool(alone ? 1 : 2);
            cases.forEach((name, x) -> { if (alone == (name.equals("job") || name.equals("silent"))) all.put(name, some.submit(() -> { x.run(name); return null; })); });
            some.shutdown();
            if (alone) some.awaitTermination(3, TimeUnit.MINUTES);
        }
        int bad = 0;
        for (Map.Entry<String, Future<?>> e : all.entrySet()) try { e.getValue().get(); } catch (java.util.concurrent.ExecutionException x) {
            bad++;
            System.out.println("FAILED " + e.getKey() + ": " + (x.getCause() instanceof AssertionError ? x.getCause().getMessage() : x.getCause()));
        }
        System.out.println(bad == 0 ? "self-check ok (java " + JAVA + ", " + all.size() + " cases)" : bad + " of " + all.size() + " cases failed (java " + JAVA + ")");
        System.exit(bad == 0 ? 0 : 1);
    }

    static void same(Object got, Object want, String what) {
        if (!String.valueOf(got).equals(String.valueOf(want))) throw new AssertionError(what + "\n--- got\n" + got + "\n--- want\n" + want);
    }

    static void that(boolean ok, String what) { if (!ok) throw new AssertionError(what); }

    // --- the rules by themselves ---
    private static void rules(Path testdata) throws Exception {
        int n = 0;
        for (String[] f : rows(testdata.resolve("labels.tsv"))) { same(Agent.sqlOp(f[0]), f[1], f[0]); n++; }
        for (String[] f : rows(testdata.resolve("identity.tsv"))) {
            f = Arrays.copyOf(f, 7);
            Map<String, String> want = new TreeMap<>();
            if (f[6] != null && !f[6].isEmpty()) for (String l : f[6].split(",")) want.put(l.substring(0, l.indexOf('=')), l.substring(l.indexOf('=') + 1));
            same(Agent.identity(f[1], f[2], f[3], f[4], f[5]), want, "identity: " + f[0]);
            n++;
        }
        that(n > 60, "only " + n + " examples in " + testdata);
        // as Prioby's agent names them in CPU data (interpreter/hotspot/demangle_test.go of its profiler)
        same(Frame.name("java.lang.Object", "<init>", "()V"), "void java.lang.Object.<init>()", "name");
        same(Frame.name("java.util.zip.ZipUtils", "CENSIZ", "([BI)J"), "long java.util.zip.ZipUtils.CENSIZ(byte[], int)", "name");
        same(Frame.name("java.util.regex.Pattern$BmpCharProperty", "match", "(Ljava/util/regex/Matcher;ILjava/lang/CharSequence;)Z"),
                "boolean java.util.regex.Pattern$BmpCharProperty.match(java.util.regex.Matcher, int, java.lang.CharSequence)", "name");
        same(Frame.name("a.B", "x", "([[Ljava/lang/String;CDFSZB)[[I"), "int[][] a.B.x(java.lang.String[][], char, double, float, short, boolean, byte)", "name");
        List<Class<?>> early = new ArrayList<>(List.of(Class.forName("shop.Shop$Repo"), Class.forName("jdk.internal.net.http.HttpClientImpl")));
        for (Class<?> t : List.of(java.sql.Statement.class, java.sql.Connection.class, javax.sql.DataSource.class, java.sql.Driver.class)) early.add(Proxy.newProxyInstance(Check.class.getClassLoader(), new Class<?>[]{t}, (p, m, x) -> null).getClass());
        List<Class<?>> loaded = new ArrayList<>(early);
        loaded.addAll(List.of(String.class, Class.forName("shop.Shop"), Class.forName("[Lshop.Shop$Repo;")));
        same(new Patch(true, true, Set.of("Repo.save", "main")).early(loaded.toArray(new Class<?>[0])), early, "classes loaded before the agent that it changes");
        Patch kotlin = new Patch(true, true, Set.of("Money.of", "fetch"));
        same(kotlin.what("shop/Money$Companion", 1, "of", "(I)V", true), "call void shop.Money$Companion.of(int)", "a function of a companion object, named as in the source");
        same(kotlin.what("shop/Quotes", 1, "fetch", "(Lkotlin/coroutines/Continuation;)Ljava/lang/Object;", true), null, "a suspend function, whose every resume would count as a call");
        same(new TreeSet<>(kotlin.found), "[Money.of, fetch]", "names that some class had");
        Patch made = new Patch(false, false, Set.of("save"));
        for (int i = 0; i < Patch.COUNTED_MAX; i++) made.what("made/Repo" + i, 1, "save", "()V", true);
        same(made.what("made/Another", 1, "save", "()V", true) + ", " + made.what("made/Repo7", 1, "save", "()V", true), "null, call void made.Repo7.save()", "an app that makes classes all the time");
        Hooks.enter("call a", null, null); Hooks.exit(null, "call a");
        Hooks.enter("call a", null, null); Hooks.exit(null, "call a");
        List<List<Frame>> two = new ArrayList<>(Hooks.take().values().iterator().next().keySet());
        that(two.size() == 2 && two.get(0).get(1) == two.get(1).get(1), "two stacks share the frames they have in common");
        CompletableFuture<Integer> never = new CompletableFuture<>();
        Runnable many = () -> { for (int i = 0; i < 3 * Hooks.OPEN_MAX; i++) { Hooks.enter("call n", null, null); Hooks.exit(never, "call n"); } };
        many.run();
        int hang = never.getNumberOfDependents();
        that(hang >= Hooks.OPEN_MAX && hang < 2 * Hooks.OPEN_MAX, hang + " calls hang on a future that each of them gave back");
        never.complete(1);
        many.run();
        long ended = 0;
        for (long[] v : Hooks.take().get(Hooks.SERIES.get("call n")).values()) ended += v[1];
        that(ended > hang + Hooks.OPEN_MAX, "when it has ended after all, they are counted, and new ones again: " + ended + " after " + hang);
        for (long v : new long[]{0, 1, 127, 128, 300, 1L << 40, Long.MAX_VALUE}) {
            ByteArrayOutputStream o = new ByteArrayOutputStream();
            Agent.varint(v, o);
            same(varint(ByteBuffer.wrap(o.toByteArray())), v, "varint");
        }
        same(Agent.json("a\"b\\c\n\u00e9"), "\"a\\\"b\\\\c\\u000a\u00e9\"", "json");
        String[][] addresses = {{"parca:7070/", "http://parca:7070", null}, {" https://my_parca/x/ ", "https://my_parca/x", null}, {"http://me:s%2Fc+r%40t@[::1]:7070", "http://[::1]:7070", "me:s/c+r@t"},
            {"HTTP://token@parca", "http://parca", "token:"}, {"http://a:b@c/d@e:7070", null, null}, {"http://parca:99999", null, null}, {"ftp://parca", null, null}, {"par ca", null, null}};
        for (String[] w : addresses) {
            Agent.Address got = Agent.Address.of(w[0]);
            same(got, w[1], "address " + w[0]);
            if (got != null) same(got.login, w[2], "login of " + w[0]);
        }
    }

    /** The rows of a table in sdk/testdata, with \\ \n \t undone. */
    private static List<String[]> rows(Path file) throws IOException {
        List<String[]> out = new ArrayList<>();
        for (String l : Files.readAllLines(file)) if (!l.isEmpty() && !l.startsWith("# "))
            out.add(Arrays.stream(l.split("\t", -1)).map(f -> f.replace("\\\\", "\0").replace("\\n", "\n").replace("\\t", "\t").replace('\0', '\\')).toArray(String[]::new));
        return out;
    }

    // --- the stand-in for Parca: http://127.0.0.1:port/<case>/api/profiles/writeraw ---
    private static final Pattern SERIES = Pattern.compile("\\{\"labels\":\\{\"labels\":\\[(.*?)]},\"samples\":\\[\\{\"rawProfile\":\"([^\"]*)\"}]}"), LABEL = Pattern.compile("\\{\"name\":\"([^\"]*)\",\"value\":\"((?:[^\"\\\\]|\\\\.)*)\"}");

    private static void parca(HttpExchange x) throws IOException {
        try (x) {
            String path = x.getRequestURI().getPath(), name = path.split("/")[1], auth = x.getRequestHeaders().getFirst("Authorization"), body = new String(x.getRequestBody().readAllBytes(), StandardCharsets.UTF_8);
            String to = Map.of("moved", "/moved2" + Agent.WRITE, "other", server.replace("127.0.0.1", "localhost") + "/other2" + Agent.WRITE, "login", "/login2/form?back=%2F&state=s3cret").get(name);
            if (to != null) {
                x.getResponseHeaders().set("Location", to);
                x.sendResponseHeaders(name.equals("login") ? 302 : 307, -1);
            } else if (name.equals("silent")) try { Thread.sleep(60_000); } catch (InterruptedException e) { /* over */ }
            else if (name.equals("page") || name.equals("denied")) {
                x.sendResponseHeaders(name.equals("page") ? 200 : 401, 0);
                x.getResponseBody().write("<html>\n  Please log in".getBytes(StandardCharsets.UTF_8));
            } else {
                for (Matcher m = SERIES.matcher(body); m.find(); ) {
                    Map<String, String> labels = new TreeMap<>();
                    for (Matcher l = LABEL.matcher(m.group(1)); l.find(); ) labels.put(l.group(1), l.group(2));
                    GOT.computeIfAbsent(name, k -> new CopyOnWriteArrayList<>()).add(decode(labels, Base64.getDecoder().decode(m.group(2)), auth));
                }
                x.sendResponseHeaders(200, name.equals("moved2") ? 0 : 2); // 0: in chunks
                x.getResponseBody().write("{}".getBytes(StandardCharsets.UTF_8));
            }
        }
    }

    private static Series decode(Map<String, String> labels, byte[] gz, String auth) throws IOException {
        List<String> strings = new ArrayList<>();
        Map<Long, Map<Integer, Object>> functions = new HashMap<>(), places = new HashMap<>();
        List<Map<Integer, Object>> raw = new ArrayList<>();
        long[] nanos = new long[11];
        fields(new GZIPInputStream(new ByteArrayInputStream(gz)).readAllBytes(), (no, v) -> {
            if (no == 2) raw.add(map(v));
            else if (no == 4) places.put((Long) map(v).get(1), map(map(v).get(4)));
            else if (no == 5) functions.put((Long) map(v).get(1), map(v));
            else if (no == 6) strings.add(new String((byte[]) v, StandardCharsets.UTF_8));
            else if (no == 9 || no == 10) nanos[no] = (Long) v; // when the profile begins, and how long it is
        });
        List<Sample> samples = new ArrayList<>();
        for (Map<Integer, Object> s : raw) {
            List<String> stack = new ArrayList<>();
            for (long id : numbers(s.get(1))) {
                Map<Integer, Object> line = places.get(id), f = functions.get(line.get(1));
                stack.add(strings.get(((Long) f.get(2)).intValue()) + " " + strings.get(((Long) f.getOrDefault(4, 0L)).intValue()) + ":" + line.getOrDefault(2, 0L));
            }
            samples.add(new Sample(stack, numbers(s.get(2))));
        }
        return new Series(labels, samples, nanos[9] / 1_000_000, (nanos[9] + nanos[10]) / 1_000_000, auth);
    }

    private static void fields(byte[] b, BiConsumer<Integer, Object> each) {
        for (ByteBuffer in = ByteBuffer.wrap(b); in.hasRemaining(); ) {
            long key = varint(in);
            Object v = varint(in);
            if ((key & 7) == 2) in.get((byte[]) (v = new byte[((Long) v).intValue()]));
            each.accept((int) (key >> 3), v);
        }
    }

    private static Map<Integer, Object> map(Object message) {
        Map<Integer, Object> m = new HashMap<>();
        fields((byte[]) message, m::put);
        return m;
    }

    private static List<Long> numbers(Object packed) {
        List<Long> all = new ArrayList<>();
        for (ByteBuffer in = ByteBuffer.wrap((byte[]) packed); in.hasRemaining(); ) all.add(varint(in));
        return all;
    }

    private static long varint(ByteBuffer in) {
        long n = 0;
        for (int s = 0; ; s += 7) {
            byte b = in.get();
            n |= (b & 127L) << s;
            if (b >= 0) return n;
        }
    }

    // --- an app in a JVM of its own ---
    /** env: "PRIOBY_X=value" on top of the defaults; until: what to wait for, at most 100 s; app: the command of Shop and, before it, options of java. */
    private static Run run(String name, List<String> env, Predicate<Run> until, String... app) throws Exception {
        List<String> cmd = new ArrayList<>(List.of(BIN.resolve("java").toString(), "-Xmx96m"));
        int options = 0;
        while (app[options].startsWith("-")) cmd.add(app[options++]);
        if (!env.contains("PRIOBY_SDK_ENABLED=off")) cmd.add("-javaagent:" + agent);
        cmd.addAll(List.of("-cp", Path.of(Check.class.getProtectionDomain().getCodeSource().getLocation().toURI()).toString(), app[options].equals("hello") ? "shop.Hello" : "shop.Shop"));
        cmd.addAll(Arrays.asList(app).subList(options, app.length));
        ProcessBuilder b = new ProcessBuilder(cmd);
        b.environment().keySet().removeIf(k -> k.startsWith("PRIOBY_") || k.startsWith("JAVA_") || k.startsWith("JDK_"));
        for (List<String> all : List.of(List.of("PRIOBY_SDK_ENABLED=1", "PRIOBY_SERVER=" + server + "/" + name, "PRIOBY_FLUSH=0.5", "PRIOBY_MEMORY=0", "PRIOBY_SERVICE=shop", "PRIOBY_VERSION=1.4"), env))
            for (String e : all) if (e.endsWith("=")) b.environment().remove(e.substring(0, e.length() - 1)); else b.environment().put(e.substring(0, e.indexOf('=')), e.substring(e.indexOf('=') + 1));
        Process p = b.start();
        CompletableFuture.delayedExecutor(180, TimeUnit.SECONDS).execute(p::destroyForcibly);
        StringBuffer out = new StringBuffer(), err = new StringBuffer();
        long[] end = {0};
        Thread one = reads(p.getInputStream(), l -> { out.append(l).append('\n'); if (l.equals("main ends")) end[0] = System.nanoTime(); }), two = reads(p.getErrorStream(), l -> err.append(l).append('\n'));
        for (int i = 0; i < 2000 && p.isAlive() && !until.test(now(name, out, err, 0)); i++) Thread.sleep(50);
        p.getOutputStream().close();
        int exit = p.waitFor();
        double ending = (System.nanoTime() - end[0]) / 1e9;
        one.join();
        two.join();
        that(exit == 0 && end[0] > 0, "exit " + exit + "\n" + out + err);
        return now(name, out, err, ending);
    }

    private static Run run(String name, List<String> env, String... app) throws Exception { return run(name, env, r -> true, app); }

    private static Run now(String name, StringBuffer out, StringBuffer err, double ending) {
        List<Series> got = new ArrayList<>(GOT.getOrDefault(name, List.of()));
        got.addAll(GOT.getOrDefault(name + "2", List.of()));
        return new Run(out.toString(), err.toString().lines().filter(l -> l.startsWith("prioby: ")).map(l -> l.replace(server, "SERVER")).collect(Collectors.toList()), ending, got);
    }

    private static Thread reads(InputStream in, Consumer<String> line) {
        Thread t = new Thread(() -> {
            try (BufferedReader r = new BufferedReader(new InputStreamReader(in, StandardCharsets.UTF_8))) { for (String l; (l = r.readLine()) != null; ) line.accept(l); } catch (IOException e) { line.accept(e.toString()); }
        });
        t.start();
        return t;
    }

    /** Until the SDK has said something after its startup line. */
    private static boolean spoke(Run r) { return r.said.size() > 1; }

    private static Predicate<Run> got(String table) { return r -> lines(table(r, 1)).equals(table); }

    private static long sum(Run r) { return table(r, 1).values().stream().mapToLong(Long::longValue).sum(); }

    /** The startup line of the SDK. */
    private static String on(String name, String hooks, String memory) { return "prioby: sdk " + Agent.VERSION + " on, sending to SERVER/" + name + "; hooks: " + hooks + "; memory: " + memory; }

    private static final String HOOKS = "HttpClient, JDBC", OFF = "off (PRIOBY_MEMORY=0)";

    /** What the SDK said after its startup line. */
    private static String later(Run r) { return String.join("\n", r.said.subList(1, r.said.size())); }

    /** The first of the app's functions on a stack. */
    private static String own(Sample s) { return s.stack.stream().filter(f -> f.contains(" shop.")).findFirst().orElse("nobody"); }

    /** Calls (or bytes) by series and by the first of the app's functions, sorted. */
    private static Map<String, Long> table(Run r, int value) {
        Map<String, Long> t = new TreeMap<>();
        for (Series s : r.got) for (Sample x : s.samples)
            t.merge(String.join(" ", s.labels.get("__name__").substring(7), s.labels.getOrDefault("kind", "-"), s.labels.getOrDefault("operation", "-")) + " | " + own(x).replaceAll(" Shop.java:.*", ""), x.values.get(value), Long::sum);
        return t;
    }

    private static String lines(Map<String, Long> t) { return t.entrySet().stream().map(e -> e.getKey() + " " + e.getValue()).collect(Collectors.joining("\n")); }

    private static final String LOAD = """
            async db SELECT customers | void shop.Shop.loadOrders(java.sql.Connection) 1
            async db SELECT orders | void shop.Shop.loadOrders(java.sql.Connection) 3""";

    private static Map<String, Case> cases() {
        Map<String, Case> c = new LinkedHashMap<>();
        c.put("look", name -> {
            List<String> count = List.of("PRIOBY_COUNT=all,dense,sparse,loops,caught,built,locked,wide,nothing", "PRIOBY_MEMORY=1");
            Run on = run(name, count, r -> sum(r) > 50, "look"), off = run(name, List.of("PRIOBY_SDK_ENABLED=off"), "look");
            same(on.out, off.out, "the app sees another class, exception or setting with the agent");
            that(off.out.contains("Asia/Tokyo") && off.out.contains("Transactional") && off.out.contains("at shop.Shop$Orders.execute(Shop.java:"), "the check itself is broken: " + off.out);
            same(table(on, 1).entrySet().stream().filter(e -> e.getKey().contains("Shapes")).mapToLong(Map.Entry::getValue).sum(), 1 + 7 * 7 + 1, "calls of the methods in Shapes: " + lines(table(on, 1)));
        });
        String all = """
            async db - | void shop.Shop.place(java.sql.Connection) 1
            async db BROKEN | void shop.Shop.place(java.sql.Connection) 1
            async db COMMIT | void shop.Shop.place(java.sql.Connection) 1
            async db INSERT orders | void shop.Shop.place(java.sql.Connection) 1
            async db ROLLBACK | void shop.Shop.place(java.sql.Connection) 1
            """ + LOAD + """

            async db SET | void shop.Shop.place(java.sql.Connection) 2
            async db UPDATE stock | void shop.Shop.place(java.sql.Connection) 2
            async db getConnection | void shop.Shop.connect() 4
            async http - | java.util.concurrent.CompletableFuture[] shop.Shop.fetchQuotes(java.net.http.HttpClient, java.net.http.HttpRequest) 3
            async http - | void shop.Shop.fetchOne(java.net.http.HttpClient, java.net.http.HttpRequest)\s""" + (JAVA >= 21 ? 8 : 3) + """

            calls - - | double shop.Shop$Repo.save(long, double, java.lang.String[]) 2
            calls - - | int shop.Shop.priced(int) 1000
            calls - - | java.util.concurrent.CompletableFuture shop.Shop.quote() 1
            calls - - | java.util.concurrent.CompletionStage shop.Shop.stage() 1
            calls - - | long shop.Shop.factorial(int) 5
            calls - - | void shop.Shop.fails() 2""";
        String[] names = {"PRIOBY_COUNT=priced, Repo.save,,shop.Shop.fails,quote,stage,factorial,nothere,Shop.not_here,2 bad!"};
        for (String how : List.of("calls", "closed")) c.put(how, name -> {
            Run r = run(name, List.of(names), got(all), how);
            same(lines(table(r, 1)), all, "calls");
            same(String.join("\n", r.said), "prioby: PRIOBY_COUNT: 2 bad! is not a method name: write save, Repo.save or com.shop.Repo.save\n"
                    + on(name, HOOKS + ", count Repo.save Shop.not_here factorial nothere priced quote shop.Shop.fails stage", OFF) + "\nprioby: PRIOBY_COUNT: no class loaded so far has Shop.not_here, nothere", "what the SDK says");
            Map<String, Long> ns = table(r, 0);
            for (Map.Entry<String, Integer> least : Map.of("getConnection", 40, "SELECT orders", 30, "fetchQuotes", 90, "fetchOne", 60, "quote", 50).entrySet()) {
                long ms = ns.entrySet().stream().filter(e -> e.getKey().contains(least.getKey())).mapToLong(Map.Entry::getValue).sum() / 1_000_000;
                that(ms >= least.getValue() && ms < 20_000, least + " ms at least, got " + ms);
            }
            for (Series s : r.got) {
                Map<String, String> l = s.labels;
                that("shop".equals(l.get("service")) && "1.4".equals(l.get("version")) && Agent.VERSION.equals(l.get("sdk_version")) && "java".equals(l.get("comm")) && l.get("pid").matches("\\d+"), "labels: " + l);
                if (Files.exists(Path.of("/.dockerenv"))) that(l.getOrDefault("container_id", "").matches("[0-9a-f]{64}"), "no container id: " + l);
                for (Sample x : s.samples) that(own(x).matches(".* Shop\\.java:[1-9]\\d*"), "file and line: " + x.stack);
            }
        });
        c.put("tables", name -> {
            Run r = run(name, List.of(), x -> sum(x) >= 60, "tables");
            Map<String, Long> t = table(r, 1);
            that(t.size() == 51 && t.entrySet().stream().anyMatch(e -> e.getKey().startsWith("async db other | ") && e.getValue() == 10), "50 operations and other: " + lines(t));
        });
        c.put("burst", name -> {
            Run r = run(name, List.of(), x -> sum(x) >= 60_080, "burst");
            Map<String, Long> t = table(r, 1);
            long[] of = Stream.of("early", "often", "").mapToLong(f -> t.entrySet().stream().filter(e -> e.getKey().contains("Shop." + f)).mapToLong(Map.Entry::getValue).sum()).toArray();
            that(of[2] == 60_080 && of[1] > 30_000 && of[1] < 50_000 && of[0] > 40 && of[0] < 1000, "60,080 calls, 80 from early, about 40,000 from often: " + lines(t));
        });
        // a job that ends at once, and servers that do not take its data
        c.put("job", name -> {
            Run r = run(name, List.of("PRIOBY_TOKEN= tok-s3cret\n", "PRIOBY_FLUSH=600"), "loadOrders");
            same(lines(table(r, 1)) + later(r) + r.got.get(0).auth, LOAD + "Bearer tok-s3cret", "a job that ends at once");
            that(r.ending < 3.5, "ended after " + r.ending + " s");
        });
        c.put("silent", name -> {
            Run r = run(name, List.of("PRIOBY_FLUSH=600"), "loadOrders");
            same(later(r), "prioby: writeraw: no answer from SERVER/silent in 2 s", "a server that does not answer");
            that(r.ending < 5, "ended after " + r.ending + " s");
        });
        c.put("moved", name -> {
            Run r = run(name, List.of("PRIOBY_TOKEN=tok-s3cret"), got(LOAD), "loadOrders");
            same(lines(table(r, 1)) + later(r) + r.got.get(0).auth, LOAD + "Bearer tok-s3cret", "a redirect on the same host");
        });
        c.put("other", name -> {
            Run r = run(name, List.of("PRIOBY_SERVER=" + server.replace("//", "//me:s3cret@") + "/other"), got(LOAD), "loadOrders");
            same(lines(table(r, 1)) + String.join("\n", r.said) + r.got.get(0).auth, LOAD + on(name, HOOKS, OFF) + null, "a redirect to another host, which must not get the login");
        });
        for (String[] w : new String[][]{{"login", "302 SERVER/login moved to SERVER/login2/form: set PRIOBY_SERVER to the new address"},
            {"page", "SERVER/page is not Parca: it answered 200, but not in JSON (a login page, another port?): nothing stored"}, {"denied", "401 from SERVER/denied (is PRIOBY_TOKEN right?): <html> Please log in"}})
            c.put(w[0], name -> same(later(run(name, List.of("PRIOBY_TOKEN=tok-s3cret"), Check::spoke, "loadOrders")), "prioby: writeraw: " + w[1], "the answer"));
        c.put("nobody", name -> {
            same(run(name, List.of("PRIOBY_SERVER=127.0.0.1:1/"), Check::spoke, "loadOrders").said, List.of(on(name, HOOKS, OFF).replace("SERVER/nobody", "http://127.0.0.1:1"), "prioby: writeraw: http://127.0.0.1:1: java.net.ConnectException: Connection refused"), "no server");
            same(later(run(name, List.of("PRIOBY_SERVER=http://no-host.invalid:7070"), Check::spoke, "loadOrders")), "prioby: writeraw: no host no-host.invalid (PRIOBY_SERVER is http://no-host.invalid:7070)", "no host");
            String http = server.replace("http:", "https:");
            same(later(run(name, List.of("PRIOBY_SERVER=" + http), Check::spoke, "loadOrders")), "prioby: writeraw: " + http + ": the TLS handshake failed (a server without TLS has an http:// address)", "https to a server without TLS");
        });
        c.put("tls", name -> {
            Run r = run(name, List.of("PRIOBY_SERVER=" + tls + "/tls", "PRIOBY_FLUSH=0.5s"), x -> sum(x) > 0, "later", tls + "/any", store);
            same(later(r), "prioby: writeraw: " + tls + "/tls: this Java does not trust its certificate: add its CA to the trust store (-Djavax.net.ssl.trustStore and trustStorePassword)", "an untrusted certificate");
            same(r.out + lines(table(r, 1)), "own request: 200\nmain ends\nasync db DELETE carts | void shop.Shop.often(java.sql.Statement) 1", "the app's own trust store, set after the SDK's first upload");
        });
        // settings
        c.put("settings", name -> {
            same(run(name, List.of("PRIOBY_SDK_ENABLED=0"), "hello").said, List.of(), "off");
            same(run(name, List.of("PRIOBY_SDK_ENABLED="), "hello").said, List.of("prioby: the SDK is loaded but off: PRIOBY_SDK_ENABLED=1 turns it on"), "not set");
            same(run(name, List.of("PRIOBY_SERVER=http://me:s3cret/x@parca:7070"), "loadOrders").said, List.of("prioby: not started: PRIOBY_SERVER is not an address like http://parca:7070 (in a password, / is written %2F and @ is %40)"), "server");
            same(run(name, List.of("PRIOBY_TOKEN=tok\ns3cret"), "loadOrders").said, List.of("prioby: not started: PRIOBY_TOKEN has a character no HTTP header can carry"), "token");
            same(run(name, List.of("PRIOBY_FLUSH=x", "PRIOBY_MEMORY="), "hello").said, List.of("prioby: PRIOBY_FLUSH=x is not seconds between 0 and 86400: using 10", on(name, HOOKS, "on")), "flush");
            that(GOT.get(name) == null, "sent without being asked");
        });
        c.put("modules", name -> { // a small Java, made with jlink, say
            same(run(name, List.of("PRIOBY_MEMORY="), "--limit-modules=java.base,java.instrument", "hello").said, List.of(on(name, "none", "off (this Java has no jdk.jfr module)")), "without any module");
            Run r = run(name, List.of("PRIOBY_MEMORY="), got(LOAD), "--limit-modules=java.instrument,java.sql,java.net.http,jdk.httpserver", "loadOrders");
            same(r.said + lines(table(r, 1)), List.of(on(name, HOOKS, "off (this Java has no jdk.jfr module)")) + LOAD, "without Flight Recorder");
        });
        c.put("twice", name -> {
            Run r = run(name, List.of(names[0].substring(0, names[0].indexOf(",nothere"))), got(all), "-javaagent:" + agent, "calls");
            same(lines(table(r, 1)) + r.said.get(1), all + "prioby: -javaagent names this SDK twice: once is enough", "the agent loaded twice");
        });
        if (JAVA >= 25) c.put("cache", name -> { // the app's classes come from an AOT cache, loaded before any agent runs
            String cache = Path.of(store).resolveSibling("app.aot").toString(), count = "PRIOBY_COUNT=Shop.priced,Repo.save,shop.Shop.fails,Shop.quote,Shop.stage,factorial";
            same(run(name, List.of(count), "-XX:AOTCacheOutput=" + cache, "calls").said, List.of("prioby: off in this run, which makes an AOT cache; on when the app runs with that cache"), "the run that makes the cache");
            Run r = run(name, List.of(count), got(all), "-XX:AOTCache=" + cache, "-XX:AOTMode=on", "calls");
            same(lines(table(r, 1)) + r.said.get(0), all + "prioby: PRIOBY_COUNT: write Repo.factorial, not factorial: of the classes in the AOT cache, only named ones are searched", "calls in classes from the cache");
        });
        // memory
        c.put("memory", name -> {
            Run r = run(name, List.of("PRIOBY_MEMORY=1", "PRIOBY_FLUSH=1"), x -> x.got.size() > 6, "memory");
            TreeMap<Long, Long> sofar = new TreeMap<>(Map.of(0L, 0L)); // the app's own count
            r.out.lines().filter(l -> l.matches("\\d+ \\d+")).forEach(l -> sofar.put(Long.parseLong(l.split(" ")[0]), Long.parseLong(l.split(" ")[1])));
            long bytes = 0, real = 0;
            StringBuilder windows = new StringBuilder();
            for (Series s : r.got) {
                long n = s.samples.stream().filter(x -> own(x).startsWith("void shop.Shop.fill() shop.Shop:")).mapToLong(x -> x.values.get(0)).sum(), is = sofar.floorEntry(s.to).getValue() - sofar.floorEntry(s.from).getValue();
                windows.append('\n').append(s.to - s.from).append(" ms: ").append(n).append(" of ").append(is);
                bytes += n;
                real += is;
            }
            that(real > 50_000_000 && Math.abs((double) bytes / real - 1) < 0.15, "bytes that fill() allocated, the SDK's count and the app's own: " + windows + "\n" + later(r));
        });
        c.put("own", name -> {
            Run r = run(name, List.of("PRIOBY_MEMORY=1"), x -> x.said.size() > 2, "own");
            same(r.out, "own recording: few parks, samples: true\nmain ends\n", "the app's own recording");
            same(later(r), "prioby: memory: paused while the app runs a JFR recording of its own\nprioby: memory: on again", "what the SDK says");
        });
        c.put("full", name -> { // build.sh gives a temp folder of 1 MB, which ends a JVM that lets JFR write to it
            Path small = Path.of("/small");
            String folder = Files.isDirectory(small) ? small.toString() : "/not/there";
            Run r = run(name, List.of("PRIOBY_MEMORY=1"), Check::spoke, "-Djava.io.tmpdir=" + folder, "loadOrders");
            same(later(r), "prioby: memory: paused: the temp folder " + folder + " must be writable and have 32 MB free", "a full temp folder");
        });
        return c;
    }
}
