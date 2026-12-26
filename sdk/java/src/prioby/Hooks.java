package prioby;

import java.lang.ref.ReferenceQueue;
import java.lang.ref.WeakReference;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashMap;
import java.util.Iterator;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ThreadLocalRandom;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.LongAdder;
import java.util.function.BiConsumer;
import java.util.function.BiFunction;
import java.util.function.Consumer;
import java.util.function.Function;
import java.util.stream.Stream;

/**
 * What a changed method calls ({@link Patch}). Every call is timed and counted; its stack is taken to a budget
 * (docs/sdk/spec.md, section 6). Never throws into the app and waits for nothing.
 */
public final class Hooks {
    static final int BUDGET = 100; // stacks a second, all series together
    static final int STACKS_MAX = 2000; // different stacks kept between two uploads
    static final int DEPTH = 200;
    static final int OPS_MAX = 50; // operation labels per process (cardinality)
    static final int SQL_MAX = 1000; // statements whose label is kept, none longer than that
    static final int OPEN_MAX = 100_000; // calls of a method whose futures are waited for: 10 MB

    static final Map<String, Series> SERIES = new ConcurrentHashMap<>(); // "db SELECT orders", "http " or "call <function>"
    private static final Map<String, Series> SQL = new ConcurrentHashMap<>(); // a statement's text -> its series
    private static final Map<Object, Series> PREPARED = new ConcurrentHashMap<>(); // Weak statement -> the series of its text
    private static final ReferenceQueue<Object> GONE = new ReferenceQueue<>();
    private static final AtomicInteger kept = new AtomicInteger(), taken = new AtomicInteger(); // different stacks since the last upload; stacks of this second
    private static final AtomicBoolean sharing = new AtomicBoolean();
    private static volatile long second = System.nanoTime(); // when this second began
    private static int operations; // under SQL

    private Hooks() { }

    /** The calls a thread is in. */
    private static final class Calls {
        Call io, counted, prepare;
        int nested; // hooked calls inside io: a pool's or a driver's own, counted once, as the app's
    }

    private static final ThreadLocal<Calls> CALLS = new ThreadLocal<Calls>() {
        @Override protected Calls initialValue() { return new Calls(); }
    };

    /** A call that has begun; also what its CompletableFuture tells when it is done. */
    private static final class Call implements BiConsumer<Object, Object> {
        final Call outer;
        final Series series;
        List<Frame> stack; // null: not taken
        double weight; // how many calls the stack stands for
        long start;

        Call(Call outer, Series series) {
            this.outer = outer;
            this.series = series;
        }

        @Override public void accept(Object result, Object failure) { series.add(stack, weight, System.nanoTime() - start); }
    }

    /** Before the first instruction of a changed method. self and arg: the Statement and its SQL, or null. */
    public static void enter(String what, Object self, Object arg) {
        try {
            Calls c = CALLS.get();
            char kind = what.charAt(0); // see Patch.what
            if (kind == 'c') { c.counted = begin(c.counted, counted(what)); return; }
            if (kind == 'p') { c.prepare = new Call(c.prepare, arg == null ? null : sql((String) arg)); return; }
            if (c.io != null) { c.nested++; return; }
            Series s;
            if (kind == 'h') s = series("http", "");
            else if (kind == 'e') {
                if (!(self instanceof java.sql.Statement)) return; // some other class's execute()
                s = arg == null ? prepared(self) : sql((String) arg);
            } else {
                if (kind == 'g' ? !(self instanceof javax.sql.DataSource || self instanceof java.sql.Driver) : !(self instanceof java.sql.Connection)) return;
                s = operation(what);
            }
            c.io = begin(null, s);
        } catch (Throwable t) { Agent.warn("hooks", what + ": " + t); }
    }

    /** Before a changed method returns its result (null: none, or a number) or throws it. A future is timed until it is done. */
    public static void exit(Object result, String what) {
        long now = System.nanoTime();
        try {
            Calls c = CALLS.get();
            Call k;
            char kind = what.charAt(0);
            if (kind == 'c') {
                k = c.counted;
                if (k == null) return;
                c.counted = k.outer;
            } else if (kind == 'p') {
                k = c.prepare;
                if (k == null) return;
                c.prepare = k.outer;
                if (result instanceof java.sql.Statement && k.series != null) prepared(result, k.series);
                return;
            } else {
                if (c.nested > 0) { c.nested--; return; }
                k = c.io;
                if (k == null) return;
                c.io = null;
                if (kind == 'g' && result == null) return; // another driver's URL: DriverManager asks them all
            }
            if (!(result instanceof CompletableFuture)) k.series.add(k.stack, k.weight, now - k.start);
            else if (k.series.room(k.stack != null)) ((CompletableFuture<?>) result).whenComplete(k); // now, when it is done. Not isDone(): that of a minimalCompletionStage() throws
        } catch (Throwable t) { Agent.warn("hooks", what + ": " + t); }
    }

    /** enter and exit for a class that cannot see this one (Patch.hook). */
    @SuppressWarnings("overloads") // nobody calls andThen
    public static final class In implements BiFunction<Object, Object, Object>, Consumer<Object> {
        private String what;
        private Object self;
        @Override public Object apply(Object what, Object self) { this.what = (String) what; this.self = self; return this; }
        @Override public void accept(Object arg) { enter(what, self, arg); }
    }

    public static final class Out implements BiConsumer<Object, Object> {
        @Override public void accept(Object result, Object what) { exit(result, (String) what); }
    }

    private static Call begin(Call outer, Series s) {
        Call k = new Call(outer, s);
        s.begun.increment();
        long now = System.nanoTime();
        if (now - second >= 1_000_000_000L) share(now);
        double chance = s.chance;
        if (chance >= 1 || ThreadLocalRandom.current().nextDouble() < chance) {
            int n = taken.incrementAndGet();
            if (n >= BUDGET && n % 25 == 0) share(now);
            k.weight = 1 / chance;
            k.stack = stack(s.kind.equals("http"));
            now = System.nanoTime();
        }
        k.start = now;
        return k;
    }

    /**
     * Gives each series its chance to have a stack taken: BUDGET a second in all, by the calls of the last second. A series
     * with few calls keeps all its stacks, the busy ones get the same number each. Also when this second's budget is used up
     * (a burst): then by its calls so far, and a quarter of that.
     */
    static void share(long now) {
        if (!sharing.compareAndSet(false, true)) return;
        try {
            double seconds = (now - second) / 1e9;
            boolean next = seconds >= 1;
            Series[] all = SERIES.values().toArray(new Series[0]);
            double[] rates = new double[all.length], sorted;
            for (int i = 0; i < all.length; i++) {
                long begun = all[i].begun.sum();
                rates[i] = (begun - all[i].before) / (next ? seconds : 1);
                if (next) all[i].before = begun;
            }
            Arrays.sort(sorted = rates.clone());
            double left = BUDGET, level = Double.MAX_VALUE;
            for (int i = 0; i < sorted.length; i++) {
                double each = left / (sorted.length - i);
                if (sorted[i] > each) { level = each; break; }
                left -= sorted[i];
            }
            for (int i = 0; i < all.length; i++) all[i].chance = rates[i] <= level ? 1 : level / rates[i] / (next ? 1 : 4);
            if (next) {
                taken.set(0);
                second = now;
            }
        } finally { sharing.set(false); }
    }

    /** The series of a kind and operation, or of a counted function. */
    static final class Series {
        final String kind, operation;
        final LongAdder begun = new LongAdder(), calls = new LongAdder(), time = new LongAdder(), left = new LongAdder(); // since the start: calls begun, ended, and their ns; left out by room()
        private volatile boolean full; // room() said no
        private boolean said;
        volatile double chance = 1; // to have a call's stack taken
        long before; // begun when this second began (share)
        private long sentCalls, sentTime;
        private Map<List<Frame>, double[]> stacks = new HashMap<>(); // since the last upload: {ns, calls} they stand for

        Series(String kind, String operation) {
            this.kind = kind;
            this.operation = operation;
        }

        /** For one more future to wait for. A method can give every caller the same one, which never ends: each call would add 100 bytes to it. */
        boolean room(boolean look) { // look: at a call whose stack was taken, as the sums cost up to 0.3 us when many threads call
            boolean no = look ? full = begun.sum() - calls.sum() - left.sum() > OPEN_MAX : full;
            if (!no) return true;
            left.increment();
            if (!said) System.err.println("prioby: " + OPEN_MAX + " calls of " + (operation.isEmpty() ? kind : operation) + " have not ended: more of them are not counted until some have");
            said = true;
            return false;
        }

        void add(List<Frame> stack, double weight, long ns) {
            if (stack == null) {
                calls.increment();
                time.add(ns);
                return;
            }
            synchronized (this) { // a call and its stack go into the same upload
                calls.increment();
                time.add(ns);
                double[] v = stacks.get(stack);
                if (v == null) {
                    if (kept.incrementAndGet() > STACKS_MAX) return; // its time is shared out over the others
                    stacks.put(stack, v = new double[2]);
                }
                v[0] += ns * weight;
                v[1] += weight;
            }
        }

        /** The stacks with {ns, calls} since the last time: the exact totals, shared out by what each stack stands for. */
        synchronized Map<List<Frame>, long[]> take() {
            long n = calls.sum() - sentCalls, ns = time.sum() - sentTime;
            Map<List<Frame>, double[]> got = stacks;
            Map<List<Frame>, long[]> out = new HashMap<>();
            if (n == 0) return out;
            sentCalls += n;
            sentTime += ns;
            stacks = new HashMap<>();
            if (got.isEmpty()) {
                out.put(List.of(kind.equals("call") ? new Frame(operation, "", 0) : Frame.NOT_UNWOUND), new long[]{ns, n});
                return out;
            }
            double allTime = 0, allCalls = 0, seenTime = 0, seenCalls = 0;
            for (double[] v : got.values()) { allTime += v[0]; allCalls += v[1]; }
            long givenTime = 0, givenCalls = 0;
            int left = got.size();
            for (Map.Entry<List<Frame>, double[]> e : got.entrySet()) { // the running sum is rounded, so that the parts add up to the total
                seenTime += e.getValue()[0];
                seenCalls += e.getValue()[1];
                boolean last = --left == 0;
                long t = (last ? ns : Math.round(ns * (seenTime / Math.max(1, allTime)))) - givenTime, c = (last ? n : Math.round(n * (seenCalls / allCalls))) - givenCalls;
                givenTime += t;
                givenCalls += c;
                if (t > 0 || c > 0) out.put(e.getKey(), new long[]{t, c});
            }
            return out;
        }
    }

    /** Each series that had calls since the last time, with its stacks. */
    static Map<Series, Map<List<Frame>, long[]>> take() {
        Map<Series, Map<List<Frame>, long[]>> out = new HashMap<>();
        kept.set(0);
        for (Series s : SERIES.values()) {
            Map<List<Frame>, long[]> stacks = s.take();
            if (!stacks.isEmpty()) out.put(s, stacks);
        }
        return out;
    }

    private static Series series(String kind, String operation) {
        String key = kind + ' ' + operation;
        Series s = SERIES.get(key);
        if (s != null) return s;
        Series made = new Series(kind, operation), other = SERIES.putIfAbsent(key, made);
        return other == null ? made : other;
    }

    private static Series counted(String what) {
        Series s = SERIES.get(what);
        return s != null ? s : series("call", what.substring(Patch.CALL.length()));
    }

    static Series sql(String text) {
        Series s = SQL.get(text);
        if (s != null) return s;
        s = operation(Agent.sqlOp(text));
        if (text.length() <= SQL_MAX) {
            if (SQL.size() >= SQL_MAX) SQL.clear();
            SQL.put(text, s);
        }
        return s;
    }

    /** The first OPS_MAX different operations of the process get their own series, later ones "other". */
    private static Series operation(String op) {
        Series s = SERIES.get("db " + op);
        if (s != null || op.isEmpty()) return s != null ? s : series("db", op);
        synchronized (SQL) {
            if (SERIES.get("db " + op) == null && operations >= OPS_MAX) op = "other";
            else if (SERIES.get("db " + op) == null) operations++;
            return series("db", op);
        }
    }

    // --- which SQL a PreparedStatement has: by identity, as a driver's equals() and hashCode() are not ours to call ---
    private static Series prepared(Object statement) {
        Series s = PREPARED.get(new Same(statement));
        return s != null ? s : series("db", "");
    }

    private static void prepared(Object statement, Series s) {
        for (Object gone; (gone = GONE.poll()) != null; ) PREPARED.remove(gone);
        PREPARED.put(new Weak(statement), s);
    }

    private static final class Weak extends WeakReference<Object> {
        final int hash;
        Weak(Object o) { super(o, GONE); hash = System.identityHashCode(o); }
        @Override public int hashCode() { return hash; }
        @Override public boolean equals(Object o) { return this == o || o instanceof Weak && get() != null && get() == ((Weak) o).get(); }
    }

    private static final class Same {
        final Object o;
        Same(Object o) { this.o = o; }
        @Override public int hashCode() { return System.identityHashCode(o); }
        @Override public boolean equals(Object w) { return w instanceof Weak && ((Weak) w).get() == o; }
    }

    // --- stacks: leaf first, without this class and, under send, the JDK client's own frames ---
    private static final Map<Trace, List<Frame>> KNOWN = new ConcurrentHashMap<>();
    private static final Map<Frame, Frame> FRAMES = new ConcurrentHashMap<>(); // each kept once: 2,000 stacks of a Spring app share 300 frames, 28 MB of names if each had its own

    /** Walked once: a walk that names the arguments costs several times what a Throwable does, whose trace tells a known stack. */
    private static List<Frame> stack(boolean http) {
        Trace t = new Trace(new Throwable().getStackTrace());
        List<Frame> s = KNOWN.get(t);
        if (s == null) {
            s = WALKER.walk(http ? HTTP_STACK : STACK);
            if (KNOWN.size() >= STACKS_MAX) { KNOWN.clear(); FRAMES.clear(); }
            KNOWN.put(t, s);
        }
        return s;
    }

    private static final class Trace {
        final String[] names; // class and method of each frame
        final int[] lines;
        final int hash;

        Trace(StackTraceElement[] t) {
            int n = Math.min(t.length, DEPTH + 20), h = 0;
            names = new String[2 * n];
            lines = new int[n];
            for (int i = 0; i < n; i++) {
                names[2 * i] = t[i].getClassName();
                names[2 * i + 1] = t[i].getMethodName();
                lines[i] = t[i].getLineNumber();
                h = ((h * 31 + names[2 * i].hashCode()) * 31 + names[2 * i + 1].hashCode()) * 31 + lines[i];
            }
            hash = h;
        }

        @Override public int hashCode() { return hash; }
        @Override public boolean equals(Object o) { return o instanceof Trace && hash == ((Trace) o).hash && Arrays.equals(lines, ((Trace) o).lines) && Arrays.equals(names, ((Trace) o).names); }
    }

    private static final StackWalker WALKER = StackWalker.getInstance(StackWalker.Option.RETAIN_CLASS_REFERENCE); // for getDescriptor
    private static final Walk STACK = new Walk(false), HTTP_STACK = new Walk(true);

    private static final class Walk implements Function<Stream<StackWalker.StackFrame>, List<Frame>> {
        final boolean http;
        Walk(boolean http) { this.http = http; }

        @Override public List<Frame> apply(Stream<StackWalker.StackFrame> frames) {
            List<Frame> out = new ArrayList<>(64);
            for (Iterator<StackWalker.StackFrame> it = frames.iterator(); it.hasNext() && out.size() < DEPTH; ) {
                StackWalker.StackFrame f = it.next();
                if (out.isEmpty() && (f.getClassName().startsWith("prioby.Hooks") || http && f.getClassName().startsWith("jdk.internal.net.http."))) continue;
                Frame x = Frame.of(f), same = FRAMES.putIfAbsent(x, x);
                out.add(same == null ? x : same);
            }
            return out;
        }
    }
}
