// SPDX-License-Identifier: GPL-2.0
// CPU run-queue delay: from a thread's wakeup (sched_wakeup, sched_wakeup_new) to when it runs,
// charged to the stack it resumes in. The end is a kprobe on finish_task_switch (it runs as the
// new thread, right after sched_switch), because only a kprobe can hand the stack to the
// profiler's trampoline. Not timed: kernel threads, and threads put back on the run queue
// without a wakeup (preempted while running).
#include "vmlinux.h"
#include <bpf/bpf_helpers.h>
#include <bpf/bpf_tracing.h>
#include "waits.h"

char LICENSE[] SEC("license") = "GPL";

// Not LRU: these run on every wakeup and switch, and an LRU update takes a lock shared by all CPUs.
// Every woken thread runs (and is deleted) soon; when the map is full, a wakeup is not timed.
struct {
  __uint(type, BPF_MAP_TYPE_HASH);
  __uint(max_entries, 65536);
  __type(key, __u32); // thread id
  __type(value, __u64); // woken at, ns
} woken SEC(".maps");

// tp_btf: the task's fields are read directly (typed by BTF), cheaper than bpf_probe_read.
static __always_inline int on_wake(struct task_struct *p)
{
  if (!p->mm || p->tgid == self_pid) // a kernel thread; the collector
    return 0;
  __u32 tid = p->pid;
  __u64 now = bpf_ktime_get_ns();
  bpf_map_update_elem(&woken, &tid, &now, BPF_ANY);
  return 0;
}

SEC("tp_btf/sched_wakeup")
int BPF_PROG(wakeup, struct task_struct *p)
{
  return on_wake(p);
}

SEC("tp_btf/sched_wakeup_new")
int BPF_PROG(wakeup_new, struct task_struct *p)
{
  return on_wake(p);
}

// A thread that switches out is not waiting since a wakeup any more (it was woken while still
// running): forget it, or its next run would be charged from that old wakeup.
SEC("tp_btf/sched_switch")
int BPF_PROG(switch_out, bool preempt, struct task_struct *prev)
{
  __u32 tid = prev->pid;
  if (bpf_map_lookup_elem(&woken, &tid)) // a lookup takes no lock; a delete does
    bpf_map_delete_elem(&woken, &tid);
  return 0;
}

SEC("kprobe/finish_task_switch")
int switch_in(struct pt_regs *ctx)
{
  __u64 pt  = bpf_get_current_pid_tgid();
  __u32 tid = (__u32)pt;
  __u64 *at = bpf_map_lookup_elem(&woken, &tid);
  if (!at)
    return 0;
  __u64 dur = bpf_ktime_get_ns() - *at;
  bpf_map_delete_elem(&woken, &tid);
  return wait_done(ctx, pt >> 32, dur, 0);
}
