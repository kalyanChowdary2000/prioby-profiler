// SPDX-License-Identifier: GPL-2.0
// Outgoing TCP round timing, ported from research/tool-matrix-lab/rawebpf/probes.bt.
// One round = the first send after a reply, up to the LAST reply bytes before the next
// send (drivers may send a short early reply, then the rows later). A round is closed at
// the next send or at close. At the start of each round the profiler's trampoline unwinds
// the SEND-side stack with the round id as its value; the duration follows through the
// ring buffer when the round closes, and the collector joins the two by round id.
#include "vmlinux.h"
#include <bpf/bpf_helpers.h>
#include <bpf/bpf_tracing.h>
#include <bpf/bpf_core_read.h>
#include <bpf/bpf_endian.h>

char LICENSE[] SEC("license") = "GPL";

struct {
  __uint(type, BPF_MAP_TYPE_PROG_ARRAY);
  __uint(max_entries, 1);
  __type(key, __u32);
  __type(value, __u32);
} progs SEC(".maps");

struct {
  __uint(type, BPF_MAP_TYPE_PERCPU_ARRAY);
  __uint(max_entries, 1);
  __type(key, int);
  __type(value, __u64);
} ext_probe_value SEC(".maps");

struct round {
  __u64 start;
  __u64 last; // time of the last reply bytes; 0 = no reply yet
  __u64 id;
  __u32 pid;
  __u16 dport;
  __u16 pad;
};

// LRU bounds memory if tcp_close is missed; an evicted round is simply lost.
struct {
  __uint(type, BPF_MAP_TYPE_LRU_HASH);
  __uint(max_entries, 65536);
  __type(key, __u64); // struct sock *
  __type(value, struct round);
} rounds SEC(".maps");

struct {
  __uint(type, BPF_MAP_TYPE_LRU_HASH);
  __uint(max_entries, 16384);
  __type(key, __u32); // thread id inside tcp_recvmsg
  __type(value, __u64); // struct sock *
} rsk SEC(".maps");

struct {
  __uint(type, BPF_MAP_TYPE_PERCPU_ARRAY);
  __uint(max_entries, 1);
  __type(key, int);
  __type(value, __u64);
} counter SEC(".maps");

struct event {
  __u64 id;
  __u64 dur;
  __u32 pid;
  __u16 dport;
  __u16 pad;
};

struct {
  __uint(type, BPF_MAP_TYPE_RINGBUF);
  __uint(max_entries, 1 << 22);
} events SEC(".maps");

// Client sockets have a local port in the ephemeral range; set from
// /proc/sys/net/ipv4/ip_local_port_range by the collector.
const volatile __u16 eph_lo   = 32768;
const volatile __u16 eph_hi   = 60999;
const volatile __u32 self_pid = 0;

static __always_inline void emit(const struct round *r)
{
  struct event *e = bpf_ringbuf_reserve(&events, sizeof(*e), 0);
  if (!e)
    return; // ring full: round lost (counted as a drop in user space by missing ids)
  e->id    = r->id;
  e->dur   = r->last - r->start;
  e->pid   = r->pid;
  e->dport = r->dport;
  e->pad   = 0;
  bpf_ringbuf_submit(e, 0);
}

// Starts a new round and unwinds the current (send-side) stack with its id.
static __always_inline int start_round(struct pt_regs *ctx, __u64 key, struct round *r)
{
  int k    = 0;
  __u64 *c = bpf_map_lookup_elem(&counter, &k);
  __u64 *v = bpf_map_lookup_elem(&ext_probe_value, &k);
  if (!c || !v)
    return 0;
  *c += 1;
  // cpu in the top bits keeps ids unique across the per-CPU counters; never 0.
  r->id    = ((__u64)bpf_get_smp_processor_id() << 48) | *c;
  r->start = bpf_ktime_get_ns();
  r->last  = 0;
  bpf_map_update_elem(&rounds, &key, r, BPF_ANY);
  *v = r->id;
  bpf_tail_call(ctx, &progs, 0);
  return 0;
}

SEC("kprobe/tcp_sendmsg")
int BPF_KPROBE(send_enter, struct sock *sk)
{
  __u32 pid = bpf_get_current_pid_tgid() >> 32;
  if (pid == self_pid)
    return 0;
  __u16 lport = BPF_CORE_READ(sk, __sk_common.skc_num);
  // shortcut: an ephemeral local port marks a client socket; misses clients bound to a
  // fixed port. Upgrade: mark sockets in tcp_connect / inet_csk_accept.
  if (lport < eph_lo || lport > eph_hi)
    return 0;

  __u64 key        = (__u64)sk;
  struct round *cur = bpf_map_lookup_elem(&rounds, &key);
  struct round n    = {};
  if (!cur) {
    n.pid   = pid;
    n.dport = bpf_ntohs(BPF_CORE_READ(sk, __sk_common.skc_dport));
    return start_round(ctx, key, &n);
  }
  if (cur->last) {
    emit(cur);
    n       = *cur;
    n.pid   = pid;
    return start_round(ctx, key, &n);
  }
  return 0; // more sends inside the same round
}

SEC("kprobe/tcp_recvmsg")
int BPF_KPROBE(recv_enter, struct sock *sk)
{
  __u64 key = (__u64)sk;
  if (!bpf_map_lookup_elem(&rounds, &key))
    return 0;
  __u32 tid = (__u32)bpf_get_current_pid_tgid();
  bpf_map_update_elem(&rsk, &tid, &key, BPF_ANY);
  return 0;
}

SEC("kretprobe/tcp_recvmsg")
int BPF_KRETPROBE(recv_exit, int ret) // int: a 64-bit read would not sign-extend -EAGAIN
{
  __u32 tid  = (__u32)bpf_get_current_pid_tgid();
  __u64 *skp = bpf_map_lookup_elem(&rsk, &tid);
  if (!skp)
    return 0;
  __u64 key = *skp;
  bpf_map_delete_elem(&rsk, &tid);
  if (ret <= 0)
    return 0;
  struct round *r = bpf_map_lookup_elem(&rounds, &key);
  if (r)
    r->last = bpf_ktime_get_ns();
  return 0;
}

// A closed socket's memory is reused by new sockets: close the round and forget it.
SEC("kprobe/tcp_close")
int BPF_KPROBE(close_enter, struct sock *sk)
{
  __u64 key       = (__u64)sk;
  struct round *r = bpf_map_lookup_elem(&rounds, &key);
  if (!r)
    return 0;
  if (r->last)
    emit(r);
  bpf_map_delete_elem(&rounds, &key);
  return 0;
}
