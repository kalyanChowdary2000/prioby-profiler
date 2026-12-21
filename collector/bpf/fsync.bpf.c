// SPDX-License-Identifier: GPL-2.0
// fsync waits: times each fsync, fdatasync and msync (vfs_fsync_range) per thread and, on return, hands
// it to waits.h like the other waits: walked to the stream's budget, the others summed exactly.
#include "vmlinux.h"
#include <bpf/bpf_helpers.h>
#include "waits.h"

// GPL-compatible: required by the kernel for the helpers used here and by the
// trampoline we tail-call into.
char LICENSE[] SEC("license") = "GPL";

struct {
  __uint(type, BPF_MAP_TYPE_LRU_HASH);
  __uint(max_entries, 16384);
  __type(key, __u32); // thread id
  __type(value, __u64); // start, ns
} fs_start SEC(".maps");

SEC("kprobe/fsync_enter")
int fsync_enter(void *ctx)
{
  __u64 pt  = bpf_get_current_pid_tgid();
  if ((__u32)(pt >> 32) == self_pid)
    return 0;
  __u32 tid = (__u32)pt;
  __u64 now = bpf_ktime_get_ns();
  bpf_map_update_elem(&fs_start, &tid, &now, BPF_ANY);
  return 0;
}

SEC("kretprobe/fsync_exit")
int fsync_exit(void *ctx)
{
  __u64 pt   = bpf_get_current_pid_tgid();
  __u32 tid  = (__u32)pt;
  __u64 *beg = bpf_map_lookup_elem(&fs_start, &tid);
  if (!beg) {
    start_gone(pt >> 32);
    return 0;
  }
  __u64 dur = bpf_ktime_get_ns() - *beg;
  bpf_map_delete_elem(&fs_start, &tid);
  return wait_done(ctx, pt >> 32, dur, 0);
}
