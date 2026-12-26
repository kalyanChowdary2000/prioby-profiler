// SPDX-License-Identifier: GPL-2.0
// Runs at each CPU sample, before the profiler's own program. That one drops the samples of a process that it has not read yet:
// the first one of each. A process that a server forks for one connection (PostgreSQL) seldom has another. cpu.go counts them.
// It also walks the JavaScript frames of Bun, which that one does not know: bun.go names them.
#include "vmlinux.h"
#include <bpf/bpf_helpers.h>
#include <bpf/bpf_core_read.h>
#include <bpf/bpf_tracing.h>
#include <bpf/bpf_endian.h>
#include "pid.h"
#include "bun.h"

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

#define BUN_FRAMES 48
struct bun_frame {
  __u64 pc, block, callee, args;
  __u64 exec, provider, range, jit; // exec 0: not JavaScript
};
struct bun_sample {
  __u64 at;
  __u64 lr; // arm64: the return address of a function without a frame of its own
  __u32 pid, cpu, n, pad;
  struct bun_frame f[BUN_FRAMES];
  __u64 b[5], exec; // of the frame that is read; not on the stack, where the kernel's checker follows every value they can have
  __u8 type;
};
struct {
  __uint(type, BPF_MAP_TYPE_PERCPU_ARRAY);
  __uint(max_entries, 1);
  __type(key, __u32);
  __type(value, struct bun_sample);
} bun_next SEC(".maps");
struct {
  __uint(type, BPF_MAP_TYPE_RINGBUF);
  __uint(max_entries, 1 << 20); // 1 MiB: 340 of the longest
} bun_samples SEC(".maps");

#if defined(__TARGET_ARCH_x86)
#define IN_USER(r) (*(volatile __u64 *)&(r)->cs & 3) // the checker wants all 8 bytes
#define FP_OF(r) ((r)->bp)
#define LR_OF(r) 0
#else
#define IN_USER(r) (((r)->pstate & 0xf) == 0)
#define FP_OF(r) ((r)->regs[29])
#define LR_OF(r) ((r)->regs[30])
#endif
#define ADDR(x) ((x) & 0x0000ffffffffffffULL) // without the signature that arm64 can put into a return address

static __always_inline void walk_bun(struct bpf_perf_event_data *ctx, __u32 pid, __u32 cpu)
{
  __u32 zero           = 0;
  struct bun *o        = bpf_map_lookup_elem(&buns, &pid);
  struct bun_sample *s = o ? bpf_map_lookup_elem(&bun_next, &zero) : 0;
  if (!s)
    return;
  __u64 pc, fp;
  if (IN_USER(&ctx->regs)) {
    pc = PT_REGS_IP(&ctx->regs), fp = FP_OF(&ctx->regs), s->lr = LR_OF(&ctx->regs);
  } else if (bpf_core_enum_value_exists(enum bpf_func_id, BPF_FUNC_task_pt_regs)) { // 5.15
    struct pt_regs u;
    if (bpf_probe_read_kernel(&u, sizeof(u), (void *)bpf_task_pt_regs(bpf_get_current_task_btf())))
      return;
#if defined(__TARGET_ARCH_x86)
    pc = u.ip, fp = u.bp, s->lr = 0;
#else
    pc = u.pc, fp = u.regs[29], s->lr = u.regs[30];
#endif
  } else {
    return;
  }
  s->at = bpf_ktime_get_ns(), s->pid = pid, s->cpu = cpu;
  __u32 n = 0;
  for (__u32 i = 0; i < BUN_FRAMES; i++) {
    if (fp < 4096 || fp & 7 || bpf_probe_read_user(s->b, sizeof(s->b), (void *)fp))
      break;
    struct bun_frame *f = &s->f[i];
    __u64 block         = s->b[2];
    f->pc = pc, f->block = block, f->callee = s->b[3], f->args = s->b[4], f->exec = f->provider = f->range = f->jit = 0;
    if (o->block && block > 1ULL << 30 && block < 1ULL << 48 && !(block & 7) && !bpf_probe_read_user(&s->type, 1, (void *)(block + 5)) && s->type == o->block &&
        !bpf_probe_read_user(&s->exec, 8, (void *)(block + o->owner)) && s->exec && !bpf_probe_read_user(&f->provider, 16, (void *)(s->exec + o->source))) {
      f->exec = s->exec;
      bpf_probe_read_user(&f->jit, 8, (void *)(block + o->jit));
    }
    n          = i + 1;
    __u64 next = s->b[0];
    if (next <= fp)
      break;
    pc = ADDR(s->b[1]), fp = next;
  }
  s->n = n;
  if (n <= BUN_FRAMES) // read after the profiler's own stack has come: nobody to wake
    bpf_ringbuf_output(&bun_samples, s, offsetof(struct bun_sample, f) + n * sizeof(s->f[0]), BPF_RB_NO_WAKEUP);
}

SEC("perf_event")
int sample(struct bpf_perf_event_data *ctx)
{
  struct task_struct *t = (void *)bpf_get_current_task();
  struct unread e       = {.pid = cur_pid()};
  struct pid_page k     = {.prefixlen = 96, .pid = bpf_htonl(e.pid)};
  if (e.pid && !bpf_map_lookup_elem(&pid_page_to_mapping_info, &k) && !never_read(t)) {
    e.parent = pid_of(BPF_CORE_READ(t, real_parent));
    bpf_get_current_comm(e.comm, sizeof(e.comm));
    bpf_ringbuf_output(&unread, &e, sizeof(e), 0);
  }
  walk_bun(ctx, e.pid, bpf_get_smp_processor_id());
  bpf_tail_call(ctx, &own, 0); // does not return on success
  return 0;
}

// learn: more samples of one process of Bun, only for the way to its functions (bun.go quicken). CPU -1: no sample of the profiler's.
SEC("perf_event")
int learn(struct bpf_perf_event_data *ctx)
{
  walk_bun(ctx, cur_pid(), -1);
  return 0;
}
