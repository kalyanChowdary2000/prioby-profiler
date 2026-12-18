/* SPDX-License-Identifier: GPL-2.0 */
/* Shared by lock.bpf.c, fileio.bpf.c and runq.bpf.c: what to do with a wait that just ended.
 * A wait of min_ns or longer is unwound: its duration goes to the profiler's kprobe__external
 * trampoline (bit 63 set for op 1), which unwinds the current thread's stack. Shorter waits are
 * only summed per process and op in fast (unwinding costs more than they last); the collector
 * writes them under one frame, without a stack. */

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

const volatile __u32 self_pid = 0;
const volatile __u64 min_ns   = 0;

#define OP_BIT (1ULL << 63)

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

static __always_inline int wait_done(void *ctx, __u32 pid, __u64 dur, __u32 op)
{
  int k = 0;
  if (dur < min_ns) {
    fast_add(pid, dur, op);
    return 0;
  }
  __u64 *v = bpf_map_lookup_elem(&ext_probe_value, &k);
  if (!v)
    return 0;
  *v = (dur & ~OP_BIT) | (op ? OP_BIT : 0);
  bpf_tail_call(ctx, &progs, 0); // does not return on success
  return 0;
}
