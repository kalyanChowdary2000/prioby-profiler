package main

import (
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// Where a program lies, from the mounts that its process sees: Docker, containerd with a volume, one whose mount point has a space.
func TestMountUnder(t *testing.T) {
	mounts := mountsOf(`503 430 0:54 / / rw,relatime - overlay overlay rw,lowerdir=/var/lib/x/113/fs:/var/lib/x/36/fs,upperdir=/var/lib/x/114/fs,workdir=/var/lib/x/114/work,nouserxattr
520 503 0:88 / /proc rw,nosuid,nodev,noexec,relatime - proc proc rw
521 503 254:1 /srv/bin /app rw,relatime master:1 - ext4 /dev/vda1 rw,discard
522 503 0:91 / /my\040disk rw - tmpfs tmpfs rw,size=65536k
523 503 0:54 /opt/tool /tool ro - overlay overlay rw,lowerdir=/var/lib/x/36/fs,upperdir=/var/lib/x/114/fs
524 503 0:99 / /view ro - overlay overlay ro,lowerdir=/a:/b
525 503 0:98 / /view/later rw - overlay overlay rw,lowerdir=/a,upperdir=/first
527 503 0:53 /rvf/app /srv/one ro - btrfs /dev/loop0 rw
526 503 0:97 / /view/later rw - overlay overlay rw,lowerdir+=/a,lowerdir+=/b,upperdir=/second
not a mount
`)
	for path, want := range map[string]mount{
		"/usr/bin/app":     {"/", "/", "overlay", "/var/lib/x/114/fs", "/var/lib/x/113/fs:/var/lib/x/36/fs"},
		"/apps/app":        {"/", "/", "overlay", "/var/lib/x/114/fs", "/var/lib/x/113/fs:/var/lib/x/36/fs"},
		"/app/server":      {"/app", "/srv/bin", "ext4", "", ""},
		"/my disk/app":     {"/my disk", "/", "tmpfs", "", ""},
		"/srv/one":         {"/srv/one", "/rvf/app", "btrfs", "", ""},
		"/tool/app":        {"/tool", "/opt/tool", "overlay", "/var/lib/x/114/fs", "/var/lib/x/36/fs"},
		"/view/app":        {"/view", "/", "overlay", "", "/a:/b"},
		"/view/later/app":  {"/view/later", "/", "overlay", "/second", ":/a:/b"},
		"/view/lateral/ap": {"/view", "/", "overlay", "", "/a:/b"},
	} {
		if got := mountUnder(mounts, path); got != want {
			t.Errorf("%s: %+v, want %+v", path, got, want)
		}
	}
	if got := mountUnder(nil, "/x"); got != (mount{}) {
		t.Errorf("no mounts: %+v", got)
	}
}

func TestFileOf(t *testing.T) {
	for id, want := range map[string]string{
		"ino 1 size 2 mtime 3":                        "ino 1 size 2 mtime 3",
		"ino 1 size 2 mtime 3 image":                  "ino 1 size 2 mtime 3 image",
		"pid 4, ino 1 size 2 mtime 3 in /a, pid 5, b": "ino 1 size 2 mtime 3 in /a, pid 5, b",
	} {
		if got := fileOf(id); got != want {
			t.Errorf("fileOf(%q) = %q", id, got)
		}
	}
}

// A program on a disk: what tells it apart, and what probes it can have.
func TestFileID(t *testing.T) {
	st := syscall.Stat_t{Dev: unix.Mkdev(250, 1), Ino: 1, Size: 2, Mtim: unixTime(3), Ctim: unixTime(4)}
	roots := fileIDs{}.id(&st, "7")
	if roots != "ino 1 size 2 mtime 3 ctime 4 on 250:1" || !leased(roots) {
		t.Errorf("root's file: %q", roots)
	}
	st.Uid = 1000
	if id := (fileIDs{}).id(&st, "7"); id != "pid 7, "+roots || leased(id) {
		t.Errorf("a user's file: %q", id)
	}
	if id := statID(&st) + " image"; leased(id) {
		t.Errorf("%q needs no lease", id)
	}
}

func unixTime(ns int64) syscall.Timespec { return syscall.NsecToTimespec(ns) }

// A container's program is opened where it lies on the host, in the writable layer or in one of the image's: that file or none, and
// not through a link.
func TestInLayer(t *testing.T) {
	dir := t.TempDir()
	file := filepath.Join(dir, "app")
	code, err := os.ReadFile("/proc/self/exe")
	if err != nil {
		t.Skip("needs /proc")
	}
	other, linked := filepath.Join(dir, "other"), filepath.Join(dir, "linked") // layers with another file at that path, with a link to it
	for _, err := range []error{
		os.WriteFile(file, code, 0o755), os.MkdirAll(other+dir, 0o755), os.WriteFile(other+file, code, 0o755),
		os.MkdirAll(linked+filepath.Dir(dir), 0o755), os.Symlink(dir, linked+dir),
	} {
		if err != nil {
			t.Fatal(err)
		}
	}
	if _, err := os.Stat(hostRoot + file); err != nil {
		t.Skip("the first process has other files: ", err)
	}
	pid := strconv.Itoa(startFile(t, file, "version").pid)
	ns, _ := os.Readlink("/proc/" + pid + "/ns/mnt")
	var st syscall.Stat_t
	if err := syscall.Stat(file, &st); err != nil {
		t.Fatal(err)
	}
	image, own := statID(&st)+" image", changeID(&st)+" in /"+file
	for _, c := range []struct {
		upper, lower, id string
		found            bool
	}{
		{"", other + ":" + linked + ":/", image, true},
		{"", other + ":" + linked + ":not-seen", image, false},
		{"/", "", own, true},
		{"/", "", "pid " + pid + ", " + own, true},
		{"/", "", strings.Replace(own, " ctime ", " ctime 1", 1), false},
		{other, "", own, false},
		{linked, "", own, false},
	} {
		f := fileIDs{ns: {{at: "/", root: "/", fs: "overlay", upper: c.upper, lower: c.lower}}}.inLayer(pid, c.id)
		var got syscall.Stat_t
		if f != nil {
			_ = syscall.Fstat(int(f.Fd()), &got)
			f.Close()
		}
		if (f != nil) != c.found || c.found && got.Ino != st.Ino {
			t.Errorf("%+v: found %v, inode %d, want %d", c, f != nil, got.Ino, st.Ino)
		}
	}
}

// A ring that fills fast is read before it is half full, a quiet one only with the others.
func TestUntilQuarter(t *testing.T) {
	const ring = 4 << 20
	for _, c := range []struct {
		perSec   int
		min, max time.Duration
	}{
		{0, time.Hour, time.Duration(1<<63 - 1)},
		{26_000, ringPause, time.Second},
		{1_300_000, 5 * time.Millisecond, 10 * time.Millisecond},
	} {
		if d := untilQuarter(ringPause, c.perSec/int(time.Second/ringPause)*112, ring); d < c.min || d > c.max {
			t.Errorf("%d records a second: %v", c.perSec, d)
		}
	}
}
