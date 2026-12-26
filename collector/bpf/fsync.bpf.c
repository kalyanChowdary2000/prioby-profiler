// SPDX-License-Identifier: GPL-2.0
// fsync waits: times each fsync, fdatasync, msync and write to an O_SYNC file per thread and, on return, hands
// it to waits.h like the other waits: walked to the stream's budget, the others summed exactly.
// All of them end in vfs_fsync_range, but fsync and fdatasync are hooked at the system call too: it is in the same
// source file, and Ubuntu's 7.0 kernel has a copy of vfs_fsync_range compiled into them, which no probe sees.
#include "vmlinux.h"
#include <bpf/bpf_helpers.h>
#include <bpf/bpf_tracing.h>
#include <bpf/bpf_core_read.h>
#include "waits.h"

// GPL-compatible: required by the kernel for the helpers used here and by the
// trampoline we tail-call into.
char LICENSE[] SEC("license") = "GPL";

// More on large hosts (probes.go sizeMaps): the 4,096 threads that a return probe has room for, and what the LRU keeps aside.
struct {
  __uint(type, BPF_MAP_TYPE_LRU_HASH);
  __uint(max_entries, 8192);
  __type(key, __u32); // thread id
  __type(value, struct wait_start);
} fs_start SEC(".maps");

SEC("kprobe/sys_fsync") // and sys_fdatasync
int sync_enter(struct pt_regs *ctx)
{
  wait_begin(ctx, &fs_start, 0, WAIT_OUTER);
  return 0;
}

#define OVERLAYFS_MAGIC 0x794c7630

SEC("kprobe/vfs_fsync_range")
int BPF_KPROBE(fsync_enter, struct file *f)
{
  // overlayfs (a container's own files) calls vfs_fsync_range again for the real file
  __u32 nests = BPF_CORE_READ(f, f_inode, i_sb, s_magic) == OVERLAYFS_MAGIC ? WAIT_NESTS : WAIT_ALONE;
  wait_begin(ctx, &fs_start, 0, nests);
  return 0;
}

SEC("kretprobe/vfs_fsync_range") // and the system calls
int fsync_exit(struct pt_regs *ctx)
{
  struct wait_start s;
  return wait_end(ctx, &fs_start, &s) ? wait_done(ctx, cur_pid(), s.ns, 0) : 0;
}
