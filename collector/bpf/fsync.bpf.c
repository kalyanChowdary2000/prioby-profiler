// SPDX-License-Identifier: GPL-2.0
// fsync smoke probe: times each fsync/fdatasync per thread and, on return, hands the
// duration to the profiler's kprobe__external trampoline, which unwinds the user stack.
#include "vmlinux.h"
#include <bpf/bpf_helpers.h>

// GPL-compatible: required by the kernel for the helpers used here and by the
// trampoline we tail-call into.
char LICENSE[] SEC("license") = "GPL";

// Slot 0 holds the profiler's kprobe__external program (inserted from Go).
struct {
  __uint(type, BPF_MAP_TYPE_PROG_ARRAY);
  __uint(max_entries, 1);
  __type(key, __u32);
  __type(value, __u32);
} progs SEC(".maps");

// Replaced at load time by the trampoline's own ext_probe_value map.
struct {
  __uint(type, BPF_MAP_TYPE_PERCPU_ARRAY);
  __uint(max_entries, 1);
  __type(key, int);
  __type(value, __u64);
} ext_probe_value SEC(".maps");

struct {
  __uint(type, BPF_MAP_TYPE_LRU_HASH);
  __uint(max_entries, 16384);
  __type(key, __u32); // thread id
  __type(value, __u64); // start, ns
} fs_start SEC(".maps");

const volatile __u32 self_pid = 0;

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
  __u32 tid  = (__u32)bpf_get_current_pid_tgid();
  __u64 *beg = bpf_map_lookup_elem(&fs_start, &tid);
  if (!beg)
    return 0;
  __u64 dur = bpf_ktime_get_ns() - *beg;
  bpf_map_delete_elem(&fs_start, &tid);

  int k     = 0;
  __u64 *v  = bpf_map_lookup_elem(&ext_probe_value, &k);
  if (!v)
    return 0;
  *v = dur;
  bpf_tail_call(ctx, &progs, 0); // does not return on success
  return 0;
}
