package prioby;

import java.io.ByteArrayOutputStream;
import java.io.DataOutputStream;
import java.io.IOException;
import java.lang.instrument.ClassFileTransformer;
import java.nio.charset.StandardCharsets;
import java.security.ProtectionDomain;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;

/**
 * Puts two calls into a method as its class loads: {@link Hooks#enter} before the first instruction, {@link Hooks#exit}
 * before every return and when it throws. Nothing else changes: the class gets no new member and the method keeps its
 * annotations, throws clause, parameter names, line numbers and place in a stack trace, so reflection, proxies and hot
 * swap see the class the app was built with. It works on the class file itself (JVMS 4), so one jar serves Java 17 and
 * newer with no library. A class it cannot change for certain stays as it is.
 */
final class Patch implements ClassFileTransformer {
    static final String HTTP = "jdk/internal/net/http/HttpClientImpl", CALL = "call ";
    static final int COUNTED_MAX = 10_000; // methods: each has a series as long as the app runs, 0.4 KB
    private static final Set<String> EXECUTE = Set.of("execute", "executeQuery", "executeUpdate", "executeLargeUpdate", "executeBatch", "executeLargeBatch");
    private static final int STATIC = 0x8, BRIDGE = 0x40, NATIVE = 0x100, ABSTRACT = 0x400, PUBLIC = 0x1;
    private static final int ACONST_NULL = 1, LDC_W = 19, ALOAD_0 = 42, ALOAD_1 = 43, DUP = 89, SWAP = 95, IINC = 132, IFEQ = 153, JSR = 168, TABLESWITCH = 170, LOOKUPSWITCH = 171, IRETURN = 172, ARETURN = 176,
            RETURN = 177, INVOKEVIRTUAL = 182, INVOKESTATIC = 184, INVOKEINTERFACE = 185, ATHROW = 191, CHECKCAST = 192, WIDE = 196, IFNULL = 198, IFNONNULL = 199, GOTO_W = 200, JSR_W = 201;

    private final boolean http, jdbc;
    private final Set<String> count; // PRIOBY_COUNT: save, Repo.save or com.shop.Repo.save
    private final byte[][] names; // the method names looked for, as a class file holds them
    private final ClassLoader platform = ClassLoader.getPlatformClassLoader();
    private boolean full; // said that no more are counted
    final Set<String> found = ConcurrentHashMap.newKeySet(); // the names of PRIOBY_COUNT that some class had
    private final Set<String> counted = ConcurrentHashMap.newKeySet(); // what the hooks are told of each

    Patch(boolean http, boolean jdbc, Set<String> count) {
        this.http = http;
        this.jdbc = jdbc;
        this.count = count;
        Set<String> all = new java.util.HashSet<>();
        if (jdbc) { all.addAll(EXECUTE); all.addAll(Set.of("prepareStatement", "prepareCall", "commit", "rollback", "setAutoCommit", "getConnection", "connect")); }
        for (String n : count) all.add(n.substring(n.lastIndexOf('.') + 1));
        names = new byte[all.size()][];
        int i = 0;
        for (String n : all) names[i++] = n.getBytes(StandardCharsets.UTF_8);
    }

    @Override
    public byte[] transform(ClassLoader loader, String name, Class<?> redefined, ProtectionDomain pd, byte[] b) {
        try {
            if (name == null || name.startsWith("prioby/")) return null;
            boolean jdk = jdk(loader);
            if (jdk ? !http || !name.equals(HTTP) : !mentions(b)) return null;
            byte[] counted = jdk || count.isEmpty() ? b : new Edit(b, name, loader).patched(true); // a class may have both, even one method
            byte[] io = !jdk && !jdbc ? counted : new Edit(counted, name, loader).patched(false);
            return io == b ? null : io;
        } catch (Throwable t) {
            Agent.warn("hooks", name + " not changed: " + t);
            return null;
        }
    }

    private boolean jdk(ClassLoader l) { return l == null || l == platform; }

    /** Those of the loaded classes that may have a method to time. */
    Set<Class<?>> early(Class<?>[] loaded) {
        Set<Class<?>> some = new java.util.LinkedHashSet<>();
        String client = HTTP.replace('/', '.');
        for (Class<?> c : loaded) {
            String name = c.getName();
            if (jdk(c.getClassLoader()) ? http && name.equals(client)
                    : !name.startsWith("prioby.") && (counted(name) || jdbc && ofJdbc(c)))
                for (Class<?> s = c; s != null && (s == c || !jdk(s.getClassLoader())); s = s.getSuperclass()) some.add(s); // a driver's base class may have the method
        }
        return some;
    }

    private static boolean ofJdbc(Class<?> c) {
        for (Class<?> t : new Class<?>[]{java.sql.Statement.class, java.sql.Connection.class, javax.sql.DataSource.class, java.sql.Driver.class}) if (t.isAssignableFrom(c)) return true;
        return false;
    }

    /** Does PRIOBY_COUNT name a method of this class? */
    private boolean counted(String cls) {
        for (String n : count) if (n.indexOf('.') > 0 && is(cls, n.substring(0, n.lastIndexOf('.')))) return true;
        return false;
    }

    /** Repo or com.shop.Repo: also a nested class, and what is a class of its own only in the class files, Kotlin's companion object (Repo$Companion) and Scala's object (Repo$). */
    private static boolean is(String cls, String name) {
        for (String end : new String[]{name, name + "$Companion", name + "$"}) {
            int at = cls.length() - end.length();
            if (cls.endsWith(end) && (at == 0 || cls.charAt(at - 1) == '.' || cls.charAt(at - 1) == '$')) return true;
        }
        return false;
    }

    /** Has the class one of the names? Asked of every class the app loads, so nothing is made here. */
    private boolean mentions(byte[] b) {
        for (int i = 1, n = u2(b, 8), p = 10; i < n; i++) {
            if (b[p] == 1) {
                int len = u2(b, p + 1);
                for (byte[] s : names) if (s.length == len && java.util.Arrays.equals(b, p + 3, p + 3 + len, s, 0, len)) return true;
            } else if (b[p] == 5 || b[p] == 6) i++; // long and double take two places
            p += size(b, p);
        }
        return false;
    }

    /** What the hooks are told: "execute" of a Statement, "prepare", "COMMIT", "ROLLBACK" and "SET" of a Connection, "getConnection", "http", or "call " and the function; null: not timed. */
    String what(String cls, int access, String name, String desc, boolean counting) {
        if ((access & (NATIVE | ABSTRACT | BRIDGE)) != 0) return null;
        if (counting) {
            if (name.charAt(0) == '<') return null;
            String dotted = cls.replace('/', '.');
            boolean hit = false;
            for (String n : count) {
                int dot = n.lastIndexOf('.');
                if (n.substring(dot + 1).equals(name) && (dot < 0 || is(dotted, n.substring(0, dot)))) { found.add(n); hit = true; }
            }
            if (hit && desc.endsWith("Lkotlin/coroutines/Continuation;)Ljava/lang/Object;")) {
                System.err.println("prioby: PRIOBY_COUNT: " + dotted + "." + name + " is not counted: a suspend function of Kotlin returns whenever it waits, and is called again to go on");
                return null;
            }
            if (!hit) return null;
            String function = CALL + Frame.name(dotted, name, desc);
            if (counted.size() >= COUNTED_MAX && !counted.contains(function)) { // an app that makes classes all the time
                if (!full) System.err.println("prioby: PRIOBY_COUNT: " + COUNTED_MAX + " methods are counted, and no more of the classes that load from now on");
                full = true;
                return null;
            }
            counted.add(function);
            return function;
        }
        if ((access & (PUBLIC | STATIC)) != PUBLIC) return null;
        if (cls.equals(HTTP)) return name.equals("send") || name.equals("sendAsync") && desc.contains("PushPromiseHandler;)") ? "http" : null; // sendAsync(request, handler) calls that one
        boolean sql = desc.startsWith("(Ljava/lang/String;");
        if (EXECUTE.contains(name)) return sql || desc.startsWith("()") ? "execute" : null;
        if (name.equals("prepareStatement") || name.equals("prepareCall")) return sql && desc.endsWith(";") ? "prepare" : null;
        if (name.equals("commit") || name.equals("rollback")) return desc.equals("()V") || desc.equals("(Ljava/sql/Savepoint;)V") ? name.toUpperCase(java.util.Locale.ROOT) : null;
        if (name.equals("setAutoCommit")) return desc.equals("(Z)V") ? "SET" : null; // MySQL and SQL Server ask the server; PostgreSQL and H2 call their own commit(), which would count as the app's
        if (name.equals("getConnection") ? desc.startsWith("()L") || desc.startsWith("(Ljava/lang/String;Ljava/lang/String;)L") : name.equals("connect") && desc.startsWith("(Ljava/lang/String;Ljava/util/Properties;)L")) return "getConnection"; // of a DataSource: waits while its pool has none free; of a Driver, under DriverManager's
        return null;
    }

    static int u2(byte[] b, int p) { return (b[p] & 255) << 8 | b[p + 1] & 255; }
    static int s4(byte[] b, int p) { return u2(b, p) << 16 | u2(b, p + 2); }

    /** The size of the constant at p. */
    static int size(byte[] b, int p) {
        switch (b[p]) {
            case 1: return 3 + u2(b, p + 1);
            case 7: case 8: case 16: case 19: case 20: return 3;
            case 15: return 4;
            case 3: case 4: case 9: case 10: case 11: case 12: case 17: case 18: return 5;
            case 5: case 6: return 9;
            default: throw new IllegalArgumentException("constant " + b[p]);
        }
    }

    /** One class file while it is changed. */
    private final class Edit {
        final byte[] b;
        final String cls;
        final int[] at; // constant -> where it is
        final int body; // where the constants end
        final int version;
        final boolean direct; // the class can see Hooks: every loader that asks its parents. Not HttpClientImpl, OSGi or JBoss modules
        final ByteArrayOutputStream added = new ByteArrayOutputStream();
        final DataOutputStream pool = new DataOutputStream(added); // the new constants
        int constants;

        Edit(byte[] b, String cls, ClassLoader loader) {
            this.b = b;
            this.cls = cls;
            version = u2(b, 6);
            at = new int[constants = u2(b, 8)];
            int p = 10;
            for (int i = 1; i < constants; i++) {
                at[i] = p;
                if (b[p] == 5 || b[p] == 6) i++;
                p += size(b, p);
            }
            body = p;
            direct = sees(loader);
        }

        String utf(int i) { return new String(b, at[i] + 3, u2(b, at[i] + 1), StandardCharsets.UTF_8); }

        byte[] patched(boolean counting) throws IOException {
            if (!counting && !cls.equals(HTTP) && !new String(b, StandardCharsets.ISO_8859_1).contains("java/sql/")) return b; // some other execute() or commit()
            ByteArrayOutputStream rest = new ByteArrayOutputStream(b.length + 512);
            int from = body, p = body + 6; // access, this, super; then interfaces, fields and methods
            p += 2 + 2 * u2(b, p);
            for (int part = 0; part < 2; part++) {
                int n = u2(b, p);
                p += 2;
                for (; n > 0; n--) {
                    String what = null, desc = "";
                    if (part == 1) {
                        desc = utf(u2(b, p + 4));
                        what = what(cls, u2(b, p), utf(u2(b, p + 2)), desc, counting);
                    }
                    int attributes = u2(b, p + 6);
                    p += 8;
                    for (; attributes > 0; attributes--) {
                        int next = p + 6 + s4(b, p + 2);
                        byte[] code = what != null && utf(u2(b, p)).equals("Code") ? code(p, what, desc) : null;
                        if (code != null) {
                            rest.write(b, from, p - from);
                            rest.write(code);
                            from = next;
                        }
                        p = next;
                    }
                }
            }
            if (from == body) return b;
            rest.write(b, from, b.length - from);
            if (constants > 65535) throw new IOException("too many constants");
            ByteArrayOutputStream file = new ByteArrayOutputStream(b.length + 1024);
            file.write(b, 0, 8);
            file.write(constants >> 8);
            file.write(constants);
            file.write(b, 10, body - 10);
            added.writeTo(file);
            rest.writeTo(file);
            return file.toByteArray();
        }

        // --- new constants, each its index ---
        int text(String s) throws IOException { pool.writeByte(1); pool.writeUTF(s); return constants++; }
        int constant(int tag, int part) throws IOException { pool.writeByte(tag); pool.writeShort(part); return constants++; }
        int constant(int tag, int one, int two) throws IOException { pool.writeByte(tag); pool.writeShort(one); pool.writeShort(two); return constants++; }
        int type(String n) throws IOException { return constant(7, text(n)); }
        int method(int tag, String owner, String name, String desc) throws IOException { return constant(tag, type(owner), constant(12, text(name), text(desc))); }

        // --- the calls, padded to a multiple of 4 bytes, so that no switch behind them needs another padding ---
        byte[] enter(String what, int self, int arg) throws IOException {
            ByteArrayOutputStream c = new ByteArrayOutputStream();
            if (direct) {
                op(c, LDC_W, constant(8, text(what)));
                c.write(self);
                c.write(arg);
                op(c, INVOKESTATIC, method(10, "prioby/Hooks", "enter", "(Ljava/lang/String;Ljava/lang/Object;Ljava/lang/Object;)V"));
            } else { // ((Consumer) ((BiFunction) <new Hooks.In>).apply(what, self)).accept(arg)
                hook(c, "prioby.Hooks$In", "java/util/function/BiFunction");
                op(c, LDC_W, constant(8, text(what)));
                c.write(self);
                op(c, INVOKEINTERFACE, method(11, "java/util/function/BiFunction", "apply", "(Ljava/lang/Object;Ljava/lang/Object;)Ljava/lang/Object;"));
                c.write(3);
                c.write(0);
                op(c, CHECKCAST, type("java/util/function/Consumer"));
                c.write(arg);
                op(c, INVOKEINTERFACE, method(11, "java/util/function/Consumer", "accept", "(Ljava/lang/Object;)V"));
                c.write(2);
                c.write(0);
            }
            return pad(c);
        }

        /** Takes the object its first instruction puts on the stack: the result or the Throwable (DUP), or null. */
        byte[] exit(String what) throws IOException {
            ByteArrayOutputStream c = new ByteArrayOutputStream();
            c.write(ACONST_NULL);
            if (direct) {
                op(c, LDC_W, constant(8, text(what)));
                op(c, INVOKESTATIC, method(10, "prioby/Hooks", "exit", "(Ljava/lang/Object;Ljava/lang/String;)V"));
            } else { // ((BiConsumer) <new Hooks.Out>).accept(result, what)
                hook(c, "prioby.Hooks$Out", "java/util/function/BiConsumer");
                c.write(SWAP);
                op(c, LDC_W, constant(8, text(what)));
                op(c, INVOKEINTERFACE, method(11, "java/util/function/BiConsumer", "accept", "(Ljava/lang/Object;Ljava/lang/Object;)V"));
                c.write(3);
                c.write(0);
            }
            return pad(c);
        }

        /** (type) ClassLoader.getSystemClassLoader().loadClass(name).newInstance(): the one way from a class that cannot see the agent's. */
        void hook(ByteArrayOutputStream c, String name, String type) throws IOException {
            op(c, INVOKESTATIC, method(10, "java/lang/ClassLoader", "getSystemClassLoader", "()Ljava/lang/ClassLoader;"));
            op(c, LDC_W, constant(8, text(name)));
            op(c, INVOKEVIRTUAL, method(10, "java/lang/ClassLoader", "loadClass", "(Ljava/lang/String;)Ljava/lang/Class;"));
            op(c, INVOKEVIRTUAL, method(10, "java/lang/Class", "newInstance", "()Ljava/lang/Object;"));
            op(c, CHECKCAST, type(type));
        }

        void op(ByteArrayOutputStream c, int op, int operand) { c.write(op); c.write(operand >> 8); c.write(operand); }

        byte[] pad(ByteArrayOutputStream c) {
            while (c.size() % 4 != 0) c.write(0); // nop
            return c.toByteArray();
        }

        /** The Code attribute at a, with the calls in it; null: better left alone. */
        byte[] code(int a, String what, String desc) throws IOException {
            boolean statement = what.equals("execute"), prepare = what.equals("prepare");
            byte[] enter = enter(what, prepare || what.equals("http") || what.startsWith(CALL) ? ACONST_NULL : ALOAD_0,
                    prepare || statement && !desc.startsWith("()") ? ALOAD_1 : ACONST_NULL), exit = exit(what);
            int len = s4(b, a + 10), c = a + 14, grown = enter.length; // c: the first instruction
            int[] to = new int[len + 1]; // instruction -> where it goes; a return: where the exit before it goes
            for (int p = 0; p < len; p += length(c, p)) {
                to[p] = p + grown;
                if (returns(b[c + p] & 255)) grown += exit.length;
            }
            int end = to[len] = len + grown, total = end + exit.length + 1; // at end: exit(it, what) and athrow, for whatever the method throws
            if (total > 32767 || total > 8000 && len <= 8000) { // jumps have 16 bits; HotSpot compiles nothing above 8,000 bytes
                System.err.println("prioby: " + (what.startsWith(CALL) ? what.substring(CALL.length()) : cls.replace('/', '.') + ": " + what) + " is not timed: it is too long (" + len + " bytes of code)");
                return null;
            }
            byte[] n = new byte[total];
            System.arraycopy(enter, 0, n, 0, enter.length);
            for (int p = 0, size; p < len; p += size) {
                size = length(c, p);
                int op = b[c + p] & 255, q = to[p];
                if (returns(op)) {
                    System.arraycopy(exit, 0, n, q, exit.length);
                    if (op == ARETURN) n[q] = DUP;
                    q += exit.length;
                }
                System.arraycopy(b, c + p, n, q, size);
                if (op >= IFEQ && op <= JSR || op == IFNULL || op == IFNONNULL) {
                    int jump = moved(to, p + (short) u2(b, c + p + 1)) - q;
                    n[q + 1] = (byte) (jump >> 8);
                    n[q + 2] = (byte) jump;
                } else if (op == GOTO_W || op == JSR_W) jump(n, q, c, p, 1, to);
                else if (op == TABLESWITCH || op == LOOKUPSWITCH) {
                    int first = (p + 4 & ~3) - p; // the default's jump, then the others'
                    jump(n, q, c, p, first, to);
                    for (int i = first + 12; i < size; i += op == TABLESWITCH ? 4 : 8) jump(n, q, c, p, i, to);
                }
            }
            System.arraycopy(exit, 0, n, end, exit.length);
            n[end] = DUP;
            n[total - 1] = (byte) ATHROW;

            ByteArrayOutputStream bytes = new ByteArrayOutputStream(total + 256);
            DataOutputStream o = new DataOutputStream(bytes);
            o.writeShort(Math.min(65535, u2(b, a + 6) + 4)); // max_stack
            o.writeShort(u2(b, a + 8));
            o.writeInt(total);
            o.write(n);
            int e = c + len, handlers = u2(b, e);
            o.writeShort(handlers + 1);
            for (e += 2; handlers > 0; handlers--, e += 8) {
                for (int i = 0; i < 6; i += 2) o.writeShort(moved(to, u2(b, e + i)));
                o.writeShort(u2(b, e + 6));
            }
            o.writeShort(enter.length); // the last handler, so the method's own come first
            o.writeShort(end);
            o.writeShort(end);
            o.writeShort(0);
            attributes(e, to, end, o);

            ByteArrayOutputStream all = new ByteArrayOutputStream(bytes.size() + 6);
            DataOutputStream d = new DataOutputStream(all);
            d.writeShort(u2(b, a));
            d.writeInt(bytes.size());
            bytes.writeTo(d);
            return all.toByteArray();
        }

        private void jump(byte[] n, int q, int c, int p, int i, int[] to) {
            int jump = moved(to, p + s4(b, c + p + i)) - q;
            for (int k = 0; k < 4; k++) n[q + i + k] = (byte) (jump >> 24 - 8 * k);
        }

        private int moved(int[] to, int p) {
            if (to[p] == 0) throw new IllegalArgumentException("no instruction at " + p);
            return to[p];
        }

        /** The Code attribute's own attributes, from e on: positions moved. Those for debuggers only (annotations on local variables) are left out. */
        private void attributes(int e, int[] to, int end, DataOutputStream o) throws IOException {
            int number = u2(b, e), kept = 0;
            boolean frames = false;
            ByteArrayOutputStream bytes = new ByteArrayOutputStream();
            DataOutputStream d = new DataOutputStream(bytes);
            e += 2;
            for (int next; number > 0; number--, e = next) {
                next = e + 6 + s4(b, e + 2);
                String name = utf(u2(b, e));
                boolean lines = name.equals("LineNumberTable");
                if (lines || name.equals("LocalVariableTable") || name.equals("LocalVariableTypeTable")) {
                    byte[] t = java.util.Arrays.copyOfRange(b, e, next);
                    for (int i = 8; i < t.length; i += lines ? 4 : 10) {
                        int p = u2(t, i), q = p == 0 && lines ? 0 : moved(to, p); // the call before the first line belongs to it
                        t[i] = (byte) (q >> 8);
                        t[i + 1] = (byte) q;
                        if (lines) continue;
                        int len = moved(to, p + u2(t, i + 2)) - q;
                        t[i + 2] = (byte) (len >> 8);
                        t[i + 3] = (byte) len;
                    }
                    d.write(t);
                } else if (name.equals("StackMapTable")) {
                    frames = true;
                    frames(e, u2(b, e), to, end, d);
                } else continue;
                kept++;
            }
            if (!frames && version > 50) { // a method without a jump; class files up to Java 6 do without
                frames(-1, text("StackMapTable"), to, end, d);
                kept++;
            }
            o.writeShort(kept);
            bytes.writeTo(o);
        }

        /** The StackMapTable at e (-1: none) with its frames moved, and one for our handler: no local known, the Throwable on the stack. */
        private void frames(int e, int name, int[] to, int end, DataOutputStream d) throws IOException {
            ByteArrayOutputStream bytes = new ByteArrayOutputStream();
            DataOutputStream o = new DataOutputStream(bytes);
            int number = e < 0 ? 0 : u2(b, e + 6), p = -1, last = -1; // p: the frame's instruction, last: the new place of the one before
            o.writeShort(number + 1);
            e += 8;
            for (; number > 0; number--) {
                int type = b[e] & 255, from = e + 1;
                boolean small = type < 128;
                p += 1 + (small ? type & 63 : u2(b, from));
                if (!small) from += 2;
                int delta = moved(to, p) - last - 1;
                last += delta + 1;
                int full = 0; // entries to copy
                if (type < 64 || type == 251) {
                    if (delta < 64) o.writeByte(delta); else { o.writeByte(251); o.writeShort(delta); }
                } else if (small || type == 247) {
                    if (delta < 64) o.writeByte(64 + delta); else { o.writeByte(247); o.writeShort(delta); }
                    full = 1;
                } else {
                    o.writeByte(type);
                    o.writeShort(delta);
                    if (type == 255) { // the locals here, the stack below
                        o.writeShort(u2(b, from));
                        from = types(from + 2, u2(b, from), to, o);
                        full = u2(b, from);
                        o.writeShort(full);
                        from += 2;
                    } else if (type > 251) full = type - 251;
                    else if (type < 248) throw new IllegalArgumentException("frame " + type);
                }
                e = types(from, full, to, o);
            }
            o.writeByte(255);
            o.writeShort(end - last - 1);
            o.writeShort(0);
            o.writeShort(1);
            o.writeByte(7);
            o.writeShort(type("java/lang/Throwable"));
            d.writeShort(name);
            d.writeInt(bytes.size());
            bytes.writeTo(d);
        }

        /** Copies n verification types from p on; gives where they end. */
        private int types(int p, int n, int[] to, DataOutputStream o) throws IOException {
            for (; n > 0; n--) {
                int tag = b[p++];
                o.writeByte(tag);
                if (tag != 7 && tag != 8) continue;
                o.writeShort(tag == 8 ? moved(to, u2(b, p)) : u2(b, p)); // 8: the place of a new
                p += 2;
            }
            return p;
        }

        private boolean returns(int op) { return op >= IRETURN && op <= RETURN; }

        /** The length of the instruction at p (JVMS 6.5). */
        private int length(int c, int p) {
            int op = b[c + p] & 255;
            if (op == TABLESWITCH || op == LOOKUPSWITCH) {
                int first = p + 4 & ~3;
                return first - p + (op == TABLESWITCH ? 12 + 4 * (s4(b, c + first + 8) - s4(b, c + first + 4) + 1) : 8 + 8 * s4(b, c + first + 4));
            }
            if (op == WIDE) return (b[c + p + 1] & 255) == IINC ? 6 : 4;
            if (op > JSR_W) throw new IllegalArgumentException("instruction " + op);
            return LENGTHS.charAt(op) - '0';
        }
    }

    // the length of each instruction by its opcode, 0 to 201; 0: see length()
    private static final String LENGTHS = "1".repeat(16) + "2323322222" + "1".repeat(28) + "22222" + "1".repeat(73) + "3" + "1".repeat(20) + "3".repeat(16) + "2" + "00" + "1".repeat(6) + "3".repeat(7) + "55" + "323" + "11" + "33" + "11" + "0" + "4" + "33" + "55";

    private static boolean sees(ClassLoader loader) {
        try { return loader != null && Class.forName("prioby.Hooks", false, loader) == Hooks.class; } catch (Throwable t) { return false; }
    }
}
