// SPDX-License-Identifier: GPL-2.0
// Outgoing calls, timed on the client's socket. A call begins with the first send after the reply to the one before it and ends
// with the last bytes of its own reply that the app read: only the next send, or the end of the connection, shows which were the
// last (the collector ends it earlier when the connection falls silent: net.go sweep). At its start the profiler's trampoline
// unwinds the stack that sends it, for the calls walk_bits (shape.h) picks, with the call's id as its value; the duration follows
// through the ring buffer, and the collector joins the two by id. A call not unwound is sent too, marked ID_NOSTACK.
// Which bytes belong to a reply (got): not the few a server sends to an idle connection (a TLS close_notify, a farewell, a
// notification), and of a subscription only the first answer.
// Which sends begin a call (send_enter): not TLS handshake records and alerts, nor messages that get no answer. The first call of a
// TLS connection is its handshake, from the ClientHello to the server's reply.
// Not timed, but counted per process, port and reason (untimed), because one connection carries many calls or messages at once:
// HTTP/2 (seen in clear text, or by a ClientHello that offers it; gRPC and Go's HTTP/2 are timed by grpc.bpf.c and the SDKs),
// WebSocket, AMQP, NATS, MQTT; a TLS connection opened before the collector started, which may be HTTP/2; one whose
// messages get no reply; one that several calls share at a time (more). Not timed and not counted: the server's side of a
// connection, and connections to the Parca server.
// Hand-off threads (a client library's own writer thread, named in the handoff map): the thread that woke one through a futex just
// before its send is unwound too, and the call is charged to it (the waker's id is in the event; the collector joins both stacks).
// Also timed, marked in the event's kind: a call that got no reply, with how the connection ended; TCP connect, SYN to established or
// failure; DNS, UDP calls to port 53. With -unix, calls on Unix stream sockets (the last programs here).
#include "vmlinux.h"
#include <bpf/bpf_helpers.h>
#include <bpf/bpf_tracing.h>
#include <bpf/bpf_core_read.h>
#include <bpf/bpf_endian.h>
#include "pid.h"
#include "ownstack.h"
#include "bun.h"
#include "sample.h"
#include "sock.h"
#include "shape.h"
#include "request.h"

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

// A client connection and its latest call.
struct round {
  __u64 start; // 0: no call is open, only what is known of the connection
  __u64 at; // the last send of the call; once it has a reply, the last bytes read
  __u64 end; // the last bytes that belong to the reply; before it has one: naps of the last send
  __u64 first; // the end before the reply's first pause, until then before its latest short one (got); before it has a reply: the bytes sent
  __u64 id;
  __u64 wid; // the waking thread's stack id, 0 if none
  __u32 pid;
  __u32 fp; // of the request (request.h)
  __u32 conn; // what tells its requests apart from those of other connections: request.h fp_of; DNS: udp_send_enter
  __u32 seq; // bytes read so far (the socket's copied_seq); before it has a reply, at least those that were here when it began
  __u32 tail; // those before the latest pause, or short one; before it has a reply: where in the TCP stream the request begins, 0 if unknown
  __u16 dport;
  __u16 kind; // K_CONNECT, K_UDP or K_UNIX; the END_ value is added when it is emitted
  __u8 replied;
  __u8 late; // the bytes since the latest pause are too few to belong to the reply; before it has one: others' replies came, or may come
  __u8 bursts; // pauses with more than that after them
  __u8 unheard; // calls in a row that the app left without a reply
  __u8 skip; // never timed: an UNTIMED_ value, or SKIP_PARCA
  __u8 http; // what http_of says of the request; IN_TLS: it cannot be seen; and REST
  __u8 owed; // requests sent while the call was open whose replies have not been seen
  __u8 mixed; // grows with each call that had others' replies, by one less with each that had none
};

// event.kind: what was timed (high bits) and how a call without a reply ended (low 4 bits; 0 = replied).
#define K_CONNECT 0x10 // a TCP connect, SYN until established or failed
#define K_UDP 0x20 // a UDP call to port 53 (DNS)
#define K_UNIX 0x40 // a call on a Unix stream socket
#define END_NONE 1 // the app closed the socket (or gave up connecting) with no reply
#define END_CLOSED 2 // the peer closed the connection without replying
#define END_RESET 3 // the connection was reset, or the kernel gave up retransmitting
#define END_REFUSED 4 // connect: refused (RST)
#define END_TIMEOUT 5 // connect: no answer to the SYNs
#define END_ERROR 6 // connect: another error (unreachable)

#define SMALL 512 // bytes after a pause that do not make it a part of the reply
#define SILENT_NS 1000000000ULL // a send this long after the one before it is a new request, though the last has no reply (more)
#define UNHEARD 3 // such requests in a row, after which a connection counts as one without replies
#define ONE_WAY_NS 60000000000ULL // as does one on which the app sent for this long until it ended, without a reply
#define FAREWELL_NS 1000000ULL // a send this soon before the app closes waited for nothing
#define APART_NS 1000000ULL // a pipeline's sends follow each other faster, unless its thread loses the CPU between them (naps)
#define IN_TLS 4 // http
#define REST 8 // the last request that got a reply was an upload: what follows may be the rest of it (the server answered early: 401, 413)
#define UPLOAD 4096 // a request of so many bytes can be stuck in a full send buffer between two sends: more of it may come late
#define CROSSED 32 // mixed: for a reply that came before its call could have one: three in a hundred calls,
#define JOINED 8 // or for a call sent while others were owed: twelve in a row,
#define MIXED 96 // and the connection is not timed

// LRU: an evicted connection's open call is lost, and its next call looks like its first.
struct {
  __uint(type, BPF_MAP_TYPE_LRU_HASH);
  __uint(max_entries, 65536);
  __type(key, __u64); // struct sock *
  __type(value, struct round);
} rounds SEC(".maps");

// The call that starts now, until begin stores it; not on the stack: see shape.h scratch.
struct {
  __uint(type, BPF_MAP_TYPE_PERCPU_ARRAY);
  __uint(max_entries, 1);
  __type(key, __u32);
  __type(value, struct round);
} next SEC(".maps");

static __always_inline struct round *new_round(__u32 pid, __u16 dport, __u16 kind)
{
  __u32 k         = 0;
  struct round *n = bpf_map_lookup_elem(&next, &k);
  if (n) {
    __builtin_memset(n, 0, sizeof(*n));
    n->pid   = pid;
    n->dport = dport;
    n->kind  = kind;
  }
  return n;
}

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
  __u32 fp;
  __u32 pad;
};

struct {
  __uint(type, BPF_MAP_TYPE_RINGBUF);
  __uint(max_entries, 1 << 22);
} events SEC(".maps");

// Connections that are not timed, per process and port, for the collector to say so.
#define UNTIMED_H2 1 // HTTP/2, or a ClientHello that offers it
#define UNTIMED_OLD 2 // TLS that may be HTTP/2, opened before the collector started
#define UNTIMED_MANY 3 // WebSocket, AMQP, NATS, MQTT: messages, not calls
#define UNTIMED_ONE_WAY 4 // its messages get no reply
#define SKIP_PARCA 5 // to the Parca server: an SDK's uploads are not the app's calls
#define UNTIMED_OVERLAP 6 // several calls wait on it at once: which reply is whose cannot be seen

struct untimed_key {
  __u32 pid;
  __u16 port;
  __u16 why;
};

struct {
  __uint(type, BPF_MAP_TYPE_LRU_HASH);
  __uint(max_entries, 1024);
  __type(key, struct untimed_key);
  __type(value, __u64);
} untimed SEC(".maps");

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

// Hand-off thread id -> its last waker, until its next call starts.
struct {
  __uint(type, BPF_MAP_TYPE_LRU_HASH);
  __uint(max_entries, 4096); // more on large hosts: probes.go sizeMaps
  __type(key, __u32);
  __type(value, struct wake);
} wakes SEC(".maps");

#define WAKE_NS 2000000ULL // a send this soon after the wake belongs to that waker (measured: 16-1000 us)
#define WAKER_BIT (1ULL << 47) // marks a waker's stack id (id layout: shape.h)

// emit sends a finished call: from its start until end, with how it ended (0 or an END_ value).
static __always_inline void emit(const struct round *r, __u64 end, __u16 how)
{
  struct event *e = bpf_ringbuf_reserve(&events, sizeof(*e), 0);
  if (!e) { // ring full: the call is lost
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
  e->fp    = r->fp;
  e->pad   = 0;
  bpf_ringbuf_submit(e, 0);
}

// Who waited for a reply in Bun. Its clients send from an event loop, with nobody's function on the stack; but when the reply is there,
// the thread soon enters JavaScript to go on with the function that waited for it. All of it enters at one instruction of the program
// (bun.go finds it), where bun_enter tells which function comes. The replies whose stacks are taken are followed, the others not.
#define BUN_ENTRIES 16 // so many functions after a reply are told: a client's own come first
struct bun_thread {
  __u64 id; // of the last reply it has read
  __u64 slept; // how often it had slept then: when it sleeps again, all that waited for the reply have run
  __u32 left;
  __u32 more; // it has read others since
  __u32 other; // it has read one that is not followed: what it runs until it sleeps goes on with that one, or is called by what does
  __u32 ran; // it has run JavaScript since
};
struct {
  __uint(type, BPF_MAP_TYPE_LRU_HASH);
  __uint(max_entries, 4096);
  __type(key, __u32); // thread
  __type(value, struct bun_thread);
} bun_threads SEC(".maps");
struct {
  __uint(type, BPF_MAP_TYPE_LRU_HASH);
  __uint(max_entries, 1024);
  __type(key, __u32); // pid
  __type(value, __u32); // entries left to tell, for replies that another thread has read (fetch)
} bun_posted SEC(".maps");

#define ENTRY_REPLY 1 // no entry: reply id was read, by another thread or while one was open
#define ENTRY_UNSURE 2 // more than one reply was open
struct bun_entry {
  __u64 id; // the reply that the thread has read; 0: another thread did
  __u64 generator, head; // of the async function that goes on, and the first word of it
  __u64 exec, provider, range;
  __u32 pid, kind; // ENTRY_
  __u64 at;
};
struct {
  __uint(type, BPF_MAP_TYPE_RINGBUF);
  __uint(max_entries, 1 << 20);
} bun_entries SEC(".maps");
struct {
  __uint(type, BPF_MAP_TYPE_PERCPU_ARRAY);
  __uint(max_entries, 1);
  __type(key, __u32);
  __type(value, __u64);
} bun_hits SEC(".maps");

static __always_inline void bun_got(const struct round *r)
{
  __u32 pid = r->pid;
  if (r->kind || !bpf_map_lookup_elem(&buns, &pid))
    return;
  __u32 tid            = bpf_get_current_pid_tgid();
  struct bun_thread *t = bpf_map_lookup_elem(&bun_threads, &tid);
  __u64 slept          = BPF_CORE_READ((struct task_struct *)bpf_get_current_task(), nvcsw);
  // It can read several replies before it goes on: the functions come in the same order. Then the first one keeps its place.
  bool before = t && t->left == BUN_ENTRIES && t->slept == slept && t->id != r->id;
  if (before)
    t->more = ENTRY_UNSURE;
  if (t && (t->slept != slept || t->ran))
    t->other = t->ran = 0;
  if (r->id & ID_NOSTACK) {
    if (t)
      t->other = 1;
    if (t && !before) {
      t->left  = 0;
      t->slept = slept;
    }
    return;
  }
  if (t && !before) { // it runs JavaScript
    t->id    = r->id;
    t->slept = slept;
    t->left  = BUN_ENTRIES;
    t->more  = t->other ? ENTRY_UNSURE : 0;
    return;
  }
  __u32 n = BUN_ENTRIES, *left = bpf_map_lookup_elem(&bun_posted, &pid);
  if (!left)
    bpf_map_update_elem(&bun_posted, &pid, &n, BPF_ANY);
  else if (*left < 8 * BUN_ENTRIES)
    *left += n;
  struct bun_entry e = {.id = r->id, .pid = pid, .kind = ENTRY_REPLY, .at = bpf_ktime_get_ns()};
  bpf_ringbuf_output(&bun_entries, &e, sizeof(e), BPF_RB_NO_WAKEUP);
}

SEC("uprobe.multi")
int bun_enter(struct pt_regs *ctx)
{
  OWN_STACK(ctx, bpf_get_attach_cookie(ctx));
  __u32 zero = 0, tid = bpf_get_current_pid_tgid();
  __u64 *hits = bpf_map_lookup_elem(&bun_hits, &zero);
  if (hits)
    ++*hits;
  struct bun_thread *t = bpf_map_lookup_elem(&bun_threads, &tid);
  if (!t) {
    struct bun_thread n = {};
    bpf_map_update_elem(&bun_threads, &tid, &n, BPF_ANY);
    return 0;
  }
  __u32 pid = cur_pid();
  if ((t->left || t->other) && t->slept != BPF_CORE_READ((struct task_struct *)bpf_get_current_task(), nvcsw))
    t->left = t->other = 0;
  t->ran = 1;
  if (!t->left && t->other)
    return 0;
  __u32 *left = t->left ? &t->left : bpf_map_lookup_elem(&bun_posted, &pid);
  struct bun *o = left && *left ? bpf_map_lookup_elem(&buns, &pid) : 0;
  if (!o)
    return 0;
  struct bun_entry e = {.id = t->left ? t->id : 0, .pid = pid, .kind = t->left ? t->more : 0, .at = bpf_ktime_get_ns()};
  __u64 f[5]; // the frame that is made: CodeBlock, function object, number of arguments with this, this, the first of the others
  if (bpf_probe_read_user(f, sizeof(f), (void *)PT_REGS_SP(ctx)) || (__u32)f[2] < 5 || bpf_probe_read_user(&e.head, 8, (void *)f[4]) ||
      (o->generator && (__u8)((e.head >> 40) - o->generator) > 1) || bpf_probe_read_user(&e.exec, 8, (void *)(f[0] + o->owner)) ||
      bpf_probe_read_user(&e.provider, 16, (void *)(e.exec + o->source)))
    return 0;
  e.generator = f[4];
  --*left;
  bpf_ringbuf_output(&bun_entries, &e, sizeof(e), BPF_RB_NO_WAKEUP);
  return 0;
}

// got: the app read more of the reply; seq: the bytes it has read in all. Bytes after a pause belong to the reply only once
// there are more than SMALL of them, and a reply that goes on after SUBSCRIPTION such pauses ended at its first one.
static __always_inline void got(struct round *r, __u32 seq)
{
  __u64 now = bpf_ktime_get_ns();
  if (!r->replied) {
    if (r->late && r->mixed < MIXED)
      r->mixed += r->owed ? JOINED : CROSSED;
    if (r->first >= UPLOAD)
      r->http |= REST;
    else
      r->http &= ~REST;
    r->late  = 0;
    r->tail  = seq;
    r->first = now;
  } else {
    if (r->owed)
      r->owed--;
    if (now - r->at >= PAUSE_NS) {
      r->late = 1;
      r->tail = r->seq;
      if (!r->bursts)
        r->first = r->end;
    } else if (now - r->at >= APART_NS && !r->late && !r->bursts) { // for farewell
      r->tail  = r->seq;
      r->first = r->end;
    }
  }
  if (r->late && seq - r->tail > SMALL) {
    r->late = 0;
    if (r->bursts < SUBSCRIPTION && ++r->bursts == SUBSCRIPTION)
      r->end = r->first;
  }
  if (!r->late && r->bursts < SUBSCRIPTION)
    r->end = now;
  r->at      = now;
  r->seq     = seq;
  r->replied = 1;
  r->unheard = 0;
  bun_got(r);
}

// ending: what the app read last, after a pause, has the size of a TLS close alert: 24 bytes in TLS 1.3; 31 or 23 in 1.2, with AES-GCM
// or ChaCha20. Two bytes of data have it too.
static __always_inline int ending(const struct round *r)
{
  __u32 n = r->seq - r->tail;
  return r->http & IN_TLS && r->replied && !r->late && !r->bursts && (n == 24 || n == 31 || n == 23);
}

// farewell: the peer ends the connection. Such a record right before it was the alert, no part of the reply.
static __always_inline void farewell(struct round *r)
{
  if (ending(r))
    r->end = r->first;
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

// begin stores a new call in map and, if it (or its waker: wid) was picked, unwinds the current stack with its id.
static __always_inline int begin(struct pt_regs *ctx, void *map, __u64 key, struct round *r, __u64 wid)
{
  __u64 bits = wid ? wid & ~(WAKER_BIT | ID_COUNTER | 0xffffULL << 48) : walk_bits(r->kind >> 4 & 3, r->pid, r->dport, &r->fp);
  r->wid     = bits & ID_NOSTACK ? 0 : wid;
  r->id      = next_id(bits);
  if (!r->id)
    return 0;
  r->start = r->at = bpf_ktime_get_ns();
  bpf_map_update_elem(map, &key, r, BPF_ANY);
  if (!(bits & ID_NOSTACK))
    bpf_tail_call(ctx, &progs, 0);
  return 0;
}

// command: the send begins a request of a protocol whose clients send one while others wait: Redis, Cassandra, Kafka.
static __always_inline int command(struct msghdr *msg, __u64 size)
{
  const __u8 *p = 0;
  __u8 b[9]     = {};
  __u64 n       = msg_buf(msg, size, &p);
  if (n < 4 || bpf_probe_read_user(b, 4, p))
    return 0;
  __u32 len = (__u32)b[0] << 24 | b[1] << 16 | b[2] << 8 | b[3];
  if (n == 4 && size > 4) // Kafka's Java client: the length in a buffer of its own
    return len + 4 == size;
  if (n < 9 || bpf_probe_read_user(b + 4, 5, p + 4))
    return 0;
  if (len + 4 == size) // a length, the API's number below 100, its version
    return !b[4] && b[5] < 100 && !b[6];
  if (b[0] >= 3 && b[0] <= 5) // a version, flags, the stream, QUERY, PREPARE, EXECUTE or BATCH
    return b[4] == 7 || b[4] == 9 || b[4] == 10 || b[4] == 13;
  return b[0] == '*' && b[1] >= '1' && b[1] <= '9';
}

// naps: which thread runs and how often it has slept: the same for sends that it made without waiting for anything in between.
static __always_inline __u32 naps(void)
{
  struct task_struct *t = (void *)bpf_get_current_task();
  return (__u32)bpf_get_current_pid_tgid() * 0x9e3779b1 + (__u32)BPF_CORE_READ(t, nvcsw);
}

// unsent: the peer has not confirmed all that the app sent.
static __always_inline int unsent(struct sock *sk)
{
  struct tcp_sock *t = (struct tcp_sock *)sk;
  return sk && BPF_CORE_READ(t, write_seq) != BPF_CORE_READ(t, snd_una);
}

// more: the app sends on a connection that has a call: 1 if this is a part of it. It is while the call has no reply: more of the
// request, or of a pipeline. Commands sent apart (owed) have a reply each: until all have come they are one wait. That they have
// is also taken from a silence longer than the call so far, for a server may answer several with one send. After an upload (REST), what
// comes a second after data that the peer has confirmed is a new request: the call was the rest of the upload.
static __always_inline int more(struct sock *sk, struct round *cur, struct msghdr *msg, __u64 size)
{
  __u64 now = bpf_ktime_get_ns(), since = now - cur->at;
  if (!cur->start || cur->mixed >= MIXED)
    return 0;
  if (cur->replied) {
    if (!cur->owed || since >= cur->end - cur->start)
      return 0;
    cur->replied = cur->tail = cur->first = 0;
    cur->late    = 1;
  } else if (since >= APART_NS && cur->first < UPLOAD && cur->owed < 255 && cur->end != naps() && command(msg, size)) {
    cur->owed++;
  } else if (since >= SILENT_NS && !(cur->http & 3) && (cur->first + size < UPLOAD || (cur->http & REST && !unsent(sk)))) {
    return 0;
  }
  cur->first += size;
  cur->at  = now;
  cur->end = naps();
  return 1;
}

static __always_inline int count_untimed(const struct round *r, __u16 why)
{
  struct untimed_key k = {.pid = r->pid, .port = r->dport, .why = why};
  __u64 one = 1, *c = bpf_map_lookup_elem(&untimed, &k);
  if (c)
    __sync_fetch_and_add(c, 1);
  else
    bpf_map_update_elem(&untimed, &k, &one, BPF_ANY);
  return 0;
}

static __always_inline int skip(__u64 key, struct round *n, __u8 why)
{
  n->skip = why;
  bpf_map_update_elem(&rounds, &key, n, BPF_ANY);
  return why == SKIP_PARCA ? 0 : count_untimed(n, why);
}

// closed: the connection of r is over; how: the way it ended if its call has no reply.
static __always_inline void closed(__u64 key, struct round *r, __u16 how)
{
  __u64 now = bpf_ktime_get_ns();
  if (r->start && r->replied)
    emit(r, r->end, 0);
  else if (r->start && !(r->http & 3) && r->at - r->start >= ONE_WAY_NS) // an HTTP one is a long upload that failed
    count_untimed(r, UNTIMED_ONE_WAY);
  else if (r->start && (how != END_NONE || now - r->start >= FAREWELL_NS))
    emit(r, now, how);
  bpf_map_delete_elem(&rounds, &key);
}

// sent: the app sends on a client connection that is timed; cur: what is known of it (0: its first send), n: its next call.
// Ends the last call and starts the next.
static __always_inline int sent(struct pt_regs *ctx, __u64 key, struct round *cur, struct round *n, struct msghdr *msg, __u64 size)
{
  struct scratch *s = head_of(msg, size);
  if (!s)
    return 0;
  const __u8 *b = s->b;
  n->conn       = cur ? cur->conn : 0;
  n->fp         = fp_of(s, size, key, cur ? cur->fp : 0, &n->conn);
  barrier();
  const __u8 *p = (const __u8 *)s->p;
  int tls       = tls_of(s, size);
  int h2        = tls == TLS_H2 || (!tls && is_h2(b, s->n, p));
  int open      = cur && cur->start && !cur->replied;
  n->http       = tls ? IN_TLS : http_of(b);
  n->late &= tls ? 0 : (b[0] - '+' + 0U) >> 31; // Redis, Kafka, Cassandra. PostgreSQL's messages begin with a letter: a notification
  if (cur)
    n->http |= cur->http & REST;
  if (cur && cur->mixed >= MIXED)
    return skip(key, n, UNTIMED_OVERLAP);
  if (tls == TLS_CTL && cur && ending(cur)) // the app answers a close alert, if it is one: the end of the connection tells
    return 0;
  if (cur && cur->start && !open) {
    emit(cur, cur->end, 0);
    cur->start = 0;
    cur->mixed -= !!cur->mixed;
  }
  n->mixed = cur ? cur->mixed : 0;
  n->first = size;
  n->end   = naps();
  if (h2)
    return skip(key, n, UNTIMED_H2); // an open call on it is dropped: it was not one call
  if (cur ? (cur->http & 3) == 2 && b[0] >= 128 && b[1] >= 128 : messages(b, size)) // after a GET: a WebSocket's masked frame
    return skip(key, n, UNTIMED_MANY);
  if (!cur && tls && (n->dport == 5671 || n->dport == 8883 || n->dport == 4222)) // AMQP, MQTT, NATS: only their ports tell them
    return skip(key, n, UNTIMED_MANY);
  if (!cur && tls == TLS_DATA && !database(n->dport))
    return skip(key, n, UNTIMED_OLD);
  if (tls == TLS_CTL || unanswered(b, size) || (cur && cur->http == (REST | 1) && !method(b))) // or the rest of an upload
    return 0;
  if (open && (n->unheard = cur->unheard + 1) >= UNHEARD) // the app goes on without a reply
    return skip(key, n, UNTIMED_ONE_WAY);
  if (tls == TLS_HELLO) {
    n->conn = s->host;
    n->fp   = (s->host & 0x7fffffff) | 1;
  }
  return begin(ctx, &rounds, key, n, waker_of());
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
  __u64 pt  = bpf_get_current_pid_tgid();
  __u32 pid = cur_pid();
  if (!pid || pid == self_pid) // what is known first, before any read (this fires on every futex wake on the host)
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
  // What it queued is not known here: how deep it is on its stack tells callers apart instead.
  struct pt_regs *u = (struct pt_regs *)bpf_task_pt_regs(bpf_get_current_task_btf()); // kernel 5.15+
  __u32 fp          = (PT_REGS_SP_CORE(u) & 0xfff) << 8 | 1;
  struct wake n     = {.at = now, .id = next_id(WAKER_BIT | walk_bits(0, pid, 0, &fp))};
  if (!n.id)
    return 0;
  bpf_map_update_elem(&wakes, &tid, &n, BPF_ANY); // a waker not unwound is kept too: its call follows it
  if (!(n.id & ID_NOSTACK))
    bpf_tail_call(ctx, &progs, 0);
  return 0;
}

SEC("kprobe/tcp_sendmsg")
int BPF_KPROBE(send_enter, struct sock *sk, struct msghdr *msg, size_t size)
{
  __u32 pid = cur_pid();
  if (!pid || pid == self_pid)
    return 0;
  __u64 key         = (__u64)sk;
  struct round *cur = bpf_map_lookup_elem(&rounds, &key);
  if (cur ? cur->skip || more(sk, cur, msg, size) : is_server(sk))
    return 0;
  __u16 port      = cur ? 0 : BPF_CORE_READ(sk, __sk_common.skc_dport);
  struct round *n = new_round(pid, cur ? cur->dport : bpf_ntohs(port), 0);
  if (!n)
    return 0;
  if (!cur && to_parca(BPF_CORE_READ(sk, __sk_common.skc_family), port, __builtin_preserve_access_index(&sk->__sk_common.skc_daddr),
                       __builtin_preserve_access_index(&sk->__sk_common.skc_v6_daddr)))
    return skip(key, n, SKIP_PARCA);
  struct tcp_sock *t = (struct tcp_sock *)sk;
  n->tail            = BPF_CORE_READ(t, write_seq);
  n->seq             = BPF_CORE_READ(t, rcv_nxt); // what is here before the request goes out is no reply to it: to another, or a notification
  __u32 here         = n->seq - BPF_CORE_READ(t, copied_seq);
  n->late            = (here | -here) >> 31; // 1 if there is some
  return sent(ctx, key, cur, n, msg, size);
}

#define DNS_NS 30000000000ULL // glibc gives up a lookup after this long

// DNS: a UDP send to port 53. A and AAAA sent together are one call, until the last reply, and so is a query sent again because
// nothing came, or not both replies. Unconnected sockets (sendto) name the port in msg_name.
SEC("kprobe/udp_sendmsg")
int BPF_KPROBE(udp_send_enter, struct sock *sk, struct msghdr *msg, size_t size)
{
  __u16 port = 0;
  void *name = BPF_CORE_READ(msg, msg_name);
  if (name)
    bpf_probe_read_kernel(&port, sizeof(port), name + 2); // sin_port and sin6_port: offset 2
  else
    port = BPF_CORE_READ(sk, __sk_common.skc_dport);
  if (port != bpf_htons(53))
    return 0;
  __u32 pid = cur_pid();
  if (!pid || pid == self_pid)
    return 0;
  __u64 key         = (__u64)sk;
  struct round *cur = bpf_map_lookup_elem(&rounds, &key);
  struct scratch *s = head_of(msg, size);
  if (!s)
    return 0;
  __u32 id = s->b[0] << 8 | s->b[1]; // the query's number: conn has those of the call's first two
  if (cur) {
    int known = id == (cur->conn & 0xffff) || id == cur->conn >> 16;
    if (!cur->replied) { // known: sent again, or udpv6_sendmsg handing a v4-mapped send to udp_sendmsg
      if (!known && !cur->owed)
        cur->conn |= id << 16, cur->owed = 1;
      return 0;
    }
    if (known && cur->owed && bpf_ktime_get_ns() - cur->start < DNS_NS) {
      cur->replied = 0;
      return 0;
    }
    emit(cur, cur->end, 0);
  }
  struct round *n = new_round(pid, 53, K_UDP);
  if (!n)
    return 0;
  n->conn = id;
  s->t  = (struct text){.at = 12, .end = s->n, .stop = ANY, .eol = 0, .lines = 1}; // the name, after the header
  n->fp = text_fp(s->b, &s->t);
  return begin(ctx, &rounds, key, n, 0);
}

// TCP connect: from tcp_v4_connect (the app's connect call) until the socket leaves SYN_SENT. LRU: one that
// fails inside tcp_v4_connect (no route, no free port) never gets there; its entry is evicted.
struct {
  __uint(type, BPF_MAP_TYPE_LRU_HASH);
  __uint(max_entries, 8192); // more on large hosts: probes.go sizeMaps
  __type(key, __u64); // struct sock *
  __type(value, struct round);
} conns SEC(".maps");

SEC("kprobe/tcp_v4_connect") // and tcp_v6_connect
int BPF_KPROBE(connect_enter, struct sock *sk, struct sockaddr *uaddr)
{
  __u32 pid = cur_pid();
  if (!pid || pid == self_pid)
    return 0;
  __u16 sa[2]; // sockaddr_in and sockaddr_in6: family, port, then the address at 4 or 8
  if (bpf_probe_read_kernel(sa, sizeof(sa), uaddr) || to_parca(sa[0], sa[1], (void *)uaddr + 4, (void *)uaddr + 8))
    return 0;
  __u64 key         = (__u64)sk;
  struct round *cur = bpf_map_lookup_elem(&conns, &key);
  if (cur && bpf_ktime_get_ns() - cur->start < 1000000)
    return 0; // tcp_v6_connect passing a v4-mapped address to tcp_v4_connect: one connect
  struct round *n = new_round(pid, bpf_ntohs(sa[1]), K_CONNECT);
  if (!n)
    return 0;
  n->fp = 1;
  return begin(ctx, &conns, key, n, 0);
}

// Every change of a TCP socket's state: a connect that ended, and the end of a connection. A closed socket's memory is
// reused by new ones, so its entry must go. A call with no reply yet ends here, marked with how the connection did.
SEC("raw_tp/inet_sock_set_state")
int BPF_PROG(state_change, struct sock *sk, int old, int state)
{
  __u64 key = (__u64)sk;
  __u64 now = bpf_ktime_get_ns();
  __u16 how = 0;
  if (old == TCP_SYN_SENT) {
    struct round *c = bpf_map_lookup_elem(&conns, &key);
    if (c) {
      if (state == TCP_CLOSE) {
        int err = BPF_CORE_READ(sk, sk_err); // set before; 0 when the app closed it
        how     = err == 111 ? END_REFUSED : err == 110 ? END_TIMEOUT : err ? END_ERROR : END_NONE;
      }
      emit(c, now, how);
      bpf_map_delete_elem(&conns, &key);
    }
  }
  accepted(sk, old);
  int app = ended_by_app(sk, state);
  if (app < 0 && state != TCP_CLOSE_WAIT)
    return 0;
  struct round *r = bpf_map_lookup_elem(&rounds, &key);
  if (!r)
    return 0;
  if (state == TCP_CLOSE_WAIT)
    farewell(r);
  if (app < 0)
    return 0;
  if (unread(sk) > 1) // the reply is here; the peer closed before the app read it
    how = 0;
  else if (app && unread(sk) && now - r->start < FAREWELL_NS) // the peer took a farewell (inside TLS) as one; the app never looked
    how = END_NONE;
  else if (old == TCP_CLOSE_WAIT || (app && state == TCP_CLOSE && old != TCP_ESTABLISHED)) // or after the app's shutdown(SHUT_WR)
    how = END_CLOSED;
  else
    how = app ? END_NONE : END_RESET;
  closed(key, r, how);
  return 0;
}

// Fires for each piece that tcp_recvmsg copied to the app, before it returns: no return probe, whose room for
// threads that sleep inside the call is limited.
SEC("raw_tp/tcp_rcv_space_adjust")
int BPF_PROG(recv_piece, struct sock *sk)
{
  __u64 key          = (__u64)sk;
  struct round *r    = bpf_map_lookup_elem(&rounds, &key);
  struct tcp_sock *t = (struct tcp_sock *)sk;
  if (!r || !r->start)
    return 0;
  __u32 seq = BPF_CORE_READ(t, copied_seq);
  if ((__s32)(seq - r->seq) <= 0) // nothing new (splice(2) looks before there is), or it was here before the request (send_enter)
    return 0;
  // The peer had not a byte of the request when it sent these (its ACK says so): the reply to an earlier call, or a farewell.
  if (!r->replied && r->tail && (__s32)(BPF_CORE_READ(t, snd_una) - r->tail) <= 0) {
    r->late = 1;
    r->seq  = seq;
    return 0;
  }
  got(r, seq);
  if (r->http & IN_TLS && BPF_CORE_READ(sk, __sk_common.skc_state) == TCP_CLOSE_WAIT) // it had ended before the app looked
    farewell(r);
  return 0;
}

SEC("kprobe/skb_consume_udp") // at the end of each UDP receive
int BPF_KPROBE(udp_recv, struct sock *sk)
{
  __u64 key       = (__u64)sk;
  struct round *r = bpf_map_lookup_elem(&rounds, &key);
  if (r && r->start)
    got(r, r->seq + SMALL + 1); // a reply however small
  return 0;
}

SEC("kprobe/sk_common_release") // the close of a UDP socket
int BPF_KPROBE(udp_close, struct sock *sk)
{
  __u64 key       = (__u64)sk;
  struct round *r = bpf_map_lookup_elem(&rounds, &key);
  if (r)
    closed(key, r, END_NONE);
  return 0;
}

// Unix stream sockets (-unix): a database or other server reached over a socket path (/var/run/postgresql/.s.PGSQL.5432,
// mysqld.sock, redis.sock) or an abstract name; no port. The client's side only: a socket with no address of its own whose peer has
// one. The server's accepted socket carries its listener's address; both ends of a socketpair have none. A client that
// bound its own address (or was autobound by SO_PASSCRED) is not timed. Loaded apart from the programs above (net.go).

// Thread id inside unix_stream_recvmsg -> its socket.
struct {
  __uint(type, BPF_MAP_TYPE_LRU_HASH);
  __uint(max_entries, 16384);
  __type(key, __u32);
  __type(value, __u64);
} rsk SEC(".maps");

// unix_sock is not in the headers: a local view, relocated by CO-RE.
struct unix_sock___prioby {
  struct unix_address *addr;
  struct sock *peer;
} __attribute__((preserve_access_index));

static __always_inline int unix_client(struct sock *sk)
{
  struct unix_sock___prioby *u = (void *)sk;
  if (BPF_CORE_READ(u, addr))
    return 0;
  struct unix_sock___prioby *p = (void *)BPF_CORE_READ(u, peer);
  return p && BPF_CORE_READ(p, addr);
}

SEC("kprobe/unix_stream_sendmsg")
int BPF_KPROBE(unix_send_enter, struct socket *sock, struct msghdr *msg, size_t size)
{
  __u32 pid = cur_pid();
  if (!pid || pid == self_pid)
    return 0;
  struct sock *sk   = BPF_CORE_READ(sock, sk);
  __u64 key         = (__u64)sk;
  struct round *cur = bpf_map_lookup_elem(&rounds, &key);
  if (cur ? cur->skip || more(0, cur, msg, size) : !sk || !unix_client(sk))
    return 0;
  struct round *n = new_round(pid, 0, K_UNIX);
  return n ? sent(ctx, key, cur, n, msg, size) : 0;
}

SEC("kprobe/unix_stream_recvmsg")
int BPF_KPROBE(unix_recv_enter, struct socket *sock)
{
  __u64 key = (__u64)BPF_CORE_READ(sock, sk);
  if (!bpf_map_lookup_elem(&rounds, &key))
    return 0;
  __u32 tid = (__u32)bpf_get_current_pid_tgid();
  bpf_map_update_elem(&rsk, &tid, &key, BPF_ANY);
  return 0;
}

SEC("kretprobe/unix_stream_recvmsg")
int BPF_KRETPROBE(unix_recv_exit, int ret) // int: a 64-bit read would not sign-extend -EAGAIN
{
  __u32 tid  = (__u32)bpf_get_current_pid_tgid();
  __u64 *key = bpf_map_lookup_elem(&rsk, &tid);
  if (!key)
    return 0;
  struct round *r = ret > 0 ? bpf_map_lookup_elem(&rounds, key) : 0;
  bpf_map_delete_elem(&rsk, &tid);
  if (r && r->start)
    got(r, r->seq + ret);
  return 0;
}

SEC("kprobe/unix_release") // the socket's last close
int BPF_KPROBE(unix_close_enter, struct socket *sock)
{
  struct sock *sk = BPF_CORE_READ(sock, sk);
  __u64 key       = (__u64)sk;
  struct round *r = sk ? bpf_map_lookup_elem(&rounds, &key) : 0;
  if (r)
    closed(key, r, BPF_CORE_READ(sk, sk_shutdown) & 1 ? END_CLOSED : END_NONE); // 1: the peer closed
  return 0;
}
