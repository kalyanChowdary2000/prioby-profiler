// SPDX-License-Identifier: GPL-2.0
// Lock waits: the time a thread sleeps in a futex wait (futex_wait: FUTEX_WAIT, WAIT_BITSET;
// futex_lock_pi: LOCK_PI, LOCK_PI2; futex_wait_requeue_pi; futex_waitv; on kernels without these
// functions, do_futex filtered by op), charged to the stack it waited in.
// Every blocking lock, condition variable and semaphore of C, C++, Rust, Java, .NET, Python and
// Ruby ends in one. Not timed: waits that ran out (-ETIMEDOUT: a timed sleep, not a wait for a
// lock), and waits ended by a client library's writer thread (net.bpf.c's hand-off threads):
// prioby_net already has that wait, as a network round under the caller. The futex waits the Go
// runtime makes itself in a known Go process (idle threads) are summed as op 1, go-idle, unwound never.
#include "vmlinux.h"
#include <bpf/bpf_helpers.h>
#include <bpf/bpf_tracing.h>
#include <bpf/bpf_core_read.h>
#include "waits.h"

char LICENSE[] SEC("license") = "GPL";

struct {
  __uint(type, BPF_MAP_TYPE_LRU_HASH);
  __uint(max_entries, 16384);
  __type(key, __u32); // thread id
  __type(value, __u64); // start, ns
} lk_start SEC(".maps");

struct comm {
  char c[16];
};

// Thread names of client-library writer threads (the collector fills it with net's list).
struct {
  __uint(type, BPF_MAP_TYPE_HASH);
  __uint(max_entries, 64);
  __type(key, struct comm);
  __type(value, __u8);
} handoff SEC(".maps");

// Threads woken by a hand-off thread during their current wait.
struct {
  __uint(type, BPF_MAP_TYPE_LRU_HASH);
  __uint(max_entries, 16384);
  __type(key, __u32);
  __type(value, __u8);
} handed SEC(".maps");

// Go processes, learned by the collector from the stacks of idle Go runtime waits (waits.go goIdle).
// shortcut: a reused pid of a static non-Go binary has its own waits dropped until the LRU evicts it.
struct {
  __uint(type, BPF_MAP_TYPE_LRU_HASH);
  __uint(max_entries, 4096);
  __type(key, __u32); // process id
  __type(value, __u8);
} go_pids SEC(".maps");

#define ETIMEDOUT 110

static __always_inline void begin(void)
{
  __u64 pt = bpf_get_current_pid_tgid();
  if ((__u32)(pt >> 32) == self_pid)
    return;
  __u32 tid = (__u32)pt;
  __u64 now = bpf_ktime_get_ns();
  bpf_map_update_elem(&lk_start, &tid, &now, BPF_ANY);
}

// Only where futex_wait is not a function of its own (waits.go).
SEC("kprobe/do_futex")
int BPF_KPROBE(futex_enter, void *uaddr, int op)
{
  switch (op & 127) { // FUTEX_CMD_MASK: without PRIVATE and CLOCK_REALTIME
  case 0: // FUTEX_WAIT
  case 6: // FUTEX_LOCK_PI
  case 9: // FUTEX_WAIT_BITSET
  case 11: // FUTEX_WAIT_REQUEUE_PI
  case 13: // FUTEX_LOCK_PI2
    begin();
  }
  return 0;
}

// futex_wait, futex_lock_pi, futex_wait_requeue_pi, sys_futex_waitv: no kretprobe on every wake.
SEC("kprobe/futex_wait")
int wait_enter(void *ctx)
{
  begin();
  return 0;
}

// A wait of a Go process made from its executable's code: the runtime's own futex (cgo calls wait in
// libc, outside it). Nearly always an idle thread; runtime.lock2 contention lands here too.
static __always_inline bool go_runtime(__u32 pid)
{
  if (!bpf_map_lookup_elem(&go_pids, &pid))
    return false;
  struct task_struct *t = bpf_get_current_task_btf();
  __u64 pc = PT_REGS_IP_CORE((struct pt_regs *)bpf_task_pt_regs(t));
  return pc >= BPF_CORE_READ(t, mm, start_code) && pc < BPF_CORE_READ(t, mm, end_code);
}

SEC("kretprobe/do_futex")
int BPF_KRETPROBE(futex_exit, long ret)
{
  __u64 pt   = bpf_get_current_pid_tgid();
  __u32 tid  = (__u32)pt;
  __u64 *beg = bpf_map_lookup_elem(&lk_start, &tid);
  if (!beg) {
    start_gone(pt >> 32);
    return 0;
  }
  __u64 dur = bpf_ktime_get_ns() - *beg;
  bpf_map_delete_elem(&lk_start, &tid);
  if (bpf_map_lookup_elem(&handed, &tid)) {
    bpf_map_delete_elem(&handed, &tid);
    return 0;
  }
  if ((int)ret == -ETIMEDOUT)
    return 0;
  if (go_runtime(pt >> 32)) {
    fast_add(pt >> 32, dur, 1);
    return 0;
  }
  return wait_done(ctx, pt >> 32, dur, 0);
}

// futex_q is internal to the kernel (not in the x86 header): a local view, relocated by CO-RE.
struct futex_q___task {
  struct task_struct *task;
} __attribute__((preserve_access_index));

SEC("kprobe/futex_wake_mark") // kernel 5.16+
int BPF_KPROBE(wake_enter, void *wake_q, struct futex_q___task *q)
{
  struct comm me = {};
  bpf_get_current_comm(&me.c, sizeof(me.c));
  if (!bpf_map_lookup_elem(&handoff, &me))
    return 0;
  __u32 tid = BPF_CORE_READ(q, task, pid);
  if (!bpf_map_lookup_elem(&lk_start, &tid))
    return 0;
  __u8 one = 1;
  bpf_map_update_elem(&handed, &tid, &one, BPF_ANY);
  return 0;
}
