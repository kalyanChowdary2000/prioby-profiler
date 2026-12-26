/* SPDX-License-Identifier: GPL-2.0 */
/* Shared by fsync.bpf.c, lock.bpf.c, fileio.bpf.c, runq.bpf.c and offcpu.bpf.c: what to do with a wait that just ended.
 * A wait is unwound with probability min(1, dur / 2^e) (sample.h pps; e = cfg[0], moved by the
 * collector within [min_e, 40] to its budget, or a smaller one: pick_e): its value goes to the profiler's kprobe__external
 * trampoline, which unwinds the current thread's stack. The value: bit 63 op, bits 57-62 e, bits
 * 55-56 the collector's flush window (cfg[1]), bits 0-54 dur (waits.go value). Waits not unwound are
 * summed exactly per process and op in fast; the collector shares those sums among the stacks of the
 * same process and op (agg.addRest). Waits picked to be unwound are summed in walked too, per window:
 * the collector compares each window's with the stacks that came for it, counts those that never did
 * (the tracer's ring was full) and keeps their time (waits.go settle). */

#include "pid.h"
#include "sample.h"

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

struct fast_key {
  __u32 pid;
  __u32 op; // and in fast the length's class (len_of) << 1, in walked the window << 1
};

struct fast_val {
  __u64 count;
  __u64 ns;
};

// Running totals; the collector writes the difference at each flush (an evicted process restarts at 0).
struct {
  __uint(type, BPF_MAP_TYPE_LRU_PERCPU_HASH);
  __uint(max_entries, 16384);
  __type(key, struct fast_key);
  __type(value, struct fast_val);
} fast SEC(".maps");

// The waits picked to be unwound, op being op | window << 1; few (the budget), so one entry for all CPUs.
// The collector deletes a window's entries once it has settled them.
struct {
  __uint(type, BPF_MAP_TYPE_LRU_HASH);
  __uint(max_entries, 4096);
  __type(key, struct fast_key);
  __type(value, struct fast_val);
} walked SEC(".maps");

const volatile __u32 min_e = 0; // the smallest e: waits shorter than 2^min_e cost more to unwind than they last
// 1: every return probe sits on a function the entry probe hooks too (fsync; lock on futex_wait), so a
// return that finds no start lost it: the start table was full (start_gone). Set by the collector.
const volatile __u32 exact_exits = 0;

// start_gone counts a wait whose start was evicted before it returned (prioby_waits_lost_total).
static __always_inline void start_gone(__u32 pid)
{
  if (exact_exits && pid && pid != self_pid)
    count_lost();
}

__u64 attached_at; // when every hook was attached (ktime), set by the collector; 0: not yet

// How the hooked calls of one wait lie in each other (fsync): the outermost is the wait, the others are part of it.
#define WAIT_ALONE 0 // makes no other hooked call
#define WAIT_NESTS 1 // may make one, or be one
#define WAIT_OUTER 2 // a system call: may make one, is none

// A thread's wait while it lasts. Each probe has its own table of them, by thread id.
struct wait_start {
  __u64 ns;
  __u64 sp; // the kernel stack pointer at the entry, to compare within one system call only (randomize_kstack_offset)
  __u32 op;
  __u32 nests; // WAIT_
};

// wait_begin notes the start of the current thread's wait. A start that is still there and is not this call's outer
// one: that wait never returned to us, because the return probe had no room for another thread. It is lost, and
// counted (prioby_waits_lost_total).
static __always_inline void wait_begin(struct pt_regs *ctx, void *starts, __u32 op, __u32 nests)
{
  __u32 pid = cur_pid(), tid = bpf_get_current_pid_tgid();
  if (!pid || pid == self_pid)
    return;
  struct wait_start n = {.ns = bpf_ktime_get_ns(), .sp = PT_REGS_SP(ctx), .op = op, .nests = nests};
  if (!bpf_map_update_elem(starts, &tid, &n, BPF_NOEXIST))
    return;
  struct wait_start *s = bpf_map_lookup_elem(starts, &tid);
  if (!s)
    return;
  // 1 s: an inner call starts at once, an older start is a leftover
  if (s->nests && nests != WAIT_OUTER && n.sp < s->sp && n.ns - s->ns < 1000000000ULL)
    return;
  if (attached_at && s->ns > attached_at)
    count_lost();
  *s = n;
}

// wait_end takes the start of the wait that ends with this return and leaves its duration in s->ns. 0: this
// return ends none: a call made inside the wait, or its start is gone.
static __always_inline int wait_end(struct pt_regs *ctx, void *starts, struct wait_start *s)
{
  __u32 tid            = bpf_get_current_pid_tgid();
  struct wait_start *e = bpf_map_lookup_elem(starts, &tid);
  if (!e) {
    start_gone(cur_pid());
    return 0;
  }
  if (PT_REGS_SP(ctx) < e->sp)
    return 0;
  *s    = *e;
  s->ns = bpf_ktime_get_ns() - s->ns;
  bpf_map_delete_elem(starts, &tid);
  return 1;
}

#define OP_BIT (1ULL << 63)
#define E_SHIFT 57
#define WIN_SHIFT 55
#define DUR_MASK ((1ULL << WIN_SHIFT) - 1)

// len_of: a power of four, from 1. The sums keep waits of different lengths apart (sample.go lenOf).
static __always_inline __u32 len_of(__u64 dur)
{
  __u32 n = 1;
  if (dur >> 32)
    n += 16, dur >>= 32;
  if (dur >> 16)
    n += 8, dur >>= 16;
  if (dur >> 8)
    n += 4, dur >>= 8;
  if (dur >> 4)
    n += 2, dur >>= 4;
  return dur >> 2 ? n + 1 : n;
}

static __always_inline void fast_add(__u32 pid, __u64 dur, __u32 op)
{
  struct fast_key fk = {.pid = pid, .op = op | len_of(dur) << 1};
  struct fast_val n  = {.count = 1, .ns = dur};
  struct fast_val *v = bpf_map_lookup_elem(&fast, &fk);
  if (!v && !bpf_map_update_elem(&fast, &fk, &n, BPF_NOEXIST))
    return;
  if (!v)
    v = bpf_map_lookup_elem(&fast, &fk); // another CPU made it meanwhile
  if (v) {
    v->count++;
    v->ns += dur;
  }
}

static __always_inline void walked_add(struct fast_key *fk, __u64 dur)
{
  struct fast_val n  = {.count = 1, .ns = dur};
  struct fast_val *v = bpf_map_lookup_elem(&walked, fk);
  if (!v && !bpf_map_update_elem(&walked, fk, &n, BPF_NOEXIST))
    return;
  if (!v)
    v = bpf_map_lookup_elem(&walked, fk); // another CPU made it meanwhile
  if (v) {
    __sync_fetch_and_add(&v->count, 1);
    __sync_fetch_and_add(&v->ns, dur);
  }
}

// A flood of long waits (hundreds of threads behind one lock) would all be unwound until the collector has raised e,
// some seconds later. So for the rest of a second e goes up by one with every WALK_STEP walks on this CPU: each wait
// still carries the e it was drawn with.
#define WALK_STEP 32
struct walk_count {
  __u64 sec; // of 2^30 ns
  __u64 n;
};
struct {
  __uint(type, BPF_MAP_TYPE_PERCPU_ARRAY);
  __uint(max_entries, 1);
  __type(key, __u32);
  __type(value, struct walk_count);
} walks SEC(".maps");

// flood_e: the e for a wait that was picked with e; 0: not picked with that one.
static __always_inline __u32 flood_e(__u64 dur, __u32 e)
{
  __u32 k              = 0;
  __u64 sec            = bpf_ktime_get_ns() >> 30;
  struct walk_count *w = bpf_map_lookup_elem(&walks, &k);
  if (!w)
    return 0;
  if (w->sec != sec) {
    w->sec = sec;
    w->n   = 0;
  }
  __u64 up = w->n / WALK_STEP;
  if (up > 40 - e)
    up = 40 - e;
  if (up > 20)
    up = 20;
  if (up && !still_picked(dur, e, up))
    return 0;
  w->n++;
  return e + up;
}

// Called as the thread that waited.
static __always_inline int wait_done(void *ctx, __u32 pid, __u64 dur, __u32 op)
{
  // runc:[1:CHILD], runc:[2:INIT]: it starts the container, or a health check or docker exec in it, and then becomes the
  // program under the same pid, whose waits these are not (the sums below have only the pid).
  char comm[16] = {};
  bpf_get_current_comm(comm, sizeof(comm));
  if (!__builtin_memcmp(comm, "runc:[", 6))
    return 0;
  int k              = 0;
  __u32 win          = cfg_get(1, 0, 3, 0);
  struct fast_key fk = {.pid = pid, .op = op | win << 1};
  __u32 e            = pick_e(&walked, &fk, dur, cfg_get(0, min_e, 40, 24), min_e);
  __u64 *v           = 0;
  if (e && (e = flood_e(dur, e)))
    v = bpf_map_lookup_elem(&ext_probe_value, &k);
  if (!v) {
    fast_add(pid, dur, op);
    return 0;
  }
  *v = (dur & DUR_MASK) | (__u64)win << WIN_SHIFT | (__u64)e << E_SHIFT | (op ? OP_BIT : 0);
  walked_add(&fk, dur);
  bpf_tail_call(ctx, &progs, 0); // does not return on success; else no stack comes, and settle keeps the time
  return 0;
}
