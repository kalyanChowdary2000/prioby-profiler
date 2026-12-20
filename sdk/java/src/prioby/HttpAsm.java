package prioby;

import java.lang.instrument.ClassFileTransformer;
import java.lang.instrument.Instrumentation;
import java.security.ProtectionDomain;
import jdk.internal.org.objectweb.asm.ClassReader;
import jdk.internal.org.objectweb.asm.ClassVisitor;
import jdk.internal.org.objectweb.asm.ClassWriter;
import jdk.internal.org.objectweb.asm.Label;
import jdk.internal.org.objectweb.asm.MethodVisitor;
import jdk.internal.org.objectweb.asm.Type;

import static jdk.internal.org.objectweb.asm.Opcodes.*; // int constants, inlined

/**
 * HttpClient.sendAsync on Java 17-24: the change {@link Http} makes on 25+, made with the copy of ASM inside java.base
 * (jdk.internal.org.objectweb.asm, there up to Java 24, gone in 25). Its package is not exported: Agent opens it to
 * itself through Instrumentation before this class loads (no command-line flag). Built by build.sh with a JDK 17 javac.
 */
public final class HttpAsm implements ClassFileTransformer {
    static final String CLASS = "jdk/internal/net/http/HttpClientImpl", HOOK = "(Ljava/lang/Object;)Ljava/lang/Object;";

    public static void install(Instrumentation inst) {
        inst.addTransformer(new HttpAsm());
    }

    @Override
    public byte[] transform(Module module, ClassLoader loader, String name, Class<?> redefined, ProtectionDomain pd, byte[] buf) {
        if (!CLASS.equals(name) || redefined != null) return null;
        try {
            ClassReader cr = new ClassReader(buf);
            ClassWriter cw = new ClassWriter(cr, ClassWriter.COMPUTE_MAXS); // no new branches in sendAsync: its frames stay valid
            cr.accept(new ClassVisitor(ASM8, cw) {
                @Override
                public MethodVisitor visitMethod(int acc, String n, String desc, String sig, String[] ex) {
                    MethodVisitor mv = super.visitMethod(acc, n, desc, sig, ex);
                    if (!n.equals("sendAsync") || (acc & ACC_PUBLIC) == 0 || Type.getArgumentTypes(desc).length != 3) return mv;
                    return new MethodVisitor(ASM8, mv) { // every areturn becomes: return (CompletableFuture) prioby$hook(result)
                        @Override
                        public void visitInsn(int op) {
                            if (op == ARETURN) {
                                super.visitMethodInsn(INVOKESTATIC, CLASS, "prioby$hook", HOOK, false);
                                super.visitTypeInsn(CHECKCAST, "java/util/concurrent/CompletableFuture");
                            }
                            super.visitInsn(op);
                        }
                    };
                }

                @Override
                public void visitEnd() { // as in Http: static Object prioby$hook(Object f) { try { return Agent.httpAsync(f) by reflection } catch (Throwable t) { return f; } }
                    MethodVisitor m = super.visitMethod(ACC_PRIVATE | ACC_STATIC | ACC_SYNTHETIC, "prioby$hook", HOOK, null, null);
                    Label from = new Label(), to = new Label(), handler = new Label();
                    m.visitCode();
                    m.visitTryCatchBlock(from, to, handler, "java/lang/Throwable");
                    m.visitLabel(from);
                    m.visitLdcInsn("prioby.Agent");
                    m.visitInsn(ICONST_1);
                    m.visitMethodInsn(INVOKESTATIC, "java/lang/ClassLoader", "getSystemClassLoader", "()Ljava/lang/ClassLoader;", false);
                    m.visitMethodInsn(INVOKESTATIC, "java/lang/Class", "forName", "(Ljava/lang/String;ZLjava/lang/ClassLoader;)Ljava/lang/Class;", false);
                    m.visitLdcInsn("httpAsync");
                    m.visitInsn(ICONST_1);
                    m.visitTypeInsn(ANEWARRAY, "java/lang/Class");
                    m.visitInsn(DUP);
                    m.visitInsn(ICONST_0);
                    m.visitLdcInsn(Type.getType(Object.class));
                    m.visitInsn(AASTORE);
                    m.visitMethodInsn(INVOKEVIRTUAL, "java/lang/Class", "getMethod", "(Ljava/lang/String;[Ljava/lang/Class;)Ljava/lang/reflect/Method;", false);
                    m.visitInsn(ACONST_NULL);
                    m.visitInsn(ICONST_1);
                    m.visitTypeInsn(ANEWARRAY, "java/lang/Object");
                    m.visitInsn(DUP);
                    m.visitInsn(ICONST_0);
                    m.visitVarInsn(ALOAD, 0);
                    m.visitInsn(AASTORE);
                    m.visitMethodInsn(INVOKEVIRTUAL, "java/lang/reflect/Method", "invoke", "(Ljava/lang/Object;[Ljava/lang/Object;)Ljava/lang/Object;", false);
                    m.visitInsn(ARETURN);
                    m.visitLabel(to);
                    m.visitLabel(handler);
                    m.visitFrame(F_SAME1, 0, null, 1, new Object[]{"java/lang/Throwable"}); // COMPUTE_MAXS only: the handler's frame by hand
                    m.visitInsn(POP);
                    m.visitVarInsn(ALOAD, 0);
                    m.visitInsn(ARETURN);
                    m.visitMaxs(0, 0);
                    m.visitEnd();
                    super.visitEnd();
                }
            }, 0);
            return cw.toByteArray();
        } catch (Throwable t) {
            Agent.warn("http: " + name + " not changed: " + t);
            return null;
        }
    }
}
