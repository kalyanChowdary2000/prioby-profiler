// SPDX-License-Identifier: GPL-2.0
// Outgoing TCP round timing, ported from lab/tool-matrix/rawebpf/probes.bt.
// One round = the first send after a reply, up to the LAST reply bytes before the next
// send (drivers may send a short early reply, then the rows later). A round is closed at
// the next send or at close. At the start of each round the profiler's trampoline unwinds
// the SEND-side stack with the round id as its value; the duration follows through the
// ring buffer when the round closes, and the collector joins the two by round id.
// Only client sockets are timed: a socket on a port something listens on (in its network
// namespace) is the server side. HTTP/2 connections are not timed here: one connection carries
// many calls at once, so a round is not a call (gRPC is timed per call by grpc.bpf.c and the SDKs).
// Hand-off threads (a client library's own writer thread, named in the handoff map): the thread
// that woke one through a futex just before its send is unwound too, so the round is charged to
// the caller that queued the request (waker id in the event; the collector joins both stacks).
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
  __u16 h2; // 1: an HTTP/2 connection, never timed
  __u64 wid; // the waking thread's stack id, 0 if none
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
  __u64 wid;
};

struct {
  __uint(type, BPF_MAP_TYPE_RINGBUF);
  __uint(max_entries, 1 << 22);
} events SEC(".maps");

struct lkey {
  __u32 netns; // network namespace inode
  __u16 port;
  __u16 pad;
};

// Listening ports: filled by the collector from /proc/<pid>/net/tcp{,6} (one process per
// namespace) and by listen_enter for servers started later.
// shortcut: a closed listener stays until evicted; a client later given that port in that
// namespace is skipped. Upgrade: drop entries the /proc scan no longer sees.
struct {
  __uint(type, BPF_MAP_TYPE_LRU_HASH);
  __uint(max_entries, 16384);
  __type(key, struct lkey);
  __type(value, __u8);
} listeners SEC(".maps");

const volatile __u32 self_pid = 0;

struct comm {
  char c[16];
};

// Thread names (comm) of client-library writer threads, filled by the collector.
struct {
  __uint(type, BPF_MAP_TYPE_HASH);
  __uint(max_entries, 64);
  __type(key, struct comm);
  __type(value, __u8);
} handoff SEC(".maps");

struct wake {
  __u64 at;
  __u64 id; // the waker's stack id
};

// Hand-off thread id -> its last waker, until its next round starts.
struct {
  __uint(type, BPF_MAP_TYPE_LRU_HASH);
  __uint(max_entries, 16384);
  __type(key, __u32);
  __type(value, struct wake);
} wakes SEC(".maps");

#define WAKE_NS 2000000ULL // a send this soon after the wake belongs to that waker (measured: 16-1000 us)
#define WAKER_BIT (1ULL << 47) // marks a waker's stack id; the per-CPU counter stays below it

// The x86 header comes from a kernel built without network namespaces (possible_net_t empty);
// this local view is relocated against the running kernel like any other CO-RE access.
struct sock___net {
  struct {
    struct {
      struct net *net;
    } skc_net;
  } __sk_common;
} __attribute__((preserve_access_index));

static __always_inline struct lkey lkey_of(struct sock *sk)
{
  struct lkey k = {
    .netns = BPF_CORE_READ((struct sock___net *)sk, __sk_common.skc_net.net, ns.inum),
    .port  = BPF_CORE_READ(sk, __sk_common.skc_num),
  };
  return k;
}

SEC("kprobe/inet_csk_listen_start")
int BPF_KPROBE(listen_enter, struct sock *sk)
{
  struct lkey k = lkey_of(sk);
  __u8 one      = 1;
  if (k.port) // 0: bound inside listen(); the next /proc scan adds it
    bpf_map_update_elem(&listeners, &k, &one, BPF_ANY);
  return 0;
}

// Before 6.4 the iovec pointer was named iov.
struct iov_iter___old {
  const struct iovec *iov;
} __attribute__((preserve_access_index));

// send_buf: the user buffer of a send and how many bytes of it are contiguous; 0 if unknown.
static __always_inline __u64 send_buf(struct msghdr *msg, __u64 size, const __u8 **buf)
{
  struct iov_iter *it = &msg->msg_iter;
  const void *p;
  if (bpf_core_field_exists(it->__iov))
    p = BPF_CORE_READ(it, __iov);
  else
    p = BPF_CORE_READ((struct iov_iter___old *)it, iov);
  __u64 off = BPF_CORE_READ(it, iov_offset);
  if (bpf_core_enum_value_exists(enum iter_type, ITER_UBUF) &&
      BPF_CORE_READ(it, iter_type) == bpf_core_enum_value(enum iter_type, ITER_UBUF)) {
    *buf = (const __u8 *)p + off; // one user buffer (write, send)
    return size;
  }
  // an iovec array (sendmsg, writev); a kernel vector fails the user read in is_h2
  struct iovec v;
  if (bpf_probe_read_kernel(&v, sizeof(v), p) || v.iov_len <= off)
    return 0;
  *buf    = (const __u8 *)v.iov_base + off;
  __u64 n = v.iov_len - off;
  return n < size ? n : size;
}

// h2_frame: a plausible HTTP/2 frame header (RFC 9113 section 4.1, 6); *len gets its payload length.
static __always_inline int h2_frame(const __u8 *h, __u32 *len)
{
  __u32 l   = ((__u32)h[0] << 16) | ((__u32)h[1] << 8) | h[2];
  __u32 sid = ((__u32)(h[5] & 0x7f) << 24) | ((__u32)h[6] << 16) | ((__u32)h[7] << 8) | h[8];
  if ((h[5] & 0x80) || l > 16384) // reserved bit; above the default largest frame
    return 0;
  *len = l;
  switch (h[3]) {
  case 0: // DATA
  case 1: // HEADERS
  case 9: // CONTINUATION
    return sid != 0;
  case 2: // PRIORITY
    return sid != 0 && l == 5;
  case 3: // RST_STREAM
    return sid != 0 && l == 4;
  case 4: // SETTINGS
    return sid == 0 && l % 6 == 0;
  case 6: // PING
    return sid == 0 && l == 8;
  case 7: // GOAWAY
    return sid == 0 && l >= 8;
  case 8: // WINDOW_UPDATE
    return l == 4;
  }
  return 0;
}

// is_h2: the send starts with the client preface, or with HTTP/2 frames that fit the buffer:
// frames that end exactly at its end, a header alone (the payload in the next iovec), or two
// whole frames in a row. Cleartext only: TLS hides the frames (such rounds are still timed).
static __always_inline int is_h2(struct msghdr *msg, __u64 size)
{
  const __u8 *p = 0;
  __u64 n       = send_buf(msg, size, &p);
  __u8 h[9];
  if (n < 9 || bpf_probe_read_user(h, 9, p))
    return 0;
  if (h[0] == 'P' && h[1] == 'R' && h[2] == 'I' && h[3] == ' ' && h[4] == '*')
    return 1;
  __u64 off = 0;
  for (int i = 0; i < 4; i++) {
    __u32 l;
    if (!h2_frame(h, &l))
      return 0;
    off += 9 + l;
    if (off == n || (i == 0 && n == 9) || (i == 1 && off <= n))
      return 1;
    if (off + 9 > n || bpf_probe_read_user(h, 9, p + off))
      return 0;
  }
  return 1; // four whole frames in a row
}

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
  e->wid   = r->wid;
  bpf_ringbuf_submit(e, 0);
}

// next_id: a new stack id, written as the trampoline's value; 0 if the maps are missing.
static __always_inline __u64 next_id(__u64 bits)
{
  int k    = 0;
  __u64 *c = bpf_map_lookup_elem(&counter, &k);
  __u64 *v = bpf_map_lookup_elem(&ext_probe_value, &k);
  if (!c || !v)
    return 0;
  *c += 1;
  // cpu in the top bits keeps ids unique across the per-CPU counters; never 0.
  *v = ((__u64)bpf_get_smp_processor_id() << 48) | bits | *c;
  return *v;
}

// waker_of: the stack id of the thread that just woke this hand-off thread, 0 if none.
static __always_inline __u64 waker_of(void)
{
  __u32 tid      = (__u32)bpf_get_current_pid_tgid();
  struct wake *w = bpf_map_lookup_elem(&wakes, &tid);
  if (!w)
    return 0;
  __u64 id = bpf_ktime_get_ns() - w->at < WAKE_NS ? w->id : 0;
  bpf_map_delete_elem(&wakes, &tid);
  return id;
}

// Starts a new round and unwinds the current (send-side) stack with its id.
static __always_inline int start_round(struct pt_regs *ctx, __u64 key, struct round *r)
{
  r->wid = waker_of();
  r->id  = next_id(0);
  if (!r->id)
    return 0;
  r->start = bpf_ktime_get_ns();
  r->last  = 0;
  bpf_map_update_elem(&rounds, &key, r, BPF_ANY);
  bpf_tail_call(ctx, &progs, 0);
  return 0;
}

// A futex wake of a hand-off thread by another thread of the same process: unwind the waker,
// which is still inside the code that queued the request. Another hand-off thread waking one
// is skipped (measured: the last wake before a send comes from the caller), and so is a second
// wake while the first is still unused: one round, one waker.
// futex_q is internal to the kernel (not in the x86 header): a local view, relocated by CO-RE.
struct futex_q___task {
  struct task_struct *task;
} __attribute__((preserve_access_index));

SEC("kprobe/futex_wake_mark") // kernel 5.16+
int BPF_KPROBE(wake_enter, void *wake_q, struct futex_q___task *q)
{
  __u64 pt               = bpf_get_current_pid_tgid();
  struct task_struct *t = BPF_CORE_READ(q, task);
  if (pt >> 32 == self_pid || BPF_CORE_READ(t, tgid) != pt >> 32)
    return 0;
  struct comm c = {};
  BPF_CORE_READ_STR_INTO(&c.c, t, comm);
  if (!bpf_map_lookup_elem(&handoff, &c))
    return 0;
  struct comm me = {};
  bpf_get_current_comm(&me.c, sizeof(me.c));
  if (bpf_map_lookup_elem(&handoff, &me))
    return 0;
  __u32 tid      = BPF_CORE_READ(t, pid);
  __u64 now      = bpf_ktime_get_ns();
  struct wake *w = bpf_map_lookup_elem(&wakes, &tid);
  if (w && now - w->at < WAKE_NS)
    return 0;
  struct wake n = {.at = now, .id = next_id(WAKER_BIT)};
  if (!n.id)
    return 0;
  bpf_map_update_elem(&wakes, &tid, &n, BPF_ANY);
  bpf_tail_call(ctx, &progs, 0);
  return 0;
}

SEC("kprobe/tcp_sendmsg")
int BPF_KPROBE(send_enter, struct sock *sk, struct msghdr *msg, size_t size)
{
  __u32 pid = bpf_get_current_pid_tgid() >> 32;
  if (pid == self_pid)
    return 0;
  struct lkey lk = lkey_of(sk);
  if (bpf_map_lookup_elem(&listeners, &lk)) // the server side of a connection
    return 0;

  __u64 key        = (__u64)sk;
  struct round *cur = bpf_map_lookup_elem(&rounds, &key);
  struct round n    = {};
  if (cur && cur->h2)
    return 0;
  if ((!cur || cur->last) && is_h2(msg, size)) {
    n.h2 = 1; // an open round on it is dropped: it was not one call
    bpf_map_update_elem(&rounds, &key, &n, BPF_ANY);
    return 0;
  }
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
  if (r->last && !r->h2)
    emit(r);
  bpf_map_delete_elem(&rounds, &key);
  return 0;
}
