// SPDX-License-Identifier: GPL-2.0
// CPU run-queue delay: the time a thread waited on a run queue (after a wakeup or a preemption)
// before this run, charged to the stack it resumes in. It is the growth of the kernel's own
// sched_info.run_delay (CONFIG_SCHED_INFO, /proc/<tid>/schedstat), which the scheduler adds before
// finish_task_switch runs as the new thread; a kprobe there, because only a kprobe can hand the
// stack to the profiler's trampoline. Not timed: kernel threads.
#include "vmlinux.h"
#include <bpf/bpf_helpers.h>
#include <bpf/bpf_tracing.h>
#include <bpf/bpf_core_read.h>
#include "waits.h"

char LICENSE[] SEC("license") = "GPL";

// run_delay at the thread's last run, plus 1 (0: not seen yet).
struct {
  __uint(type, BPF_MAP_TYPE_TASK_STORAGE);
  __uint(map_flags, BPF_F_NO_PREALLOC);
  __type(key, int);
  __type(value, __u64);
} seen SEC(".maps");

// The x86 vmlinux.h has sched_info empty: a local view, relocated by CO-RE.
struct sched_info___rq {
  unsigned long pcount; // runs so far
  unsigned long long run_delay;
} __attribute__((preserve_access_index));

struct task_struct___rq {
  struct sched_info___rq sched_info;
} __attribute__((preserve_access_index));

SEC("kprobe/finish_task_switch")
int switch_in(struct pt_regs *ctx)
{
  struct task_struct *t = bpf_get_current_task_btf();
  __u32 pid = cur_pid();
  if (!t->mm || !pid || pid == self_pid) // a kernel thread; the collector
    return 0;
  __u64 *v = bpf_task_storage_get(&seen, t, 0, BPF_LOCAL_STORAGE_GET_F_CREATE);
  if (!v)
    return 0;
  struct sched_info___rq *si = &((struct task_struct___rq *)t)->sched_info;
  __u64 rd = si->run_delay;
  // First sight of a thread that ran before: its run_delay holds waits from before we looked.
  __u64 base = *v ? *v - 1 : si->pcount > 1 ? rd : 0;
  *v = rd + 1;
  if (rd <= base)
    return 0;
  return wait_done(ctx, pid, rd - base, 0);
}
