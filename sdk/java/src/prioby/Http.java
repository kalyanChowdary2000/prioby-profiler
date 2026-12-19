package prioby;

import java.lang.classfile.ClassFile;
import java.lang.classfile.ClassTransform;
import java.lang.classfile.instruction.ReturnInstruction;
import java.lang.classfile.TypeKind;
import java.lang.constant.ClassDesc;
import java.lang.constant.ConstantDescs;
import java.lang.constant.MethodTypeDesc;
import java.lang.instrument.ClassFileTransformer;
import java.lang.instrument.Instrumentation;
import java.security.ProtectionDomain;
import java.util.List;
import java.util.concurrent.CompletableFuture;

/**
 * HttpClient.sendAsync, exact (Java 25+; compiled with --release 25, loaded by Agent only there). The JDK's
 * HttpClientImpl is changed as it loads: its public sendAsync(request, handler, push), which sendAsync(request, handler)
 * calls and send does not (send is timed from jdk.ThreadPark), hands the CompletableFuture it returns to {@link #hook}.
 * There the caller's stack is taken; the time runs until the future completes. The JDK class cannot see the agent's
 * classes, so it finds {@link #hook} by reflection through the system class loader, and gives the future back
 * unchanged if anything fails.
 */
public final class Http implements ClassFileTransformer {
    static final String CLASS = "jdk/internal/net/http/HttpClientImpl";
    static final ClassDesc OBJ = ConstantDescs.CD_Object, CF = ClassDesc.of("java.util.concurrent.CompletableFuture");
    static final MethodTypeDesc HOOK = MethodTypeDesc.of(OBJ, OBJ);
    static final StackWalker WALK = StackWalker.getInstance();

    public static void install(Instrumentation inst) {
        inst.addTransformer(new Http());
    }

    /** Called from HttpClientImpl.sendAsync: never throws into the app, always returns the future it was given. */
    public static Object hook(Object f) {
        try {
            if (!(f instanceof CompletableFuture<?> cf)) return f;
            List<String[]> fs = WALK.walk(s -> s.dropWhile(x -> x.getClassName().equals("prioby.Http") || x.getClassName().startsWith("jdk.internal.net.http."))
                    .limit(64).map(x -> new String[]{x.getClassName() + "." + x.getMethodName(), x.getClassName(), String.valueOf(Math.max(0, x.getLineNumber()))}).toList());
            long t0 = System.nanoTime();
            cf.whenComplete((r, x) -> Agent.record(false, "http\0\0", fs, System.nanoTime() - t0, 1));
        } catch (Throwable t) { Agent.warn("http: " + t); }
        return f;
    }

    @Override
    public byte[] transform(Module module, ClassLoader loader, String name, Class<?> redefined, ProtectionDomain pd, byte[] buf) {
        if (!CLASS.equals(name) || redefined != null) return null;
        try {
            ClassFile cf = ClassFile.of();
            ClassDesc owner = ClassDesc.ofInternalName(CLASS);
            // every areturn of sendAsync(request, handler, push) becomes: return (CompletableFuture) prioby$hook(result)
            ClassTransform wrap = ClassTransform.transformingMethodBodies(
                    m -> m.methodName().equalsString("sendAsync") && m.methodTypeSymbol().parameterCount() == 3 && (m.flags().flagsMask() & ClassFile.ACC_PUBLIC) != 0,
                    (code, e) -> {
                        if (e instanceof ReturnInstruction r && r.typeKind() == TypeKind.REFERENCE) {
                            code.invokestatic(owner, "prioby$hook", HOOK);
                            code.checkcast(CF);
                        }
                        code.with(e);
                    });
            // static Object prioby$hook(Object f) { try { return Class.forName("prioby.Http", true, systemLoader).getMethod("hook", Object.class).invoke(null, f); } catch (Throwable t) { return f; } }
            ClassTransform add = ClassTransform.endHandler(cb -> cb.withMethodBody("prioby$hook", HOOK, ClassFile.ACC_PRIVATE | ClassFile.ACC_STATIC | ClassFile.ACC_SYNTHETIC, code -> {
                ClassDesc cls = ConstantDescs.CD_Class, ld = ClassDesc.of("java.lang.ClassLoader");
                code.trying(t -> {
                    t.ldc("prioby.Http").iconst_1()
                            .invokestatic(ld, "getSystemClassLoader", MethodTypeDesc.of(ld))
                            .invokestatic(cls, "forName", MethodTypeDesc.of(cls, ConstantDescs.CD_String, ConstantDescs.CD_boolean, ld))
                            .ldc("hook").iconst_1().anewarray(cls).dup().iconst_0().ldc(OBJ).aastore()
                            .invokevirtual(cls, "getMethod", MethodTypeDesc.of(ClassDesc.of("java.lang.reflect.Method"), ConstantDescs.CD_String, cls.arrayType()))
                            .aconst_null().iconst_1().anewarray(OBJ).dup().iconst_0().aload(0).aastore()
                            .invokevirtual(ClassDesc.of("java.lang.reflect.Method"), "invoke", MethodTypeDesc.of(OBJ, OBJ, OBJ.arrayType()))
                            .areturn();
                }, c -> c.catchingAll(h -> h.pop().aload(0).areturn()));
            }));
            return cf.transformClass(cf.parse(buf), wrap.andThen(add));
        } catch (Throwable t) {
            Agent.warn("http: " + name + " not changed: " + t);
            return null;
        }
    }
}
