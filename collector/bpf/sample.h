/* SPDX-License-Identifier: GPL-2.0 */
/* Which events are unwound. Include after vmlinux.h and the bpf headers.
 * Contract with the collector (sample.go): cfg[i] is stream i's setting, moved so that the stream unwinds about its budget; read it
 * with cfg_get, which clamps it (the verifier needs the bound on the shift). An event that is not unwound still reaches the
 * collector with its exact duration (summed, or as an event without a stack), and the collector shares its time among the stacks
 * that were unwound (agg.addW, agg.addRest).
 *   pps(dur, e): waits, chosen when they end: probability min(1, dur / 2^e), so every one of 2^e ns or more is unwound
 *   (pick_e: a smaller e for a process's first one in a window).
 *   walk_bits (shape.h): calls and requests, chosen when they start, before anyone knows how long they take. */

struct {
  __uint(type, BPF_MAP_TYPE_ARRAY);
  __uint(max_entries, 8);
  __type(key, __u32);
  __type(value, __u32);
} cfg SEC(".maps");

static __always_inline __u32 cfg_get(__u32 i, __u32 lo, __u32 hi, __u32 dflt)
{
  __u32 *p = bpf_map_lookup_elem(&cfg, &i);
  __u32 v  = p ? *p : dflt;
  return v < lo ? lo : v > hi ? hi : v;
}

static __always_inline int pps(__u64 dur, __u32 e)
{
  if (dur >> e)
    return 1;
  __u64 r = (__u64)bpf_get_prandom_u32() << 32 | bpf_get_prandom_u32();
  return (r >> (64 - e)) < dur;
}

// still_picked: a wait that was picked with e, that is with probability min(1, dur / 2^e), is with e + up too: what is left to
// that one's probability.
static __always_inline int still_picked(__u64 dur, __u32 e, __u32 up)
{
  return dur >> e ? pps(dur, e + up) : !(bpf_get_prandom_u32() & ((1U << up) - 1));
}

// With one e for the whole host, an app with few short waits among many others could be without a stack for a whole window, and
// its time without a function. So a process's first stack in a window is EARLY steps easier to get.
#define EARLY 4

// pick_e: the e that the wait is picked with; 0: it is not. had holds key once the process has had a stack in this window.
static __always_inline __u32 pick_e(void *had, void *key, __u64 dur, __u32 e, __u32 min)
{
  __u32 up = e - min < EARLY ? e - min : EARLY;
  if (!pps(dur, e - up))
    return 0;
  if (up && !bpf_map_lookup_elem(had, key))
    return e - up;
  return !up || still_picked(dur, e - up, up) ? e : 0;
}

// Records the ring buffer of net.bpf.c, in.bpf.c or grpc.bpf.c had no room for: the collector sums
// them per CPU (prioby_ring_lost_total). In the wait probes: waits whose start was gone (waits.h start_gone).
struct {
  __uint(type, BPF_MAP_TYPE_PERCPU_ARRAY);
  __uint(max_entries, 1);
  __type(key, __u32);
  __type(value, __u64);
} lost SEC(".maps");

static __always_inline void count_lost(void)
{
  __u32 k  = 0;
  __u64 *n = bpf_map_lookup_elem(&lost, &k);
  if (n)
    *n += 1;
}
