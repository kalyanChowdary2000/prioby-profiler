// SPDX-License-Identifier: GPL-2.0
// Runs at each CPU sample, before the profiler's own program. That one drops the samples of a process that it has not read yet:
// the first one of each. A process that a server forks for one connection (PostgreSQL) seldom has another. cpu.go counts them.
#include "vmlinux.h"
#include <bpf/bpf_helpers.h>
#include <bpf/bpf_core_read.h>
#include <bpf/bpf_endian.h>
#include "pid.h"

char LICENSE[] SEC("license") = "GPL";

// The profiler's own map, put in its place at load time: what each process has mapped, with an entry at page 0 once it is read.
struct pid_page {
  __u32 prefixlen;
  __be32 pid;
  __be64 page;
};
struct pid_mapped {
  __u64 file;
  __u64 bias;
};
struct {
  __uint(type, BPF_MAP_TYPE_LPM_TRIE);
  __uint(map_flags, BPF_F_NO_PREALLOC);
  __uint(max_entries, 1);
  __type(key, struct pid_page);
  __type(value, struct pid_mapped);
} pid_page_to_mapping_info SEC(".maps");

// Slot 0 holds the profiler's program.
struct {
  __uint(type, BPF_MAP_TYPE_PROG_ARRAY);
  __uint(max_entries, 1);
  __type(key, __u32);
  __type(value, __u32);
} own SEC(".maps");

struct unread {
  __u32 pid;
  __u32 parent; // it may have ended when the collector looks at it, its parent seldom has
  char comm[16];
};
struct {
  __uint(type, BPF_MAP_TYPE_RINGBUF);
  __uint(max_entries, 1 << 16);
} unread SEC(".maps");

#define PF_KTHREAD 0x00200000

// The profiler takes the samples of a kernel thread and of a 32-bit program without reading it, so they are not lost.
static __always_inline bool never_read(struct task_struct *t)
{
  struct mm_struct *mm = BPF_CORE_READ(t, mm); // none: the program is ending
  return BPF_CORE_READ(t, flags) & PF_KTHREAD || (mm && BPF_CORE_READ(mm, task_size) <= 1ULL << 32);
}

SEC("perf_event")
int sample(void *ctx)
{
  struct task_struct *t = (void *)bpf_get_current_task();
  struct unread e       = {.pid = cur_pid()};
  struct pid_page k     = {.prefixlen = 96, .pid = bpf_htonl(e.pid)};
  if (e.pid && !bpf_map_lookup_elem(&pid_page_to_mapping_info, &k) && !never_read(t)) {
    e.parent = pid_of(BPF_CORE_READ(t, real_parent));
    bpf_get_current_comm(e.comm, sizeof(e.comm));
    bpf_ringbuf_output(&unread, &e, sizeof(e), 0);
  }
  bpf_tail_call(ctx, &own, 0); // does not return on success
  return 0;
}
