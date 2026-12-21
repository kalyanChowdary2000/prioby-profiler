/* SPDX-License-Identifier: GPL-2.0 */
/* Shared by fsync.bpf.c, lock.bpf.c, fileio.bpf.c and runq.bpf.c: what to do with a wait that just ended.
 * A wait is unwound with probability min(1, dur / 2^e) (sample.h pps; e = cfg[0], moved by the
 * collector within [min_e, 40] to its budget): its value goes to the profiler's kprobe__external
 * trampoline, which unwinds the current thread's stack. The value: bit 63 op, bits 57-62 e, bits
 * 0-56 dur (waits.go value). Waits not unwound are summed exactly per process and op in fast; the
 * collector shares those sums among the stacks of the same process and op (agg.addRest). Waits picked
 * to be unwound are summed in walked too: the collector counts those whose stack never arrived (the
 * tracer's ring was full) and keeps their time (waits.go settle). */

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
  __u32 op;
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

// The same totals for the waits picked to be unwound; few (the budget), so one entry for all CPUs.
struct {
  __uint(type, BPF_MAP_TYPE_LRU_HASH);
  __uint(max_entries, 4096);
  __type(key, struct fast_key);
  __type(value, struct fast_val);
} walked SEC(".maps");

const volatile __u32 self_pid = 0;
const volatile __u32 min_e    = 0; // the smallest e: waits shorter than 2^min_e cost more to unwind than they last
// 1: every return probe sits on a function the entry probe hooks too (fsync; lock on futex_wait), so a
// return that finds no start lost it: the start table was full (start_gone). Set by the collector.
const volatile __u32 exact_exits = 0;

// start_gone counts a wait whose start was evicted before it returned (prioby_waits_lost_total).
static __always_inline void start_gone(__u32 pid)
{
  if (exact_exits && pid != self_pid)
    count_lost();
}

#define OP_BIT (1ULL << 63)
#define E_SHIFT 57
#define DUR_MASK ((1ULL << E_SHIFT) - 1)

static __always_inline void fast_add(__u32 pid, __u64 dur, __u32 op)
{
  struct fast_key fk = {.pid = pid, .op = op};
  struct fast_val *v = bpf_map_lookup_elem(&fast, &fk);
  if (v) {
    v->count++;
    v->ns += dur;
  } else {
    struct fast_val n = {.count = 1, .ns = dur};
    bpf_map_update_elem(&fast, &fk, &n, BPF_NOEXIST);
  }
}

static __always_inline void walked_add(__u32 pid, __u64 dur, __u32 op)
{
  struct fast_key fk = {.pid = pid, .op = op};
  struct fast_val n  = {.count = 1, .ns = dur};
  struct fast_val *v = bpf_map_lookup_elem(&walked, &fk);
  if (!v && !bpf_map_update_elem(&walked, &fk, &n, BPF_NOEXIST))
    return;
  if (!v)
    v = bpf_map_lookup_elem(&walked, &fk); // another CPU made it meanwhile
  if (v) {
    __sync_fetch_and_add(&v->count, 1);
    __sync_fetch_and_add(&v->ns, dur);
  }
}

static __always_inline int wait_done(void *ctx, __u32 pid, __u64 dur, __u32 op)
{
  int k   = 0;
  __u32 e = cfg_get(0, min_e, 40, 24);
  __u64 *v = 0;
  if (pps(dur, e))
    v = bpf_map_lookup_elem(&ext_probe_value, &k);
  if (!v) {
    fast_add(pid, dur, op);
    return 0;
  }
  *v = (dur & DUR_MASK) | (__u64)e << E_SHIFT | (op ? OP_BIT : 0);
  walked_add(pid, dur, op);
  bpf_tail_call(ctx, &progs, 0); // does not return on success; else no stack comes, and settle keeps the time
  return 0;
}
