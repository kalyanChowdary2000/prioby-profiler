// SPDX-License-Identifier: GPL-2.0
// Outgoing TCP round timing, ported from lab/tool-matrix/rawebpf/probes.bt.
// One round = the first send after a reply, up to the LAST reply bytes before the next
// send (drivers may send a short early reply, then the rows later). A round is closed at
// the next send or at close. At the start of each round the profiler's trampoline unwinds
// the SEND-side stack with the round id as its value; the duration follows through the
// ring buffer when the round closes, and the collector joins the two by round id.
// Only client sockets are timed: a socket on a port something listens on (in its network
// namespace) is the server side. HTTP/2 connections are not timed here: one connection carries
// many calls at once, so a round is not a call (gRPC is timed per call by grpc.bpf.c and the SDKs);
// over TLS, a connection whose ClientHello offers h2 is not timed either. TLS: the first round is
// the handshake (ClientHello to the server's reply); the client's next handshake records and its
// alerts (close_notify) close the open round and start none.
// Hand-off threads (a client library's own writer thread, named in the handoff map): the thread
// that woke one through a futex just before its send is unwound too, so the round is charged to
// the caller that queued the request (waker id in the event; the collector joins both stacks).
// Budget (sample.h, sock.h walk_bits): a process's own walk or a coin at each round's start decides
// whether its stack is unwound (cfg 0 for TCP rounds and wakers, 1 connect, 2 DNS); a hand-off round
// follows its waker's. A round not
// unwound is still emitted, its id marked ID_NOSTACK, and the collector sums it exactly.
// Also timed, each marked in the event's kind: a round that got no reply (emitted at close, with how
// the socket ended), TCP connect (SYN to established or failure), and DNS: UDP rounds to port 53.
// Not timed: connections to the Parca server (the parca map), so an SDK's uploads are not the app's waits.
#include "vmlinux.h"
#include <bpf/bpf_helpers.h>
#include <bpf/bpf_tracing.h>
#include <bpf/bpf_core_read.h>
#include <bpf/bpf_endian.h>
#include "sample.h"
#include "sock.h"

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
  __u16 skip; // 1: never timed (an HTTP/2 connection, or one to the Parca server)
  __u64 wid; // the waking thread's stack id, 0 if none
  __u16 kind; // K_CONNECT or K_UDP; the END_ value is added when it is emitted
};

// event.kind: what was timed (high bits) and how a call without a reply ended (low 4 bits; 0 = replied).
#define K_CONNECT 0x10 // a TCP connect, SYN until established or failed
#define K_UDP 0x20 // a UDP round to port 53 (DNS)
#define END_NONE 1 // the app closed the socket (or gave up connecting) with no reply
#define END_CLOSED 2 // the peer closed the connection without replying
#define END_RESET 3 // the connection was reset, or the kernel gave up retransmitting
#define END_REFUSED 4 // connect: refused (RST)
#define END_TIMEOUT 5 // connect: no answer to the SYNs
#define END_ERROR 6 // connect: another error (unreachable)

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
  __u16 kind;
  __u64 wid;
  __u64 start; // bpf_ktime_get_ns at the start
};

struct {
  __uint(type, BPF_MAP_TYPE_RINGBUF);
  __uint(max_entries, 1 << 22);
} events SEC(".maps");

const volatile __u32 self_pid = 0;

#define AF_INET 2
#define AF_INET6 10

// The Parca server's addresses (IPv4 as ::ffff:a.b.c.d) and port, filled by the collector from its -server.
struct dest {
  __u8 addr[16];
  __u16 port;
  __u16 pad;
};

struct {
  __uint(type, BPF_MAP_TYPE_LRU_HASH);
  __uint(max_entries, 64);
  __type(key, struct dest);
  __type(value, __u8);
} parca SEC(".maps");

// to_parca: family, port (network order) and the IPv4 or IPv6 address (kernel pointers) are Parca's.
static __always_inline int to_parca(__u16 family, __u16 port, const void *a4, const void *a6)
{
  struct dest d = {.port = bpf_ntohs(port)};
  if (family == AF_INET) {
    d.addr[10] = d.addr[11] = 0xff;
    if (bpf_probe_read_kernel(d.addr + 12, 4, a4))
      return 0;
  } else if (family != AF_INET6 || bpf_probe_read_kernel(d.addr, 16, a6)) {
    return 0;
  }
  return bpf_map_lookup_elem(&parca, &d) != 0;
}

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
#define WAKER_BIT (1ULL << 47) // marks a waker's stack id (id layout: sample.h)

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
// whole frames in a row. Cleartext only: over TLS, tls_of reads ALPN from the ClientHello.
static __always_inline int is_h2(struct msghdr *msg, __u64 size)
{
  const __u8 *p = 0;
  __u64 n       = msg_buf(msg, size, &p);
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

// TLS (RFC 8446 section 5.1): what a send's first record is. TLS_CTL: a handshake (other than
// the ClientHello), ChangeCipherSpec or alert record, or a TLS 1.3 encrypted alert (application
// data of 19 bytes: alert 2, type 1, tag 16, alone in the send). TLS_H2: a ClientHello that offers
// HTTP/2 by ALPN (RFC 7301): the connection may carry many calls at once, like cleartext HTTP/2.
#define TLS_CTL 1
#define TLS_H2 2

// alpn_h2: the ALPN extension's protocol list (at p, n bytes left) names "h2" among its first 4.
static __always_inline int alpn_h2(const __u8 *p, __u64 n)
{
  __u8 b[24] = {};
  if (n < 5 || bpf_probe_read_user(b, n < sizeof(b) ? 5 : sizeof(b), p))
    return 0;
  __u32 i = 2; // after the list length
  for (int k = 0; k < 4; k++) {
    if (i > sizeof(b) - 3)
      return 0;
    if (b[i] == 2 && b[i + 1] == 'h' && b[i + 2] == '2')
      return 1;
    i += 1 + b[i];
  }
  return 0;
}

static __always_inline int tls_of(struct msghdr *msg, __u64 size)
{
  const __u8 *p = 0;
  __u64 n       = msg_buf(msg, size, &p);
  __u8 h[6];
  if (n < 6 || bpf_probe_read_user(h, sizeof(h), p) || h[1] != 3 || h[2] > 4)
    return 0;
  __u32 len = (__u32)h[3] << 8 | h[4];
  if (h[0] == 20) // ChangeCipherSpec: one byte
    return len == 1 ? TLS_CTL : 0;
  if (h[0] == 21) // alert: 2 bytes, or encrypted (TLS 1.2: with nonce and tag)
    return len >= 2 && len <= 40 ? TLS_CTL : 0;
  if (h[0] == 23)
    return size == 24 && len == 19 ? TLS_CTL : 0;
  if (h[0] != 22 || len + 5 > size)
    return 0;
  // Certificate, ClientKeyExchange, CertificateVerify, Finished (TLS 1.2); a byte that is none of
  // these is another protocol that happened to start like a record
  if (h[5] == 11 || h[5] == 15 || h[5] == 16 || h[5] == 20)
    return TLS_CTL;
  if (h[5] != 1)
    return 0;
  // ClientHello: record 5, handshake header 4, version 2, random 32, then the session id,
  // cipher suites, compression methods and the extensions, each after its length.
  __u64 off = 43;
  __u8 l1;
  __u16 l2;
  if (off >= n || bpf_probe_read_user(&l1, 1, p + off))
    return 0;
  off += 1 + l1;
  if (off + 2 > n || bpf_probe_read_user(&l2, 2, p + off))
    return 0;
  off += 2 + bpf_ntohs(l2);
  if (off >= n || bpf_probe_read_user(&l1, 1, p + off))
    return 0;
  off += 1 + l1 + 2; // and the extensions' total length
  for (int k = 0; k < 32; k++) {
    __u16 e[2]; // type, length
    if (off + 4 > n || bpf_probe_read_user(e, sizeof(e), p + off))
      return 0;
    if (bpf_ntohs(e[0]) == 16)
      return alpn_h2(p + off + 4, n - off - 4) ? TLS_H2 : 0;
    off += 4 + bpf_ntohs(e[1]);
  }
  return 0;
}

// emit sends a finished call: from its start until end, with how it ended (end: 0 or an END_ value).
static __always_inline void emit(const struct round *r, __u64 end, __u16 how)
{
  struct event *e = bpf_ringbuf_reserve(&events, sizeof(*e), 0);
  if (!e) { // ring full: the round is lost
    count_lost();
    return;
  }
  e->id    = r->id;
  e->dur   = end - r->start;
  e->pid   = r->pid;
  e->dport = r->dport;
  e->kind  = r->kind | how;
  e->wid   = r->wid;
  e->start = r->start;
  bpf_ringbuf_submit(e, 0);
}

// next_id: a new stack id, written as the trampoline's value unless ID_NOSTACK; 0 if the maps are missing.
static __always_inline __u64 next_id(__u64 bits)
{
  int k    = 0;
  __u64 *c = bpf_map_lookup_elem(&counter, &k);
  __u64 *v = bpf_map_lookup_elem(&ext_probe_value, &k);
  if (!c || !v)
    return 0;
  *c += 1;
  // cpu in the top bits keeps ids unique across the per-CPU counters; never 0.
  __u64 id = ((__u64)bpf_get_smp_processor_id() << 48) | bits | (*c & ID_COUNTER);
  if (!(bits & ID_NOSTACK))
    *v = id;
  return id;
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

// begin stores a new call in map and, if its coin (or its waker's: wid) says so, unwinds the current
// stack with its id.
static __always_inline int begin(struct pt_regs *ctx, void *map, __u64 key, struct round *r, __u64 wid)
{
  __u64 bits = wid ? wid & (ID_NOSTACK | 63ULL << ID_S_SHIFT) : walk_bits(r->kind >> 4);
  r->wid     = bits & ID_NOSTACK ? 0 : wid;
  r->id      = next_id(bits);
  if (!r->id)
    return 0;
  r->start = bpf_ktime_get_ns();
  r->last  = 0;
  bpf_map_update_elem(map, &key, r, BPF_ANY);
  if (!(bits & ID_NOSTACK))
    bpf_tail_call(ctx, &progs, 0);
  return 0;
}

// Starts a new round and unwinds the current (send-side) stack with its id.
static __always_inline int start_round(struct pt_regs *ctx, __u64 key, struct round *r)
{
  return begin(ctx, &rounds, key, r, waker_of());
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
  __u64 pt = bpf_get_current_pid_tgid();
  if (pt >> 32 == self_pid) // what is known first, before any read (this fires on every futex wake on the host)
    return 0;
  struct task_struct *t = BPF_CORE_READ(q, task);
  if (BPF_CORE_READ(t, tgid) != pt >> 32)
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
  struct wake n = {.at = now, .id = next_id(WAKER_BIT | walk_bits(0))};
  if (!n.id)
    return 0;
  bpf_map_update_elem(&wakes, &tid, &n, BPF_ANY); // a waker not unwound is kept too: its round follows it
  if (!(n.id & ID_NOSTACK))
    bpf_tail_call(ctx, &progs, 0);
  return 0;
}

SEC("kprobe/tcp_sendmsg")
int BPF_KPROBE(send_enter, struct sock *sk, struct msghdr *msg, size_t size)
{
  __u32 pid = bpf_get_current_pid_tgid() >> 32;
  if (pid == self_pid)
    return 0;
  if (is_server(sk)) // the server side of a connection
    return 0;

  __u64 key        = (__u64)sk;
  struct round *cur = bpf_map_lookup_elem(&rounds, &key);
  struct round n    = {};
  if (cur && cur->skip)
    return 0;
  int tls = !cur || cur->last ? tls_of(msg, size) : 0;
  if ((!cur || cur->last) && (tls == TLS_H2 || is_h2(msg, size))) {
    n.skip = 1; // an open round on it is dropped: it was not one call
    bpf_map_update_elem(&rounds, &key, &n, BPF_ANY);
    return 0;
  }
  if (cur && cur->last && tls == TLS_CTL) {
    // the end of the handshake (the request follows in its own round) or close_notify: not a call
    emit(cur, cur->last, 0);
    bpf_map_delete_elem(&rounds, &key);
    return 0;
  }
  if (!cur && to_parca(BPF_CORE_READ(sk, __sk_common.skc_family), BPF_CORE_READ(sk, __sk_common.skc_dport),
                       __builtin_preserve_access_index(&sk->__sk_common.skc_daddr),
                       __builtin_preserve_access_index(&sk->__sk_common.skc_v6_daddr))) {
    n.skip = 1;
    bpf_map_update_elem(&rounds, &key, &n, BPF_ANY);
    return 0;
  }
  if (!cur) {
    n.pid   = pid;
    n.dport = bpf_ntohs(BPF_CORE_READ(sk, __sk_common.skc_dport));
    return start_round(ctx, key, &n);
  }
  if (cur->last) {
    emit(cur, cur->last, 0);
    n       = *cur;
    n.pid   = pid;
    return start_round(ctx, key, &n);
  }
  return 0; // more sends inside the same round
}

// DNS: a UDP send to port 53 starts a round, timed like a TCP one (A and AAAA sent together are one
// round, until the last reply). Unconnected sockets (sendto) name the port in msg_name.
SEC("kprobe/udp_sendmsg")
int BPF_KPROBE(udp_send_enter, struct sock *sk, struct msghdr *msg)
{
  __u32 pid = bpf_get_current_pid_tgid() >> 32;
  if (pid == self_pid)
    return 0;
  __u16 port = 0;
  void *name = BPF_CORE_READ(msg, msg_name);
  if (name)
    bpf_probe_read_kernel(&port, sizeof(port), name + 2); // sin_port and sin6_port: offset 2
  else
    port = BPF_CORE_READ(sk, __sk_common.skc_dport);
  if (bpf_ntohs(port) != 53)
    return 0;
  __u64 key         = (__u64)sk;
  struct round *cur = bpf_map_lookup_elem(&rounds, &key);
  struct round n    = {.pid = pid, .dport = 53, .kind = K_UDP};
  if (!cur)
    return start_round(ctx, key, &n);
  if (cur->last) {
    emit(cur, cur->last, 0);
    return start_round(ctx, key, &n);
  }
  return 0; // the AAAA query after the A, or udpv6_sendmsg handing a v4-mapped send to udp_sendmsg
}

// TCP connect: from tcp_v4_connect (the app's connect call) until tcp_set_state leaves SYN_SENT.
// Same struct as a round: last unused. LRU: a connect that fails inside tcp_v4_connect (no route,
// no free port) never reaches SYN_SENT; its entry is evicted.
struct {
  __uint(type, BPF_MAP_TYPE_LRU_HASH);
  __uint(max_entries, 16384);
  __type(key, __u64); // struct sock *
  __type(value, struct round);
} conns SEC(".maps");

SEC("kprobe/tcp_v4_connect") // and tcp_v6_connect
int BPF_KPROBE(connect_enter, struct sock *sk, struct sockaddr *uaddr)
{
  __u32 pid = bpf_get_current_pid_tgid() >> 32;
  if (pid == self_pid)
    return 0;
  __u16 sa[2]; // sockaddr_in and sockaddr_in6: family, port, then the address at 4 or 8
  if (bpf_probe_read_kernel(sa, sizeof(sa), uaddr) || to_parca(sa[0], sa[1], (void *)uaddr + 4, (void *)uaddr + 8))
    return 0;
  __u64 key         = (__u64)sk;
  struct round *cur = bpf_map_lookup_elem(&conns, &key);
  if (cur && bpf_ktime_get_ns() - cur->start < 1000000)
    return 0; // tcp_v6_connect passing a v4-mapped address to tcp_v4_connect: one connect
  struct round n = {.pid = pid, .kind = K_CONNECT};
  return begin(ctx, &conns, key, &n, 0);
}

SEC("kprobe/tcp_set_state")
int BPF_KPROBE(state_enter, struct sock *sk, int state)
{
  if (state != TCP_ESTABLISHED && state != TCP_CLOSE)
    return 0;
  __u64 key       = (__u64)sk;
  struct round *c = bpf_map_lookup_elem(&conns, &key);
  if (!c)
    return 0;
  if (BPF_CORE_READ(sk, __sk_common.skc_state) == TCP_SYN_SENT) {
    __u16 how = 0;
    if (state == TCP_CLOSE) {
      int err = BPF_CORE_READ(sk, sk_err); // set before tcp_done; 0 when the app closed it
      how     = err == 111 ? END_REFUSED : err == 110 ? END_TIMEOUT : err ? END_ERROR : END_NONE;
    }
    c->dport = bpf_ntohs(BPF_CORE_READ(sk, __sk_common.skc_dport));
    emit(c, bpf_ktime_get_ns(), how);
  }
  bpf_map_delete_elem(&conns, &key);
  return 0;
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

// A closed socket's memory is reused by new sockets: close the round and forget it. A round with
// no reply yet ends here, marked with how the socket ended. Also on sk_common_release (UDP close).
SEC("kprobe/tcp_close")
int BPF_KPROBE(close_enter, struct sock *sk)
{
  __u64 key       = (__u64)sk;
  struct round *r = bpf_map_lookup_elem(&rounds, &key);
  if (!r)
    return 0;
  if (r->last && !r->skip) {
    emit(r, r->last, 0);
  } else if (!r->skip) {
    int st = BPF_CORE_READ(sk, __sk_common.skc_state);
    __u16 how = r->kind & K_UDP ? END_NONE : st == TCP_CLOSE_WAIT ? END_CLOSED : st == TCP_CLOSE ? END_RESET : END_NONE;
    emit(r, bpf_ktime_get_ns(), how);
  }
  bpf_map_delete_elem(&rounds, &key);
  return 0;
}
