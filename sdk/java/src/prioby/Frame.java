package prioby;

/**
 * One line of a stack. The function has the name Prioby's agent gives it in the CPU data
 * ({@code void com.shop.Repo.save(java.lang.String)}), so that the page shows one row for a function, not two.
 */
final class Frame {
    static final Frame NOT_UNWOUND = new Frame("[not unwound]", "", 0); // as the collector: a call was timed, but no stack taken

    final String function, file;
    final int line;

    Frame(String function, String file, int line) {
        this.function = function;
        this.file = file;
        this.line = line;
    }

    static Frame of(StackWalker.StackFrame f) {
        return new Frame(name(f.getClassName(), f.getMethodName(), f.getDescriptor()), f.getFileName() == null ? "<unknown>" : f.getFileName(), Math.max(0, f.getLineNumber()));
    }

    /** cls with dots, desc as in a class file: "(Ljava/lang/String;I)V". */
    static String name(String cls, String method, String desc) {
        StringBuilder s = new StringBuilder(cls.length() + method.length() + desc.length() + 8);
        int end = desc.indexOf(')');
        type(desc, end + 1, s);
        s.append(' ').append(cls).append('.').append(method).append('(');
        for (int i = 1; i < end; ) {
            if (i > 1) s.append(", ");
            i = type(desc, i, s);
        }
        return s.append(')').toString();
    }

    /** Adds the type at i; gives where the next one starts. */
    private static int type(String d, int i, StringBuilder s) {
        int arrays = 0;
        for (; d.charAt(i) == '['; i++) arrays++;
        switch (d.charAt(i++)) {
            case 'B': s.append("byte"); break;
            case 'C': s.append("char"); break;
            case 'D': s.append("double"); break;
            case 'F': s.append("float"); break;
            case 'I': s.append("int"); break;
            case 'J': s.append("long"); break;
            case 'S': s.append("short"); break;
            case 'V': s.append("void"); break;
            case 'Z': s.append("boolean"); break;
            default:
                for (; d.charAt(i) != ';'; i++) s.append(d.charAt(i) == '/' ? '.' : d.charAt(i));
                i++;
        }
        while (arrays-- > 0) s.append("[]");
        return i;
    }

    @Override public int hashCode() { return function.hashCode() * 31 + line; }
    @Override public boolean equals(Object o) { return this == o || o instanceof Frame f && line == f.line && function.equals(f.function) && file.equals(f.file); }
}
