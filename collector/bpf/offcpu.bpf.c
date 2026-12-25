// SPDX-License-Identifier: GPL-2.0
// Off-CPU time: how long a thread was blocked, whatever for (a system call, a page fault, a lock, a sleep), until it ran
// again, charged to the stack it blocked in, which is the one it comes back to. A thread that only made room for another
// one was not blocked: that wait is the run queue's (runq.bpf.c). Not timed: kernel threads.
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
  __type(value, __u64); // when it left its CPU
} asleep SEC(".maps");

struct task_struct___old { // before kernel 5.14
  volatile long state;
} __attribute__((preserve_access_index));

#define TASK_DEAD 0x80

SEC("tp_btf/sched_switch") // runs as the thread that leaves, before the switch
int BPF_PROG(switch_out, bool preempt, struct task_struct *prev)
{
  if (!prev->mm)
    return 0;
  __u32 tid = prev->pid;
  long state = bpf_core_field_exists(prev->__state) ? prev->__state : ((struct task_struct___old *)prev)->state;
  __u64 now  = bpf_ktime_get_ns();
  if (preempt || !state || state & TASK_DEAD)
    bpf_map_delete_elem(&asleep, &tid); // left over if the kernel skipped switch_in
  else
    bpf_map_update_elem(&asleep, &tid, &now, BPF_ANY);
  return 0;
}

SEC("kprobe/finish_task_switch") // the end of the switch, as the thread that comes; only a kprobe can hand its stack on
int switch_in(struct pt_regs *ctx)
{
  __u32 tid = bpf_get_current_pid_tgid();
  __u64 *at = bpf_map_lookup_elem(&asleep, &tid);
  if (!at)
    return 0;
  __u64 ns = bpf_ktime_get_ns() - *at;
  bpf_map_delete_elem(&asleep, &tid);
  __u32 pid = cur_pid();
  return pid && pid != self_pid ? wait_done(ctx, pid, ns, 0) : 0;
}
