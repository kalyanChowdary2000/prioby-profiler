package prioby;

import java.lang.classfile.AccessFlags;
import java.lang.classfile.ClassFile;
import java.lang.classfile.ClassModel;
import java.lang.classfile.CodeBuilder;
import java.lang.classfile.MethodElement;
import java.lang.classfile.MethodModel;
import java.lang.classfile.TypeKind;
import java.lang.constant.ClassDesc;
import java.lang.constant.ConstantDescs;
import java.lang.constant.MethodTypeDesc;
import java.lang.instrument.ClassFileTransformer;
import java.lang.instrument.Instrumentation;
import java.lang.reflect.AccessFlag;
import java.security.ProtectionDomain;
import java.util.Map;
import java.util.Set;
import java.util.WeakHashMap;
import jdk.jfr.Name;
import jdk.jfr.StackTrace;

/**
 * JDBC, exact (Java 25+; compiled with --release 25, loaded by Agent only there). Every class that declares JDBC
 * {@code execute*} methods (or {@code prepareStatement}/{@code prepareCall}) is changed as it loads: the method body
 * moves to a private {@code prioby$<name>} and the method itself becomes a wrapper around it, so every call is timed,
 * whatever its length, as a {@link Query} JFR event (JFR stamps the time and takes the stack). The SQL gives the
 * {@code operation} label; a PreparedStatement's comes from the SQL it was prepared with.
 */
public final class Jdbc implements ClassFileTransformer {
    static final String PREFIX = "prioby$";
    static final ClassDesc SELF = ClassDesc.of("prioby.Jdbc"), OBJ = ConstantDescs.CD_Object, STR = ConstantDescs.CD_String;
    static final Set<String> EXEC = Set.of("execute", "executeQuery", "executeUpdate", "executeLargeUpdate", "executeBatch", "executeLargeBatch");
    static final Set<String> EXEC_RET = Set.of("Z", "I", "J", "[I", "[J", "Ljava/sql/ResultSet;");
    static final Set<String> EXEC_ARGS = Set.of("Ljava/lang/String;", "I", "[I", "[Ljava/lang/String;");
    static final Map<String, String> PREPARE = Map.of("prepareStatement", "Ljava/sql/PreparedStatement;", "prepareCall", "Ljava/sql/CallableStatement;");
    static final byte[] JAVA_SQL = "java/sql/".getBytes();
    static final Object NESTED = new Object();
    static final ThreadLocal<int[]> DEPTH = ThreadLocal.withInitial(() -> new int[1]); // a statement calling another (a pool proxy, the driver) is counted once
    static final Map<Object, String> PREPARED = new WeakHashMap<>(); // statement -> operation of the SQL it was prepared with
    static Instrumentation inst;

    @Name("prioby.JdbcQuery")
    @StackTrace(true)
    static final class Query extends jdk.jfr.Event {
        String operation;
    }

    public static void install(Instrumentation inst) {
        Jdbc.inst = inst;
        jdk.jfr.FlightRecorder.register(Query.class);
        inst.addTransformer(new Jdbc());
    }

    // --- called from the changed classes: never throw into the app ---
    public static Object enter(Object self, String sql) {
        try {
            if (!(self instanceof java.sql.Statement)) return null; // an execute() of some other class
            int[] d = DEPTH.get();
            if (d[0] > 0) { d[0]++; return NESTED; }
            Query q = new Query();
            if (sql != null) q.operation = Agent.operation(sql);
            else synchronized (PREPARED) { q.operation = PREPARED.get(self); }
            d[0]++; // only now: a failure above returns null, and exit(null) leaves the depth alone
            q.begin();
            return q;
        } catch (Throwable t) {
            Agent.warn("jdbc: " + t);
            return null;
        }
    }

    public static void exit(Object o) {
        if (o == null) return;
        DEPTH.get()[0]--;
        try { if (o instanceof Query q) q.commit(); } catch (Throwable t) { Agent.warn("jdbc: " + t); }
    }

    public static void prepared(Object st, String sql) {
        try {
            if (st == null || sql == null) return;
            String op = Agent.operation(sql);
            synchronized (PREPARED) { PREPARED.put(st, op); }
        } catch (Throwable t) { Agent.warn("jdbc: " + t); }
    }

    // --- the class change ---
    @Override
    public byte[] transform(Module module, ClassLoader loader, String name, Class<?> redefined, ProtectionDomain pd, byte[] buf) {
        if (loader == null || redefined != null || !contains(buf, JAVA_SQL)) return null; // every JDBC class names java/sql/
        try {
            ClassFile cf = ClassFile.of();
            ClassModel cm = cf.parse(buf);
            if (cm.flags().has(AccessFlag.INTERFACE) || cm.methods().stream().noneMatch(m -> kind(m) != 0)) return null;
            if (Class.forName("prioby.Jdbc", false, loader) != Jdbc.class) return null; // the class could not call back here
            if (module.isNamed() && !module.canRead(Jdbc.class.getModule()))
                inst.redefineModule(module, Set.of(Jdbc.class.getModule()), Map.of(), Map.of(), Set.of(), Map.of());
            ClassDesc owner = cm.thisClass().asSymbol();
            return cf.transformClass(cm, (cb, ce) -> {
                int k = ce instanceof MethodModel m ? kind(m) : 0;
                if (k == 0) { cb.with(ce); return; }
                MethodModel m = (MethodModel) ce;
                String n = m.methodName().stringValue();
                MethodTypeDesc mt = m.methodTypeSymbol();
                int flags = m.flags().flagsMask();
                cb.withMethod(PREFIX + n, mt, flags & ~(ClassFile.ACC_PUBLIC | ClassFile.ACC_PROTECTED) | ClassFile.ACC_PRIVATE | ClassFile.ACC_SYNTHETIC,
                        mb -> { for (MethodElement me : m) if (!(me instanceof AccessFlags)) mb.with(me); });
                cb.withMethodBody(n, mt, flags & ~ClassFile.ACC_SYNCHRONIZED, code -> wrapper(code, owner, PREFIX + n, mt, k == 2));
            });
        } catch (Throwable t) {
            Agent.warn("jdbc: " + name + " not changed: " + t);
            return null;
        }
    }

    /** 1: a Statement execute* method, 2: Connection.prepareStatement/prepareCall with the SQL first, 0: neither. */
    static int kind(MethodModel m) {
        int f = m.flags().flagsMask();
        if ((f & (ClassFile.ACC_STATIC | ClassFile.ACC_ABSTRACT | ClassFile.ACC_NATIVE | ClassFile.ACC_BRIDGE | ClassFile.ACC_SYNTHETIC)) != 0) return 0;
        String n = m.methodName().stringValue();
        MethodTypeDesc mt = m.methodTypeSymbol();
        String ret = mt.returnType().descriptorString();
        boolean sqlFirst = mt.parameterCount() > 0 && mt.parameterType(0).equals(STR);
        if (EXEC.contains(n) && EXEC_RET.contains(ret) && mt.parameterList().stream().allMatch(p -> EXEC_ARGS.contains(p.descriptorString()))
                && (mt.parameterCount() == 0 || sqlFirst)) return 1;
        return sqlFirst && ret.equals(PREPARE.get(n)) ? 2 : 0;
    }

    /** execute*: t = enter(this, sql); try { return prioby$m(args) } finally { exit(t) }. prepare*: prepared(prioby$m(args), sql). */
    static void wrapper(CodeBuilder code, ClassDesc owner, String body, MethodTypeDesc mt, boolean prepare) {
        int slot = 1;
        for (ClassDesc p : mt.parameterList()) slot += TypeKind.from(p).slotSize();
        int ev = slot;
        if (!prepare) {
            code.aload(0);
            if (mt.parameterCount() > 0) code.aload(1); else code.aconst_null();
            code.invokestatic(SELF, "enter", MethodTypeDesc.of(OBJ, OBJ, STR));
            code.astore(ev);
        }
        var start = code.newBoundLabel();
        code.aload(0);
        slot = 1;
        for (ClassDesc p : mt.parameterList()) { code.loadLocal(TypeKind.from(p), slot); slot += TypeKind.from(p).slotSize(); }
        code.invokespecial(owner, body, mt);
        if (prepare) {
            code.dup();
            code.aload(1);
            code.invokestatic(SELF, "prepared", MethodTypeDesc.of(ConstantDescs.CD_void, OBJ, STR));
            code.areturn();
            return;
        }
        var end = code.newBoundLabel();
        code.aload(ev);
        code.invokestatic(SELF, "exit", MethodTypeDesc.of(ConstantDescs.CD_void, OBJ));
        code.return_(TypeKind.from(mt.returnType()));
        var handler = code.newBoundLabel();
        code.aload(ev);
        code.invokestatic(SELF, "exit", MethodTypeDesc.of(ConstantDescs.CD_void, OBJ));
        code.athrow();
        code.exceptionCatchAll(start, end, handler);
    }

    static boolean contains(byte[] b, byte[] s) {
        outer:
        for (int i = 0; i <= b.length - s.length; i++) {
            for (int j = 0; j < s.length; j++) if (b[i + j] != s[j]) continue outer;
            return true;
        }
        return false;
    }
}
