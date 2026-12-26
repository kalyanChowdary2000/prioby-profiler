package main

import (
	"errors"
	"fmt"
	"maps"
	"os"
	"os/signal"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/cilium/ebpf"
	"github.com/cilium/ebpf/link"
	"golang.org/x/sys/unix"

	"go.opentelemetry.io/ebpf-profiler/libpf"
)

// A probe belongs to a place in a program's file, and the kernel remembers the instruction that stood there. When a new version is
// written over the file (cp, scp; go build and Docker make a new one), the kernel would run the old version's instructions in the
// middle of the new one, which then crashes or hangs. While a process runs the file, nobody can write to it. Its probes stay for
// exeKept after that, so it gets a lease: who opens it for writing waits until they are gone, some milliseconds. A file of an image
// needs none: who writes to it gets a copy. One that cannot have a lease has probes for one process at a time, and a program started
// later has none of them.

// fileIDs finds what files processes run (of). It reads the mounts of each container once.
type fileIDs map[string][]mount // by mount namespace

// mount is a line of mountinfo. upper, lower: the directories on the host that an overlay shows, the writable one and the image's.
type mount struct{ at, root, fs, upper, lower string }

// hostRoot has the host's files, as its first process sees them.
const hostRoot = "/proc/1/root"

// hostDisk is the device of the host's root directory.
var hostDisk = sync.OnceValue(func() uint64 {
	var st syscall.Stat_t
	_ = syscall.Stat(hostRoot+"/", &st)
	return st.Dev
})

// leaseless: the devices whose files cannot have a lease.
var leaseless sync.Map

// localDisks: only this kernel writes to their files.
var localDisks = []int64{unix.EXT4_SUPER_MAGIC, unix.XFS_SUPER_MAGIC, unix.BTRFS_SUPER_MAGIC, unix.TMPFS_MAGIC}

// of is the fileID of process pid, "" for a kernel thread or when it is gone.
func (m fileIDs) of(pid string) string {
	var st syscall.Stat_t
	if syscall.Stat("/proc/"+pid+"/exe", &st) != nil {
		return ""
	}
	return m.id(&st, pid)
}

// id tells files apart, and says what probes they can have:
//
//	ino 1 size 2 mtime 3 image                 for all processes: a file of an image, which its containers share
//	ino 1 size 2 mtime 3 ctime 4               for all processes, with a lease on it
//	ino 1 size 2 mtime 3 ctime 4 in /var/…/app the same in a container's writable layer: a copy there has the number of the image's file
//	ino 1 size 2 mtime 3 ctime 4 on 8:17       the same on another disk than the host's root: a snapshot has the same numbers
//	pid 5, ino 1 …                             for process 5 only
//
// Root needs one more capability for a lease on a file of somebody else.
func (m fileIDs) id(st *syscall.Stat_t, pid string) string {
	where, one := "", st.Uid != 0
	if st.Dev != hostDisk() {
		where = fmt.Sprintf(" on %d:%d", unix.Major(st.Dev), unix.Minor(st.Dev))
	}
	if unix.Major(st.Dev) == 0 { // not a disk: a container's file system, for one
		at, path, image, ok := m.layer(pid)
		if image {
			return statID(st) + " image"
		}
		if at.fs == "overlay" {
			where = ""
			if ok {
				where = " in " + at.upper + path
			}
		}
		one = one || !ok
	}
	id := changeID(st) + where
	if _, no := leaseless.Load(st.Dev); no || one {
		return "pid " + pid + ", " + id
	}
	return id
}

// changeID is statID with the time of the last change, which nobody can set: a new version can have the size and time of the old one.
func changeID(st *syscall.Stat_t) string {
	return fmt.Sprintf("%s ctime %d", statID(st), st.Ctim.Nano())
}

// fileOf is the part of a fileID that is the same for all processes that run the file.
func fileOf(id string) string {
	if strings.HasPrefix(id, "pid ") {
		_, id, _ = strings.Cut(id, ", ")
	}
	return id
}

// imageOf is the fileID of the image's file that the one with this id can be a copy of, made while the program ran (chown, chmod in its
// container): the process runs the image's on.
func imageOf(id string) string {
	file, _, _ := strings.Cut(fileOf(id), " ctime ")
	return file + " image"
}

// leased: probes in the file with this fileID need a lease.
func leased(id string) bool { return fileOf(id) == id && strings.Contains(id, " ctime ") }

// layer finds the program of process pid on an overlay (at), as in a container: its path in the writable layer or in the image.
// ok: it could be seen.
func (m fileIDs) layer(pid string) (at mount, path string, image, ok bool) {
	exe, err := os.Readlink("/proc/" + pid + "/exe")
	ns, noNS := os.Readlink("/proc/" + pid + "/ns/mnt")
	if err != nil || noNS != nil {
		return at, "", false, false
	}
	mounts, known := m[ns]
	if !known {
		all := seesAll(pid, ns)
		text, err := os.ReadFile("/proc/" + all + "/mountinfo")
		if err != nil {
			return at, "", false, false
		}
		mounts = mountsOf(string(text))
		for i, x := range mounts { // Docker in Docker, kind: a path of its own, which the host can have too
			var host, own syscall.Stat_t
			if x.upper != "" && (syscall.Stat(hostRoot+x.upper+x.root, &host) != nil || syscall.Stat("/proc/"+all+"/root"+x.at, &own) != nil || host.Ctim != own.Ctim) {
				mounts[i].fs = ""
			}
		}
		m[ns] = mounts
	}
	if at = mountUnder(mounts, exe); at.fs != "overlay" {
		return at, "", false, at.fs != ""
	}
	path = filepath.Join("/", at.root, strings.TrimPrefix(exe, at.at))
	if at.upper == "" {
		return at, path, true, true
	}
	var st syscall.Stat_t
	switch err := syscall.Lstat(hostRoot+at.upper+path, &st); {
	case err == nil && st.Blocks > 0:
		return at, path, false, true
	case err == nil, err == syscall.ENOENT: // without blocks: only the mode or the owner is new, the code is the image's (metacopy)
		return at, path, true, true
	}
	return at, path, false, false
}

// seesAll is a process that sees all mounts of the mount namespace ns: pid, or another one when that is in a chroot, whose mountinfo
// has only those below it. "": all are.
func seesAll(pid, ns string) string {
	sees := func(p string) bool {
		n, _ := os.Readlink("/proc/" + p + "/ns/mnt")
		root, _ := os.Readlink("/proc/" + p + "/root")
		return n == ns && root == "/"
	}
	if sees(pid) {
		return pid
	}
	for _, p := range running() {
		if sees(p) {
			return p
		}
	}
	return ""
}

// inLayer opens the file id that process pid runs where it lies on the host, in a layer of its container; nil: it is not seen there.
func (m fileIDs) inLayer(pid, id string) (f *os.File) {
	at, path, image, ok := m.layer(pid)
	if path == "" || !ok {
		return nil
	}
	dirs := at.upper
	if image {
		dirs = at.lower
	}
	for dir := range strings.SplitSeq(dirs, ":") {
		p, err := below(dir, path)
		if err != nil {
			continue
		}
		var st syscall.Stat_t
		if err := syscall.Fstat(int(p.Fd()), &st); err == nil && st.Mode&syscall.S_IFMT == syscall.S_IFREG && st.Blocks > 0 {
			_, numbers, _ := strings.Cut(changeID(&st), " size ") // a copy's inode number is shown as that of the image's file
			if id == statID(&st)+" image" || strings.HasSuffix(id, " size "+numbers+" in "+dir+path) {
				f, _ = os.Open(fdPath(p))
			}
		}
		p.Close()
		if f != nil {
			return f
		}
	}
	return nil
}

// openProgram is inLayer for the profiler, which has read path in the memory map of process pid; nil also if that is not its program.
func openProgram(pid libpf.PID, path string) *os.File {
	ps := strconv.Itoa(int(pid))
	if exe, err := os.Readlink("/proc/" + ps + "/exe"); err != nil || exe != path {
		return nil
	}
	ids := fileIDs{}
	return ids.inLayer(ps, ids.of(ps))
}

// below finds the file at path in the host's directory dir, without opening it. A process can have mounts, links and pipes of its own
// making there: links are not followed.
func below(dir, path string) (*os.File, error) {
	d, err := os.OpenFile(hostRoot+dir, unix.O_PATH|unix.O_DIRECTORY, 0)
	if err != nil {
		return nil, err
	}
	defer d.Close()
	fd, err := unix.Openat2(int(d.Fd()), path[1:], &unix.OpenHow{Flags: unix.O_PATH | unix.O_CLOEXEC, Resolve: unix.RESOLVE_BENEATH | unix.RESOLVE_NO_SYMLINKS})
	if err != nil {
		return nil, err
	}
	return os.NewFile(uintptr(fd), dir+path), nil
}

// mountUnder is the mount that has the file at path: the deepest one, and of two at one place the later.
func mountUnder(mounts []mount, path string) (at mount) {
	for _, x := range mounts {
		if len(x.at) >= len(at.at) && (x.at == "/" || path == x.at || strings.HasPrefix(path, x.at+"/")) {
			at = x
		}
	}
	return at
}

var unescape = strings.NewReplacer(`\040`, " ", `\011`, "\t", `\012`, "\n", `\134`, `\`)

// mountsOf reads /proc/<pid>/mountinfo.
func mountsOf(text string) (all []mount) {
	for l := range strings.Lines(text) {
		f := strings.Fields(l)
		dash := slices.Index(f, "-")
		if dash < 6 || len(f) < dash+4 {
			continue
		}
		x := mount{at: unescape.Replace(f[4]), root: unescape.Replace(f[3]), fs: f[dash+1]}
		for o := range strings.SplitSeq(unescape.Replace(f[dash+3]), ",") {
			switch k, v, _ := strings.Cut(o, "="); {
			case x.fs != "overlay":
			case k == "upperdir":
				x.upper = v
			case k == "lowerdir":
				x.lower = v
			case k == "lowerdir+": // one line for each, of newer kernels
				x.lower += ":" + v
			}
		}
		all = append(all, x)
	}
	return all
}

// openExe opens the file that process pid runs, id (its fileID a moment ago), with a lease if it needs one. In a container it is opened
// where it lies on the host: what is open holds the file system that it was opened on, and a removed container's space would not be
// free again. os.ErrNotExist: the process has ended or runs another file: the next scan looks again. Probing the wrong file under id
// would count its calls twice.
func openExe(pid, id string) (*os.File, error) {
	ids := fileIDs{}
	f := ids.inLayer(pid, id)
	if f == nil {
		var err error
		if f, err = os.Open("/proc/" + pid + "/exe"); err != nil {
			return nil, err
		}
	}
	var no error
	if leased(id) {
		no = takeLease(f)
	}
	var st, exe syscall.Stat_t
	err := errors.Join(no, syscall.Fstat(int(f.Fd()), &st), syscall.Stat("/proc/"+pid+"/exe", &exe)) // with the lease, it stays as it is now
	if errors.Is(no, unix.EINVAL) || errors.Is(no, unix.EACCES) {
		leaseless.Store(exe.Dev, true)
	}
	if err != nil || st.Size != exe.Size || st.Mtim != exe.Mtim || ids.id(&exe, pid) != id {
		f.Close()
		return nil, errors.Join(err, os.ErrNotExist)
	}
	return f, nil
}

// takeLease has the kernel send this process a SIGIO when somebody opens f's file for writing, and lets the other wait until then.
func takeLease(f *os.File) error {
	var fs unix.Statfs_t
	if err := unix.Fstatfs(int(f.Fd()), &fs); err != nil {
		return err
	}
	if !slices.Contains(localDisks, int64(fs.Type)) {
		return unix.EINVAL
	}
	if _, err := unix.FcntlInt(f.Fd(), unix.F_SETOWN, os.Getpid()); err != nil { // else a thread gets the signal, which can end
		return err
	}
	_, err := unix.FcntlInt(f.Fd(), unix.F_SETLEASE, unix.F_RDLCK)
	return err
}

// exeProbes are the probes in a program's file.
type exeProbes struct {
	link.Link
	id   string // the file's (fileIDs.id)
	pid  uint32 // not 0: they are for this process only
	prog *ebpf.Program
	file *os.File  // the program's, with its lease
	node [2]uint64 // its device and inode
	gone func()    // has their owner forget the file, which is about to change
}

var probed = struct {
	sync.Mutex
	all  map[*exeProbes]bool
	look chan os.Signal // somebody may be waiting
}{all: map[*exeProbes]bool{}, look: make(chan os.Signal, 1)}

// ended: the one process that the probes are for does not run the file any more, which may have changed since.
func (p *exeProbes) ended() bool {
	var st syscall.Stat_t
	return p.pid != 0 && (syscall.Stat(fmt.Sprintf("/proc/%d/exe", p.pid), &st) != nil || !strings.HasPrefix(fileOf(p.id)+" ", changeID(&st)+" "))
}

// removed: st is p's file, seen through its container: no name leads to it any more.
func (p *exeProbes) removed(st *syscall.Stat_t) bool {
	var own syscall.Stat_t
	return st.Nlink == 0 && syscall.Fstat(int(p.file.Fd()), &own) == nil && own.Nlink == 0 && own.Size == st.Size && own.Mtim == st.Mtim && own.Ctim == st.Ctim
}

// probeExe attaches prog at these places of f, the file id that process pid runs (openExe): for every process that runs it, now and
// later, or for this one only (fileIDs.id). It keeps the file open, and with it the lease.
func probeExe(f *os.File, id, pid string, prog *ebpf.Program, at *link.UprobeMultiOptions, gone func()) (link.Link, error) {
	watchLeases()
	var st syscall.Stat_t
	if err := syscall.Fstat(int(f.Fd()), &st); err != nil {
		return nil, err
	}
	p := &exeProbes{id: id, prog: prog, node: [2]uint64{st.Dev, st.Ino}, gone: gone}
	if fileOf(id) != id {
		n, err := strconv.ParseUint(pid, 10, 32)
		if err != nil {
			return nil, err
		}
		p.pid, at.PID = uint32(n), uint32(n)
	}
	for _, o := range closeProbes(func(o *exeProbes) bool { // the second: the file has another ID since somebody ran touch or chmod on it, or deleted it
		return o.ended() || o.prog == prog && (o.node == p.node || o.removed(&st)) && o.pid == 0
	}) {
		if o.pid == 0 {
			go o.gone() // it can wait for a scan
		}
	}
	ex, err := link.OpenExecutable(fdPath(f))
	if err != nil {
		return nil, err
	}
	fd, err := unix.FcntlInt(f.Fd(), unix.F_DUPFD_CLOEXEC, 0)
	if err != nil {
		return nil, err
	}
	p.file = os.NewFile(uintptr(fd), f.Name())
	if p.Link, err = ex.UprobeMulti(nil, prog, at); err != nil {
		p.file.Close()
		return nil, err
	}
	probed.Lock()
	probed.all[p] = true
	probed.Unlock()
	if p.ended() { // since openExe, and endProbes may have been here before
		_ = p.Close()
		return nil, os.ErrNotExist
	}
	select {
	case probed.look <- unix.SIGIO: // somebody may have come before it was in all
	default:
	}
	return p, nil
}

// endProbes closes those for process pid, which has just started a program, if they were for the one before: what the new one writes
// over that file and starts, all in one process, would run with them.
// shortcut: the kernel needs up to 20 ms for this, and a program that has done all that by then can crash; a lease on files that are not
// root's would prevent it, when the collector gets CAP_LEASE.
func endProbes(pid uint32) {
	closeProbes(func(p *exeProbes) bool { return p.pid == pid && p.ended() })
}

// Close detaches the probes, then ends the lease. A second one does nothing.
func (p *exeProbes) Close() error {
	probed.Lock()
	here := probed.all[p]
	delete(probed.all, p)
	probed.Unlock()
	if !here {
		return nil
	}
	err := p.Link.Close()
	p.file.Close()
	return err
}

// closeProbes closes those for which is holds.
func closeProbes(is func(*exeProbes) bool) (closed []*exeProbes) {
	probed.Lock()
	for p := range probed.all {
		if is(p) {
			closed = append(closed, p)
		}
	}
	probed.Unlock()
	closeAll(closed...)
	return closed
}

// closeAll closes them side by side: each waits for the kernel, some 15 ms.
func closeAll[L link.Link](links ...L) {
	var all sync.WaitGroup
	for _, l := range links {
		if any(l) != nil {
			all.Go(func() { _ = l.Close() })
		}
	}
	all.Wait()
}

// letGo takes out of links (by fileID) those of files that no process has run for exeKept, and those for one process that has ended:
// the look at all processes at the time now did not find it (runs). seen has the last look that found each file (fileOf).
func letGo(links map[string]link.Link, seen map[string]time.Time, runs map[string]bool, now time.Time) (old []link.Link) {
	maps.DeleteFunc(seen, func(_ string, t time.Time) bool { return now.Sub(t) > exeKept })
	for id, l := range links {
		if file := fileOf(id); seen[file].IsZero() || id != file && !runs[id] {
			old = append(old, l)
			delete(links, id)
		}
	}
	return old
}

// watchLeases has a file's probes detached when somebody opens it for writing: the kernel sends a signal, which does not say for
// which file, and lets the other wait.
var watchLeases = sync.OnceFunc(func() {
	signal.Notify(probed.look, unix.SIGIO)
	go func() {
		for range probed.look {
			for _, p := range closeProbes(func(p *exeProbes) bool {
				kind, err := unix.FcntlInt(p.file.Fd(), unix.F_GETLEASE, 0)
				return leased(p.id) && (err != nil || kind != unix.F_RDLCK)
			}) {
				go p.gone()
			}
		}
	}()
})
