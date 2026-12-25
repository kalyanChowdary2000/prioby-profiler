package prioby;

import java.io.File;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import jdk.jfr.FlightRecorder;
import jdk.jfr.FlightRecorderListener;
import jdk.jfr.Recording;
import jdk.jfr.RecordingState;
import jdk.jfr.consumer.RecordedEvent;
import jdk.jfr.consumer.RecordedFrame;
import jdk.jfr.consumer.RecordedMethod;
import jdk.jfr.consumer.RecordedThread;
import jdk.jfr.consumer.RecordingFile;

/**
 * prioby_memory: where the app allocates, from JFR's allocation samples (jdk.ObjectAllocationSample, at most 150 a
 * second). They stay in memory and go through a file of about 0.2 MB in the temp folder at each upload: JFR ends the
 * whole JVM when its disk is full, so nothing is written unless there is room. While the app runs a JFR recording of
 * its own, this one is stopped, as all recordings of a JVM share their settings. Only this class names jdk.jfr.
 */
final class Memory {
    private static final int ROOM_MB = 32; // JFR's buffers hold 10
    private static final List<Frame> OTHER = List.of(new Frame("[other stacks]", "", 0));
    private final File folder = new File(System.getProperty("java.io.tmpdir"));
    private Recording mine;
    private Set<Long> before; // the threads that are older than the recording and had no sample yet; null: never started
    private boolean first; // nothing read of this recording yet
    long from, to; // ms: what the last take() is about
    private String said = "";

    /** Bytes by stack since the last time. */
    synchronized Map<List<Frame>, long[]> take() throws IOException {
        if (!folder.canWrite() || folder.getUsableSpace() < (long) ROOM_MB << 20) say("paused: the temp folder " + folder + " must be writable and have " + ROOM_MB + " MB free");
        else if (others()) {
            stop();
            say("paused while the app runs a JFR recording of its own");
        } else if (mine != null) {
            say("");
            return read();
        } else start();
        return Map.of();
    }

    private void start() {
        if (before == null) FlightRecorder.addListener(new FlightRecorderListener() {
            /** On the thread that starts the app's recording: ours ends at once. */
            @Override public void recordingStateChanged(Recording r) {
                if (r.getState() == RecordingState.RUNNING && !"prioby".equals(r.getName())) stop();
            }
        });
        ThreadGroup all = Thread.currentThread().getThreadGroup();
        while (all.getParent() != null) all = all.getParent();
        Recording r = new Recording();
        r.setName("prioby");
        r.setToDisk(false);
        r.enable("jdk.ObjectAllocationSample").with("throttle", "150/s").withStackTrace();
        r.start();
        Thread[] now = new Thread[2 * all.activeCount() + 16];
        before = new HashSet<>();
        for (int i = all.enumerate(now) - 1; i >= 0; i--) before.add(now[i].getId());
        first = true;
        to = System.currentTimeMillis();
        mine = r;
        say("");
    }

    private synchronized void stop() {
        if (mine != null) mine.close();
        mine = null;
    }

    private static boolean others() {
        for (Recording r : FlightRecorder.getFlightRecorder().getRecordings()) if (r.getState() == RecordingState.RUNNING && !"prioby".equals(r.getName())) return true;
        return false;
    }

    private void say(String what) {
        if (!what.equals(said) && !(said + what).isEmpty()) System.err.println("prioby: memory: " + (what.isEmpty() ? "on again" : what));
        said = what;
    }

    private Map<List<Frame>, long[]> read() throws IOException {
        Map<List<Frame>, long[]> out = new HashMap<>();
        Map<RecordedMethod, String> names = new HashMap<>();
        Path file = Files.createTempFile("prioby", ".jfr");
        try {
            from = to;
            to = System.currentTimeMillis();
            try { mine.dump(file); } catch (IOException | RuntimeException e) {
                if (mine.getState() == RecordingState.RUNNING) throw e;
                mine = null; // stopped: the JVM ends, and JFR before us, or the app has stopped every recording
                return out;
            }
            try (RecordingFile events = new RecordingFile(file)) {
                while (events.hasMoreEvents()) {
                    RecordedEvent e = events.readEvent();
                    RecordedThread t = e.getThread();
                    if (!e.getEventType().getName().equals("jdk.ObjectAllocationSample") || t == null || e.getStackTrace() == null) continue;
                    // up to Java 25, a thread's first sample stands for all it ever allocated, also before the recording; a virtual thread's (-1) for all of its carrier's
                    if (before.remove(t.getJavaThreadId()) || first && t.getOSThreadId() == -1) continue;
                    String thread = String.valueOf(t.getJavaName());
                    if (thread.startsWith("prioby-") || thread.startsWith("JFR ")) continue; // our own work
                    List<Frame> stack = new ArrayList<>(64);
                    for (RecordedFrame f : e.getStackTrace().getFrames()) {
                        RecordedMethod m = f.getMethod();
                        if (!f.isJavaFrame() || m.isHidden()) continue;
                        String cls = m.getType().getName(), name = names.get(m);
                        if (name == null) names.put(m, name = Frame.name(cls, m.getName(), m.getDescriptor()));
                        stack.add(new Frame(name, cls, Math.max(0, f.getLineNumber()))); // JFR does not know the source file
                    }
                    long[] bytes = out.get(stack);
                    if (bytes == null && out.size() >= Hooks.STACKS_MAX) bytes = out.get(stack = OTHER);
                    if (bytes == null) out.put(stack, bytes = new long[1]);
                    bytes[0] += e.getLong("weight");
                }
            }
            first = false;
        } finally { Files.deleteIfExists(file); }
        return out;
    }
}
