package prioby;

import java.lang.instrument.Instrumentation;

/** The jar's Premain-Class, built for Java 8: with an older Java than the SDK needs, the app still starts. */
public final class Start {
    private static boolean started;

    public static void premain(String args, Instrumentation inst) {
        if (started) { // -javaagent on the command line and in JAVA_TOOL_OPTIONS, say
            System.err.println("prioby: -javaagent names this SDK twice: once is enough");
            return;
        }
        started = true;
        String on = System.getenv("PRIOBY_SDK_ENABLED"), java = System.getProperty("java.specification.version"); // 1.8, 11, 17
        if (on == null || !on.trim().equals("1")) {
            if (on == null || !on.trim().equals("0")) System.err.println("prioby: the SDK is loaded but off: PRIOBY_SDK_ENABLED=1 turns it on");
        } else if (java.startsWith("1.") || Integer.parseInt(java) < 17) System.err.println("prioby: not started: the SDK needs Java 17 or newer, this is " + java);
        else Agent.start(inst);
    }
}
