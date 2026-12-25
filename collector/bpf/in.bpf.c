// SPDX-License-Identifier: GPL-2.0
// Incoming HTTP/1.x requests, timed on the server's sockets (a local port something listens on).
// One request: from the read that brought its first bytes (3 to 7 capitals and a space: a method)
// to the last response write before the connection's next request is read, the connection ends, or
// the collector finds it idle (in.go sweep); of a subscription, whose response goes on after many pauses,
// to the first pause (wrote). It is counted only once the server writes a response
// line ("HTTP/1.x NNN "), so other protocols that happen to start like a method are never counted.
// At that first response write walk_bits (shape.h; cfg 0; the shape is the request line without its numbers and query, and the status class) decides
// whether the profiler's trampoline unwinds the stack with the request id (else the id is marked ID_NOSTACK and the request is
// summed); the rest (duration, status, listening port, the request line's first bytes) follows through the
// ring buffer when the request ends, and the collector joins the two by id.
// Keep-alive: one request after the other on a connection. Pipelining: a request read before the
// previous response started, or a second response line, is not counted; the first keeps its time.
// TLS never matches (its first byte is a record type). The HTTP/2 preface "PRI * HTTP/2.0" reads as
// a request but never gets an HTTP/1.x response line, so HTTP/2 (and gRPC) is never counted.
#include "vmlinux.h"
#include <bpf/bpf_helpers.h>
#include <bpf/bpf_tracing.h>
#include <bpf/bpf_core_read.h>
#include "pid.h"
#include "sample.h"
#include "sock.h"
#include "shape.h"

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

struct {
  __uint(type, BPF_MAP_TYPE_PERCPU_ARRAY);
  __uint(max_entries, 1);
  __type(key, int);
  __type(value, __u64);
} counter SEC(".maps");

#define LINE HEAD // bytes of the request line kept: method, path, query

// One per server connection with a request open; also the ring buffer's event. in.go reads both.
struct http_req {
  __u64 start; // the request's first read
  __u64 last; // the last response write; with status 0, a write that was not a response line
  __u64 id; // stack id, set at the response line
  __u32 pid;
  __u16 port; // the listening port
  __u16 status; // 0: no response line yet
  __u32 fp; // of the request line and the status class (shape.h), set at the response line
  __u32 bursts; // pauses in the response so far
  __u64 first; // the last write before the first of them
  __u8 line[LINE];
};

// shortcut: LRU; an evicted open request is lost. 16,384 x 176 bytes; raise for servers with more
// connections mid-request at once.
struct {
  __uint(type, BPF_MAP_TYPE_LRU_HASH);
  __uint(max_entries, 16384);
  __type(key, __u64); // struct sock *
  __type(value, struct http_req);
} reqs SEC(".maps");

struct rbuf {
  __u64 sk;
  __u64 buf; // the user buffer
  __u64 len; // how much the app asked for
  __u32 seq; // the socket's copied_seq when it did
  __u32 pad;
};

// Thread id inside tcp_recvmsg on a server socket -> the socket and the user buffer.
struct {
  __uint(type, BPF_MAP_TYPE_LRU_HASH);
  __uint(max_entries, 16384);
  __type(key, __u32);
  __type(value, struct rbuf);
} rsk SEC(".maps");

// A one-byte read of a capital on a server socket: Go's net/http server reads one byte in the
// background while a handler runs (connReader.backgroundRead); when the next request arrives
// before that read is stopped, it takes the method's first letter and the rest comes in the next read.
struct first {
  __u64 at; // when the byte was read
  __u8 c;
  __u8 pad[7]; // kernels before 6.4 refuse a value with bytes that were never set
};

struct {
  __uint(type, BPF_MAP_TYPE_LRU_HASH);
  __uint(max_entries, 16384);
  __type(key, __u64); // struct sock *
  __type(value, struct first);
} firsts SEC(".maps");

struct {
  __uint(type, BPF_MAP_TYPE_RINGBUF);
  __uint(max_entries, 1 << 22);
} events SEC(".maps");

static __always_inline void emit(const struct http_req *r)
{
  struct http_req *e = bpf_ringbuf_reserve(&events, sizeof(*e), 0);
  if (!e) { // ring full: the request is lost
    count_lost();
    return;
  }
  __builtin_memcpy(e, r, sizeof(*e));
  bpf_ringbuf_submit(e, 0);
}

// is_method: 3 to 7 capitals, then a space (b: 8 bytes).
static __always_inline int is_method(const __u8 *b)
{
  for (int i = 0; i < 8; i++) {
    if (b[i] == ' ')
      return i >= 3;
    if (b[i] < 'A' || b[i] > 'Z')
      return 0;
  }
  return 0;
}

SEC("kprobe/tcp_recvmsg")
int BPF_KPROBE(recv_enter, struct sock *sk, struct msghdr *msg, size_t len)
{
  __u32 pid = cur_pid();
  if (!pid || pid == self_pid || !is_server(sk))
    return 0;
  const __u8 *buf = 0;
  if (!msg_buf(msg, len, &buf))
    return 0;
  struct rbuf b = {.sk = (__u64)sk, .buf = (__u64)buf, .len = len, .seq = BPF_CORE_READ((struct tcp_sock *)sk, copied_seq)};
  __u32 tid     = (__u32)bpf_get_current_pid_tgid();
  bpf_map_update_elem(&rsk, &tid, &b, BPF_ANY);
  return 0;
}

// Fires for each piece that tcp_recvmsg copied to the app, before it returns: no return probe, whose room for
// threads that sleep inside the call (a server's workers) is limited.
SEC("raw_tp/tcp_rcv_space_adjust")
int BPF_PROG(recv_piece, struct sock *sk)
{
  __u32 tid      = (__u32)bpf_get_current_pid_tgid();
  struct rbuf *b = bpf_map_lookup_elem(&rsk, &tid);
  if (!b || b->sk != (__u64)sk)
    return 0;
  struct rbuf rb = *b;
  __u32 got      = BPF_CORE_READ((struct tcp_sock *)sk, copied_seq) - rb.seq;
  if (!got || (got < 8 && got < rb.len)) // a peek, or too little to tell: at the call's next piece
    return 0;
  bpf_map_delete_elem(&rsk, &tid);
  __u64 now = bpf_ktime_get_ns();
  __u8 h[8];
  if (got == 1) {
    struct first f = {.at = now};
    if (!bpf_probe_read_user(&f.c, 1, (void *)rb.buf) && f.c >= 'A' && f.c <= 'Z')
      bpf_map_update_elem(&firsts, &rb.sk, &f, BPF_ANY);
    return 0;
  }
  struct first f = {};
  struct first *fp = bpf_map_lookup_elem(&firsts, &rb.sk);
  if (fp) {
    f = *fp;
    bpf_map_delete_elem(&firsts, &rb.sk);
    h[0] = f.c;
    if (got < 7 || bpf_probe_read_user(h + 1, 7, (void *)rb.buf))
      return 0;
  } else if (got < 8 || bpf_probe_read_user(h, sizeof(h), (void *)rb.buf)) {
    return 0;
  }
  if (!is_method(h))
    return 0; // not the start of a request (or a part of one)
  struct http_req *r = bpf_map_lookup_elem(&reqs, &rb.sk);
  if (r && !r->status && !r->last)
    return 0; // pipelined: read before the previous response started; not counted
  if (r && r->status)
    emit(r); // keep-alive: the previous response ended at its last write
  // else the previous request's response line was not readable (seen about once in 1,500 requests
  // on a busy host): it is not counted, and this one is not merged into it
  struct http_req n = {.start = f.c ? f.at : now, .pid = cur_pid(), .port = BPF_CORE_READ(sk, __sk_common.skc_num)};
  if (f.c) {
    n.line[0] = f.c;
    bpf_probe_read_user(n.line + 1, got > LINE - 1 ? LINE - 1 : got, (void *)rb.buf);
  } else {
    bpf_probe_read_user(n.line, got > LINE ? LINE : got, (void *)rb.buf);
  }
  bpf_map_update_elem(&reqs, &rb.sk, &n, BPF_ANY);
  return 0;
}

// status_of: the code of a response line "HTTP/1.x NNN " (b: 13 bytes), 0 if it is not one.
static __always_inline __u16 status_of(const __u8 *b)
{
  if (b[0] != 'H' || b[1] != 'T' || b[2] != 'T' || b[3] != 'P' || b[4] != '/' || b[5] != '1' || b[6] != '.' || b[8] != ' ' || b[12] != ' ')
    return 0;
  __u16 s = 0;
  for (int i = 9; i < 12; i++) {
    if (b[i] < '0' || b[i] > '9')
      return 0;
    s = s * 10 + (b[i] - '0');
  }
  return s;
}

// wrote: the app wrote more of a response. One that goes on after SUBSCRIPTION pauses ended at its first one, as a reply does for
// the client (net.bpf.c got).
static __always_inline void wrote(struct http_req *r)
{
  __u64 now = bpf_ktime_get_ns();
  if (r->bursts == SUBSCRIPTION)
    return;
  if (now - r->last >= PAUSE_NS) {
    if (!r->bursts)
      r->first = r->last;
    r->bursts++;
  }
  r->last = r->bursts == SUBSCRIPTION ? r->first : now;
}

SEC("kprobe/tcp_sendmsg")
int BPF_KPROBE(send_enter, struct sock *sk, struct msghdr *msg, size_t size)
{
  __u64 key          = (__u64)sk;
  struct http_req *r = bpf_map_lookup_elem(&reqs, &key);
  if (!r)
    return 0;
  const __u8 *p = 0;
  __u8 h[13];
  __u16 st = 0;
  if (msg_buf(msg, size, &p) >= sizeof(h) && !bpf_probe_read_user(h, sizeof(h), p))
    st = status_of(h);
  if (st >= 100 && st < 200)
    return 0; // 100 Continue, 101 Switching Protocols (a WebSocket is then never counted): not the answer
  if (!st) { // more of the response, or one whose first bytes could not be read
    if (r->status)
      wrote(r);
    else
      r->last = bpf_ktime_get_ns();
    return 0;
  }
  if (r->status) { // a second response line: pipelined; the first request ends, the second is not counted
    emit(r);
    bpf_map_delete_elem(&reqs, &key);
    return 0;
  }
  int k             = 0;
  __u64 *c          = bpf_map_lookup_elem(&counter, &k);
  __u64 *v          = bpf_map_lookup_elem(&ext_probe_value, &k);
  struct scratch *s = bpf_map_lookup_elem(&head, &k);
  if (!c || !v || !s)
    return 0;
  *c += 1;
  s->t       = (struct text){.end = LINE, .stop = '?', .eol = '\r', .lines = 1};
  r->fp      = text_fp(r->line, &s->t) ^ st / 100 << 1;
  __u64 bits = walk_bits(0, r->pid, r->port, &r->fp);
  r->id      = ((__u64)bpf_get_smp_processor_id() << 48) | bits | (*c & ID_COUNTER); // unique across the per-CPU counters; never 0
  r->last    = bpf_ktime_get_ns(); // before the status: in.go sweep reads both meanwhile
  r->status  = st;
  if (bits & ID_NOSTACK)
    return 0;
  *v = r->id;
  bpf_tail_call(ctx, &progs, 0); // unwinds this stack: the code writing the response
  return 0;
}

SEC("kprobe/tcp_sendpage") // before kernel 6.5: a body sent with sendfile; from 6.5 on that is tcp_sendmsg too
int BPF_KPROBE(page_enter, struct sock *sk)
{
  __u64 key          = (__u64)sk;
  struct http_req *r = bpf_map_lookup_elem(&reqs, &key);
  if (r && r->status)
    wrote(r);
  return 0;
}

SEC("raw_tp/inet_sock_set_state")
int BPF_PROG(state_change, struct sock *sk, int old, int state)
{
  accepted(sk, old);
  if (ended_by_app(sk, state) < 0)
    return 0;
  __u64 key = (__u64)sk;
  bpf_map_delete_elem(&firsts, &key);
  struct http_req *r = bpf_map_lookup_elem(&reqs, &key);
  if (!r)
    return 0;
  if (r->status)
    emit(r);
  bpf_map_delete_elem(&reqs, &key);
  return 0;
}
