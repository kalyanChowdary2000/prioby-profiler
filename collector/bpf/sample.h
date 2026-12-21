/* SPDX-License-Identifier: GPL-2.0 */
/* Budgeted stack walks: which events are unwound. Include after vmlinux.h and the bpf headers.
 * Contract with the collector (sample.go): cfg[i] is stream i's shift, set every second so the
 * stream unwinds about its budget; read it with cfg_get, which clamps it (the verifier needs the
 * bound on the shift). An event that is not unwound still reaches the collector with its exact
 * duration (summed or as a header-only event), plus the shift it was drawn with, so the collector
 * can share its time among the stacks that were unwound (agg.addW, agg.addRest).
 *   pps(dur, e): probability min(1, dur / 2^e), e in [10,40]: every event of 2^e ns or more is unwound.
 *   coin(s):     probability 2^-s, s in [0,20].
 *   coin_bits(i): stream i's coin as id bits (net.bpf.c, in.bpf.c): s at bits 40-45, ID_NOSTACK if lost;
 *                 they call it through walk_bits (sock.h), which first gives each process walks of its own. */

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

static __always_inline int coin(__u32 s)
{
  return !(bpf_get_prandom_u32() & ((1U << s) - 1));
}

// Stack ids of net.bpf.c and in.bpf.c: cpu bits 48-63, WAKER_BIT 47 (net), ID_NOSTACK 46, s bits
// 40-45, per-CPU counter bits 0-39 (join.go mirrors these).
#define ID_NOSTACK (1ULL << 46) // not unwound: the event carries the round, the collector never joins it
#define ID_S_SHIFT 40
#define ID_COUNTER ((1ULL << 40) - 1)

static __always_inline __u64 coin_bits(__u32 i)
{
  __u32 s = cfg_get(i, 0, 20, 6);
  return (__u64)s << ID_S_SHIFT | (coin(s) ? 0 : ID_NOSTACK);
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
