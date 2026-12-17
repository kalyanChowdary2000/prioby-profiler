// SPDX-License-Identifier: GPL-2.0
// Go gRPC client calls: one uprobe_multi link per executable on google.golang.org/grpc.(*ClientConn).Invoke,
// at its entry (cookie 0) and at each RET instruction (cookie 1). A call is keyed by its goroutine (the g
// register), so it is matched although the goroutine may wait and resume on another thread.
// The stack is the kernel's frame-pointer walk (Go keeps frame pointers): the profiler's unwinder cannot be
// tail-called from a uprobe_multi program (the kernel requires one attach type per program array).
#include "vmlinux.h"
#include <bpf/bpf_helpers.h>
#include <bpf/bpf_tracing.h>

char LICENSE[] SEC("license") = "GPL";

#define MAX_FRAMES 32

struct call {
  __u64 start; // entry time; the duration when sent
  __u32 pid;
  __u32 n; // frames in ip
  __u64 ip[MAX_FRAMES]; // leaf first: Invoke, its caller, ...
};

struct {
  __uint(type, BPF_MAP_TYPE_LRU_HASH);
  __uint(max_entries, 16384);
  __type(key, __u64); // g
  __type(value, struct call);
} calls SEC(".maps");

struct {
  __uint(type, BPF_MAP_TYPE_PERCPU_ARRAY);
  __uint(max_entries, 1);
  __type(key, int);
  __type(value, struct call);
} scratch SEC(".maps");

struct {
  __uint(type, BPF_MAP_TYPE_RINGBUF);
  __uint(max_entries, 1 << 22);
} events SEC(".maps");

const volatile __u32 self_pid = 0;

SEC("uprobe.multi/grpc_invoke")
int grpc_invoke(struct pt_regs *ctx)
{
  __u64 pid_tgid = bpf_get_current_pid_tgid();
  if ((__u32)(pid_tgid >> 32) == self_pid)
    return 0;
#if defined(__TARGET_ARCH_arm64)
  __u64 g = ((const struct user_pt_regs *)ctx)->regs[28];
#else
  __u64 g = ctx->r14;
#endif
  __u64 now = bpf_ktime_get_ns();
  struct call *c;

  if (bpf_get_attach_cookie(ctx) == 1) { // a RET: the call is over
    c = bpf_map_lookup_elem(&calls, &g);
    if (!c)
      return 0;
    c->start = now - c->start;
    bpf_ringbuf_output(&events, c, sizeof(*c), 0);
    bpf_map_delete_elem(&calls, &g);
    return 0;
  }

  c = bpf_map_lookup_elem(&calls, &g);
  // Entered again within 1 ms on the same goroutine: the stack grew (morestack) and Invoke restarted,
  // same call. An older entry is a call that never returned (a panic): replaced.
  if (c && now - c->start < 1000000)
    return 0;
  int zero = 0;
  c        = bpf_map_lookup_elem(&scratch, &zero);
  if (!c)
    return 0;
  c->start = now;
  c->pid   = pid_tgid >> 32;
  // At the entry the frame-pointer walk gives Invoke and then the caller's caller: the caller is only
  // in the return address (LR on arm64, the top of the stack on amd64), so it is put in by hand.
  long b = bpf_get_stack(ctx, &c->ip[1], sizeof(c->ip) - sizeof(c->ip[0]), BPF_F_USER_STACK);
  if (b < (long)sizeof(__u64))
    return 0;
  c->ip[0] = c->ip[1];
#if defined(__TARGET_ARCH_arm64)
  c->ip[1] = PT_REGS_RET(ctx);
#else
  if (bpf_probe_read_user(&c->ip[1], sizeof(__u64), (void *)PT_REGS_SP(ctx)))
    return 0;
#endif
  c->n = b / sizeof(__u64) + 1;
  bpf_map_update_elem(&calls, &g, c, BPF_ANY);
  return 0;
}
