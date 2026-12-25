// SPDX-License-Identifier: GPL-2.0
// Call counter (plan P3): a uprobe on the entry of each named user function counts
// calls per (process, function). No stack is unwound: one map increment per call.
// One uprobe_multi link per executable (kernel >= 6.6); the function's index in the -calls list
// arrives as the attach cookie.
#include "vmlinux.h"
#include <bpf/bpf_helpers.h>
#include <bpf/bpf_core_read.h>
#include "pid.h"
#include "ownstack.h"

// GPL-compatible: required by the kernel for the helpers used here.
char LICENSE[] SEC("license") = "GPL";

struct call_key {
  __u32 pid; // process
  __u32 fn;  // index into the -calls list
};

// Per-CPU, so concurrent calls on different CPUs do not contend; LRU, so the map stays
// bounded (the least recently counted process/function pair is evicted when full).
struct {
  __uint(type, BPF_MAP_TYPE_LRU_PERCPU_HASH);
  __uint(max_entries, 16384);
  __type(key, struct call_key);
  __type(value, __u64);
} calls SEC(".maps");

SEC("uprobe.multi/call_enter")
int call_enter(void *ctx)
{
  __u64 cookie = bpf_get_attach_cookie(ctx);
  OWN_STACK(ctx, cookie);
  struct call_key k = {.pid = cur_pid(), .fn = cookie};
  __u64 one = 1, *n = bpf_map_lookup_elem(&calls, &k);
  if (!n) {
    if (!bpf_map_update_elem(&calls, &k, &one, BPF_NOEXIST))
      return 0;
    n = bpf_map_lookup_elem(&calls, &k); // another CPU made the entry meanwhile
  }
  if (n) // atomic: this program can be preempted, and the next thread on this CPU counts in the same value
    __sync_fetch_and_add(n, 1);
  return 0;
}
