package shop;

import com.sun.net.httpserver.HttpServer;
import java.io.PrintStream;
import java.lang.annotation.Retention;
import java.lang.annotation.RetentionPolicy;
import java.lang.reflect.InvocationHandler;
import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Method;
import java.lang.reflect.Proxy;
import java.net.HttpURLConnection;
import java.net.InetSocketAddress;
import java.net.URI;
import java.net.URL;
import java.net.URLClassLoader;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.file.Files;
import java.nio.file.Path;
import java.sql.Connection;
import java.sql.Driver;
import java.sql.DriverManager;
import java.sql.PreparedStatement;
import java.sql.SQLException;
import java.sql.Statement;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.locks.LockSupport;
import javax.sql.DataSource;
import jdk.jfr.Configuration;
import jdk.jfr.FlightRecorder;
import jdk.jfr.Recording;
import jdk.jfr.RecordingState;
import jdk.jfr.consumer.RecordedEvent;
import jdk.jfr.consumer.RecordingFile;

/** The app of the self-check (../prioby/Check.java), in a JVM of its own for each case. It ends when its input does: main returns, and the JVM must end by itself. */
public class Shop {
    @Retention(RetentionPolicy.RUNTIME) @interface Transactional { String value(); }

    public static void main(String[] a) throws Exception {
        if (a[0].equals("look")) look();
        else if (a[0].equals("closed")) closed();
        else if (a[0].equals("own")) own();
        else if (a[0].equals("later")) later(a[1], a[2]);
        else if (a[0].equals("memory")) {
            Thread t = new Thread(Shop::memory);
            t.setDaemon(true);
            t.start();
        }
        else Shop.class.getDeclaredMethod(a[0], Connection.class).invoke(null, connection());
        while (System.in.read() >= 0) { /* Check waits for the data */ }
        System.out.println("main ends");
    }

    // --- a database without a driver: the JDK's proxies are classes with the methods of JDBC, loaded like a driver's ---
    static <T> T fake(Class<T> type, InvocationHandler h) { return type.cast(Proxy.newProxyInstance(Shop.class.getClassLoader(), new Class<?>[]{type}, h)); }

    static Connection connection() {
        Connection[] self = new Connection[1];
        return self[0] = fake(Connection.class, (p, m, args) -> {
            if (m.getName().equals("setAutoCommit")) self[0].commit(); // as PostgreSQL's and H2's drivers do
            if (m.getName().equals("prepareStatement")) return pooled(PreparedStatement.class);
            return m.getName().equals("createStatement") ? pooled(Statement.class) : null;
        });
    }

    /** A pool's statement around the driver's: one query, not two. "broken" fails. */
    static <T extends Statement> T pooled(Class<T> type) {
        T driver = fake(type, (p, m, args) -> {
            if (args != null && args[0].equals("broken")) throw new SQLException("broken");
            Thread.sleep(m.getName().equals("executeQuery") ? 10 : 0);
            return m.getReturnType() == int.class ? (Object) 1 : m.getReturnType() == int[].class ? new int[]{1} : m.getReturnType() == boolean.class ? true : null;
        });
        return fake(type, (p, m, args) -> {
            try { return m.invoke(driver, args); } catch (InvocationTargetException e) { throw e.getCause(); }
        });
    }

    // --- known numbers of calls, each under a function of its own ---
    static void loadOrders(Connection c) throws SQLException {
        PreparedStatement p = c.prepareStatement("SELECT * FROM orders WHERE id = ?"), q = c.prepareStatement("/* q */ SELECT * FROM customers");
        for (int i = 0; i < 3; i++) p.executeQuery();
        q.executeQuery();
    }

    static void place(Connection c) throws SQLException {
        c.setAutoCommit(false);
        try (Statement s = c.createStatement()) {
            s.execute("INSERT INTO orders VALUES (1, 'a gift from anna')");
            s.executeUpdate("UPDATE stock SET n = n - 1");
            s.executeUpdate("UPDATE stock SET n = n - 1", new String[]{"n"});
            s.addBatch("INSERT INTO lines VALUES (1)");
            s.executeBatch();
        }
        c.commit();
        c.setAutoCommit(true);
        try { c.createStatement().execute("broken"); } catch (SQLException e) { c.rollback(); }
    }

    /** From a pool with none free, and from DriverManager, which asks both drivers: the first knows neither address, the second fails on "down". */
    static void connect() throws SQLException {
        for (int i = 0; i < 2; i++) {
            boolean knows = i == 1;
            DriverManager.registerDriver(fake(Driver.class, (p, m, args) -> {
                if (!m.getName().equals("connect") || !knows) return m.getReturnType() == int.class ? (Object) 1 : m.getReturnType() == boolean.class ? false : null;
                if (args[0].equals("down")) throw new SQLException("down");
                return connection();
            }));
        }
        DataSource pool = fake(DataSource.class, (p, m, args) -> { Thread.sleep(20); return DriverManager.getConnection("shop"); });
        pool.getConnection();
        pool.getConnection("me", "s3cret");
        DriverManager.getConnection("shop");
        try { DriverManager.getConnection("down"); } catch (SQLException e) { /* counted too */ }
    }

    static void calls(Connection c) throws Exception {
        connect();
        loadOrders(c);
        place(c);
        HttpServer srv = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        srv.setExecutor(Executors.newCachedThreadPool(r -> { Thread t = new Thread(r); t.setDaemon(true); return t; }));
        srv.createContext("/", x -> {
            LockSupport.parkNanos(30_000_000);
            x.sendResponseHeaders(200, -1);
            x.close();
        });
        srv.start();
        HttpClient client = HttpClient.newHttpClient();
        HttpRequest r = HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + srv.getAddress().getPort() + "/")).build();
        fetchOne(client, r);
        fetchOne(client, r);
        CompletableFuture.allOf(fetchQuotes(client, r)).join();
        if (Runtime.version().feature() >= 21) fetchVirtual(client, r);
        srv.stop(0);
        try { fetchOne(client, r); System.out.println("the server is stopped, but answers"); } catch (java.io.IOException e) { /* counted too */ }
        counted();
    }

    static void fetchOne(HttpClient h, HttpRequest r) throws Exception { h.send(r, HttpResponse.BodyHandlers.discarding()); }

    static CompletableFuture<?>[] fetchQuotes(HttpClient h, HttpRequest r) {
        CompletableFuture<?>[] all = new CompletableFuture<?>[3];
        for (int i = 0; i < all.length; i++) all[i] = h.sendAsync(r, HttpResponse.BodyHandlers.discarding());
        return all;
    }

    static void fetchVirtual(HttpClient h, HttpRequest r) throws Exception {
        List<Thread> all = new ArrayList<>();
        for (int i = 0; i < 5; i++) all.add((Thread) Thread.class.getMethod("startVirtualThread", Runnable.class).invoke(null, (Runnable) () -> {
            try { fetchOne(h, r); } catch (Exception e) { e.printStackTrace(); }
        }));
        for (Thread t : all) t.join();
    }

    static void counted() {
        for (int i = 0; i < 1000; i++) priced(i);
        for (int i = 0; i < 2; i++) new Repo().save(1L, 2.0, "x");
        for (int i = 0; i < 2; i++) try { fails(); } catch (IllegalStateException e) { /* counted too */ }
        quote().join();
        stage().thenAccept(x -> { });
        factorial(5);
    }

    static int priced(int cents) { return cents + cents / 5; }
    static class Repo { double save(long id, double price, String... names) { return id + price + names.length; } }
    static void fails() { throw new IllegalStateException("no stock"); }
    static java.util.concurrent.CompletionStage<Integer> stage() { return CompletableFuture.completedStage(42); }
    static CompletableFuture<Integer> quote() { return CompletableFuture.supplyAsync(() -> 42, CompletableFuture.delayedExecutor(50, TimeUnit.MILLISECONDS)); }
    static long factorial(int n) { return n < 2 ? 1 : n * factorial(n - 1); }

    /** 60 different tables: the first 50 operations have their own label. */
    static void tables(Connection c) throws SQLException { for (int i = 0; i < 60; i++) c.createStatement().execute("DELETE FROM t" + i); }

    /** 80 calls from early(), then 60,000 at once, two of three from often(). */
    static void burst(Connection c) throws SQLException {
        Statement s = fake(Statement.class, (p, m, args) -> true);
        for (int i = 0; i < 80; i++) early(s);
        for (int i = 0; i < 20_000; i++) { often(s); often(s); seldom(s); }
    }
    static void early(Statement s) throws SQLException { s.execute("DELETE FROM carts"); }
    static void often(Statement s) throws SQLException { s.execute("DELETE FROM carts"); }
    static void seldom(Statement s) throws SQLException { s.execute("DELETE FROM carts"); }

    /** The same calls in classes that cannot see the agent's, as in an application server. */
    static void closed() throws Exception {
        URL[] own = {Shop.class.getProtectionDomain().getCodeSource().getLocation()};
        Class<?> shop = new URLClassLoader(own, ClassLoader.getPlatformClassLoader()).loadClass("shop.Shop");
        Method calls = shop.getDeclaredMethod("main", String[].class);
        calls.invoke(null, (Object) new String[]{"calls"});
    }

    // --- what an agent must not change: printed, and compared with a run without it ---
    static void look() throws Exception {
        System.setProperty("user.timezone", "Asia/Tokyo");
        System.out.println(java.time.ZoneId.systemDefault());
        System.setProperty("http.keepAlive", "false");
        for (Class<?> c : List.of(Orders.class, Shapes.class, Class.forName("jdk.internal.net.http.HttpClientImpl"), connection().getClass(), pooled(PreparedStatement.class).getClass())) {
            List<String> all = new ArrayList<>();
            for (Method m : c.getDeclaredMethods()) all.add(m.toGenericString() + Arrays.toString(m.getAnnotations()) + Arrays.deepToString(m.getParameterAnnotations()) + Arrays.toString(m.getParameters()));
            all.sort(null);
            System.out.println(String.join("\n", all) + "\n" + Arrays.toString(c.getDeclaredFields()) + Arrays.toString(c.getDeclaredClasses()) + Arrays.toString(c.getInterfaces()));
        }
        for (String s : new String[]{"SELECT 1", "broken", null}) {
            try { System.out.println(new Orders().execute(s)); } catch (Exception e) {
                System.out.println(e);
                for (StackTraceElement f : e.getStackTrace()) if (f.getClassName().startsWith("shop.")) System.out.println("  at " + f);
            }
        }
        System.out.println(new Shapes().all());
    }

    /** Named like JDBC's, but the app's own: Spring reads the annotation and the throws clause of such a method. */
    static class Orders {
        @Transactional("orders") public int execute(@Deprecated String sql) throws SQLException {
            Statement s = pooled(Statement.class);
            if (sql.isEmpty()) return 0;
            return s.executeUpdate(sql);
        }
    }

    /** One method for each thing in a class file that has a position (PRIOBY_COUNT names them all). */
    static class Shapes {
        String all() {
            StringBuilder s = new StringBuilder();
            for (int i = -1; i < 6; i++) s.append(dense(i)).append(sparse(i * 1000)).append(loops(i, 2.5)).append(' ').append(caught(i)).append(' ').append(built(i > 2, i)).append(locked(i)).append(' ').append(wide(i)).append('\n');
            nothing();
            return s.toString();
        }
        static String dense(int i) { switch (i) { case 0: return "zero"; case 1: return "one"; case 2: case 3: return "some"; default: return "many"; } }
        static int sparse(int i) { switch (i) { case -1000: return 1; case 1000: return 2; case 4000: return 3; default: return 0; } }
        static double loops(long n, double d) {
            double sum = 0;
            outer:
            for (long i = 0; i < n; i++) for (int k = 0; k < 5; k++) {
                if (k == i) continue outer;
                if (sum > 1e6) break outer;
                sum += d * k;
            }
            return sum;
        }
        static String caught(int i) {
            String s = "";
            try {
                if (i > 3) throw new IllegalArgumentException("i" + i);
                s = "" + 10 / i;
            } catch (ArithmeticException | IllegalArgumentException e) { return e.getMessage(); } finally { s += "f"; }
            return s;
        }
        static StringBuilder built(boolean b, int i) { return new StringBuilder(b ? "yes" : i == 0 ? "null" : "no").append(b && i > 4 ? 'x' : 'y'); }
        final int locked(int i) { synchronized (this) { return i > 2 ? i : -i; } }
        static long wide(int i) {
            long a0 = i, a1 = 1, a2 = 2, a3 = 3, a4 = 4, a5 = 5, a6 = 6, a7 = 7, a8 = 8, a9 = 9;
            int[][] table = new int[3][4];
            Object o = table;
            for (int k = 0; k < 3; k++) table[k][k] += i << k;
            a0 += o instanceof int[][] t && t[1][1] > 0 ? a1 : a9;
            Runnable r = () -> table[0][0]++;
            r.run();
            return a0 + a2 + a3 + a4 + a5 + a6 + a7 + a8 + table[0][0];
        }
        static void nothing() { }
    }

    /** The app names its trust store after the SDK's first upload over TLS, which fails: the app's own requests must use it, and the SDK too. */
    static void later(String url, String store) throws Exception {
        PrintStream err = System.err;
        CountDownLatch said = new CountDownLatch(1);
        System.setErr(new PrintStream(err, true) {
            @Override public void println(String s) {
                super.println(s);
                said.countDown();
            }
        });
        seldom(connection().createStatement());
        said.await(90, TimeUnit.SECONDS);
        System.setProperty("javax.net.ssl.trustStore", store);
        System.setProperty("javax.net.ssl.trustStorePassword", "changeit");
        System.out.println("own request: " + ((HttpURLConnection) new URL(url).openConnection()).getResponseCode());
        often(connection().createStatement());
    }

    // --- Flight Recorder ---
    static volatile Object sink;
    static void fill() { sink = new byte[100_000]; }

    /** About 100 MB a second; prints the time (ms) and the bytes so far. */
    static void memory() {
        for (long n = 0; ; ) {
            for (int i = 0; i < 10; i++, n++) fill();
            LockSupport.parkNanos(10_000_000);
            System.out.println(System.currentTimeMillis() + " " + n * 100_016);
        }
    }

    /** The app's own recording, with JFR's default settings: it has no parks under 20 ms. */
    static void own() throws Exception {
        other();
        try (Recording r = new Recording(Configuration.getConfiguration("default"))) {
            r.start();
            for (int i = 0; i < 100; i++) LockSupport.parkNanos(5_000_000);
            Thread.sleep(3000);
            r.stop();
            Path f = Files.createTempFile("own", ".jfr");
            r.dump(f);
            int parks = 0, samples = 0;
            for (RecordedEvent e : RecordingFile.readAllEvents(f)) {
                if (e.getEventType().getName().equals("jdk.ThreadPark") && e.getThread() != null && "main".equals(e.getThread().getJavaName())) parks++;
                if (e.getEventType().getName().equals("jdk.ObjectAllocationSample")) samples++;
            }
            Files.delete(f);
            System.out.println("own recording: " + (parks < 50 ? "few" : "all") + " parks, samples: " + (samples > 0)); // on a busy machine some take longer
        }
        other();
    }

    /** Waits for a recording that is not the app's. */
    private static void other() throws InterruptedException {
        for (int i = 0; i < 900; i++, Thread.sleep(100)) for (Recording r : FlightRecorder.getFlightRecorder().getRecordings()) if (r.getState() == RecordingState.RUNNING) return;
    }
}
