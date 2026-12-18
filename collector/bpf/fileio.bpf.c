// SPDX-License-Identifier: GPL-2.0
// File reads and writes: read, pread64, readv, preadv (op 0) and write, pwrite64, writev, pwritev
// (op 1) on regular files, timed in vfs_read/vfs_readv/vfs_write/vfs_writev and charged to the
// stack that made the call. Sockets, pipes and ttys are not regular files and are skipped, and so
// are the kernel's own files (/proc, /sys, cgroups, tracing): they are not disk. io_uring and
// mmap'ed files are not seen.
#include "vmlinux.h"
#include <bpf/bpf_helpers.h>
#include <bpf/bpf_tracing.h>
#include <bpf/bpf_core_read.h>
#include "waits.h"

char LICENSE[] SEC("license") = "GPL";

struct io_wait {
  __u64 start;
  __u32 op;
  __u32 pad;
};

struct {
  __uint(type, BPF_MAP_TYPE_LRU_HASH);
  __uint(max_entries, 16384);
  __type(key, __u32); // thread id
  __type(value, struct io_wait);
} io_start SEC(".maps");

#define S_IFMT 0170000
#define S_IFREG 0100000

static __always_inline int pseudo_fs(unsigned long magic)
{
  switch (magic) {
  case 0x9fa0: // proc
  case 0x62656572: // sysfs
  case 0x27e0eb: // cgroup
  case 0x63677270: // cgroup2
  case 0x64626720: // debugfs
  case 0x74726163: // tracefs
  case 0x73636673: // securityfs
  case 0xcafe4a11: // bpf
    return 1;
  }
  return 0;
}

static __always_inline void begin(struct file *f, __u32 op)
{
  __u64 pt = bpf_get_current_pid_tgid();
  if ((__u32)(pt >> 32) == self_pid)
    return;
  struct inode *ino = BPF_CORE_READ(f, f_inode);
  if ((BPF_CORE_READ(ino, i_mode) & S_IFMT) != S_IFREG || pseudo_fs(BPF_CORE_READ(ino, i_sb, s_magic)))
    return;
  __u32 tid    = (__u32)pt;
  struct io_wait io = {.start = bpf_ktime_get_ns(), .op = op};
  bpf_map_update_elem(&io_start, &tid, &io, BPF_ANY);
}

SEC("kprobe/vfs_read") // and vfs_readv
int BPF_KPROBE(read_enter, struct file *f)
{
  begin(f, 0);
  return 0;
}

SEC("kprobe/vfs_write") // and vfs_writev
int BPF_KPROBE(write_enter, struct file *f)
{
  begin(f, 1);
  return 0;
}

SEC("kretprobe/vfs_read") // and the other three
int io_exit(struct pt_regs *ctx)
{
  __u64 pt      = bpf_get_current_pid_tgid();
  __u32 tid     = (__u32)pt;
  struct io_wait *io = bpf_map_lookup_elem(&io_start, &tid);
  if (!io)
    return 0;
  __u64 dur = bpf_ktime_get_ns() - io->start;
  __u32 op  = io->op;
  bpf_map_delete_elem(&io_start, &tid);
  return wait_done(ctx, pt >> 32, dur, op);
}
