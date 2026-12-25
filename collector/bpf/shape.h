/* SPDX-License-Identifier: GPL-2.0 */
/* Which calls and requests are unwound, and what counts as a subscription (net.bpf.c, in.bpf.c). Include after sample.h and sock.h.
 * Those of one shape (same process, port, stream and fingerprint of what was sent: the query, command or route without its
 * values) come from the same code. So a few stacks stand for all of them, a rare call is named however busy its neighbours are, and
 * the collector never gives a call the stack of another shape (agg.share).
 * Per shape and period (cfg: 2^e ns, moved by the collector to keep the host's budget) the first call is unwound; after it each one
 * with probability 2^-s, s from the number of calls in the last period, which makes four to eight more: they show how its callers
 * share it. An e over PERIOD_MAX halves those picks with each step instead: many shapes, and the budget still holds. */

#define PAUSE_NS 4000000000ULL // within a reply; under the idle timeouts of servers (5 s and more)
#define SUBSCRIPTION 4 // a reply that goes on after this many pauses is one: its call ended at the first

#define ANY 256 // for text_fp: no byte is this one

// Stack ids of net.bpf.c and in.bpf.c: CPU bits 48-63, WAKER_BIT 47 (net), ID_NOSTACK 46, s bits 40-45,
// stream bits 38-39, per-CPU counter bits 0-37 (join.go mirrors these).
#define ID_NOSTACK (1ULL << 46) // not unwound: the event carries the call, the collector never joins it
#define ID_S_SHIFT 40
#define ID_STREAM_SHIFT 38
#define ID_COUNTER ((1ULL << ID_STREAM_SHIFT) - 1)

#define PERIOD_MAX 36
#define PICKS 2 // 2^2 at least

#define NEW_SHAPES 16 // unwound at first sight per process, port, stream and period; the others share fingerprint 0

struct shape_key {
  __u32 pid;
  __u32 fp;
  __u16 port;
  __u8 stream;
  __u8 count; // 1: no shape; its n counts the new ones of the process, port and stream
};

struct shape {
  __u64 since; // when its period began
  __u32 n; // its calls in the period
  __u32 s;
};

struct {
  __uint(type, BPF_MAP_TYPE_LRU_HASH);
  __uint(max_entries, 16384);
  __type(key, struct shape_key);
  __type(value, struct shape);
} shapes SEC(".maps");

// ilog2: of v < 2^32, rounded down; 0 for 0. No branch: the verifier would follow both sides of each.
static __always_inline __u32 ilog2(__u64 v)
{
  __u32 r = (0xffffULL - v) >> 63 << 4;
  v >>= r;
  __u32 s = (0xffULL - v) >> 63 << 3;
  v >>= s;
  r |= s;
  s = (0xfULL - v) >> 63 << 2;
  v >>= s;
  r |= s;
  s = (0x3ULL - v) >> 63 << 1;
  v >>= s;
  return r | s | (__u32)(v >> 1);
}

// walk_bits: stream, s and ID_NOSTACK as id bits for a call that starts now; *fp (in a map) becomes 0 if it shares that shape.
static __always_inline __u64 walk_bits(__u32 stream, __u32 pid, __u16 port, __u32 *fp)
{
  barrier(); // read *fp from its map, not from a register: see scratch
  __u64 now          = bpf_ktime_get_ns();
  __u64 bits         = (__u64)stream << ID_STREAM_SHIFT;
  __u32 e            = cfg_get(stream, 27, PERIOD_MAX + 4, 33);
  __u32 fewer        = e > PERIOD_MAX ? e - PERIOD_MAX : 0;
  e -= fewer;
  struct shape one   = {.since = now, .n = 1};
  struct shape_key k = {.pid = pid, .fp = *fp, .port = port, .stream = stream};
  struct shape *p    = bpf_map_lookup_elem(&shapes, &k);
  if (!p && k.fp) {
    struct shape_key c = {.pid = pid, .port = port, .stream = stream, .count = 1};
    struct shape *q    = bpf_map_lookup_elem(&shapes, &c);
    if (!q || (now - q->since) >> e) {
      bpf_map_update_elem(&shapes, &c, &one, BPF_ANY);
    } else if (q->n < NEW_SHAPES) {
      q->n++;
    } else {
      *fp = k.fp = 0;
      p          = bpf_map_lookup_elem(&shapes, &k);
    }
  }
  if (!p) {
    bpf_map_update_elem(&shapes, &k, &one, BPF_ANY);
    return bits;
  }
  if ((now - p->since) >> e) {
    __u32 s  = ilog2(p->n) + fewer;
    p->s     = s > PICKS ? s - PICKS : 0;
    p->n     = 1;
    p->since = now;
    return bits; // s 0: it stands for itself (coinClaim)
  }
  __u32 s = p->s & 31;
  if (++p->n >> (PICKS + 1) > 1U << s && s < 20) // more calls than in the last period
    p->s = ++s;
  return bits | (__u64)s << ID_S_SHIFT | (bpf_get_prandom_u32() & ((1U << s) - 1) ? ID_NOSTACK : 0);
}

#define HEAD 128 // a power of two: a masked index is inside

// Where text_fp reads and what it leaves out.
struct text {
  __u32 at; // from this byte
  __u32 end; // to before this one
  __u32 stop; // or to before this character
  __u32 eol; // or to the lines-th of these
  __u32 lines;
  __u32 raw; // ~0: every byte counts
};

// scratch is this CPU's work space for the send that is looked at. Not on the stack, where the verifier would follow each
// combination of the values set in it to the end of the program; what it reads from a map it takes as unknown.
struct scratch {
  __u8 b[HEAD]; // the first bytes of the send, read from the app once for all that look at them
  __u64 p; // where it is
  __u64 n; // the contiguous bytes there; 0: not readable
  struct text t;
  __u32 host; // net.bpf.c, a ClientHello: a hash of the server's name, 0 if it has none
  __u32 h2; // and whether it offers HTTP/2
  __u8 alpn[40]; // the start of its protocol list
};

struct {
  __uint(type, BPF_MAP_TYPE_PERCPU_ARRAY);
  __uint(max_entries, 1);
  __type(key, __u32);
  __type(value, struct scratch);
} head SEC(".maps");

// head_of: fills s with the send of size bytes in msg. Of the bytes after it in b, the first 32 are 0.
static __always_inline struct scratch *head_of(struct msghdr *msg, __u64 size)
{
  __u32 k           = 0;
  struct scratch *s = bpf_map_lookup_elem(&head, &k);
  if (!s)
    return 0;
  const __u8 *p = 0;
  __u64 n       = msg_buf(msg, size, &p);
  __builtin_memset(s->b, 0, 32);
  s->p    = (__u64)p;
  s->n    = n;
  __u64 l = n > HEAD ? HEAD : n;
  if (!l || bpf_probe_read_user(s->b, l, p))
    s->n = 0;
  barrier();
  return s;
}

static __always_inline __u32 le32(const __u8 *b)
{
  return b[0] | b[1] << 8 | b[2] << 16 | (__u32)b[3] << 24;
}

// What text_fp does with a byte, by state: KEEP hashes it, the low bits are the next state.
// 0 text; 1 in a number, or in an id that starts with a digit; 2 in 'quoted text'.
#define KEEP 0x80
static const __u8 text[4][256] = {
  {[33 ... 38] = KEEP, ['\''] = KEEP | 2, [40 ... 47] = KEEP, ['0' ... '9'] = 1, [58 ... 126] = KEEP},
  {[33 ... 38] = KEEP, ['\''] = KEEP | 2, [40 ... 44] = KEEP, ['-'] = 1, ['.' ... '/'] = KEEP, ['0' ... '9'] = 1, [':' ... '@'] = KEEP,
   ['A' ... 'Z'] = 1, ['[' ... '^'] = KEEP, ['_'] = 1, ['`'] = KEEP, ['a' ... 'z'] = 1, ['{' ... '~'] = KEEP},
  {[0 ... 38] = 2, ['\''] = KEEP, [40 ... 255] = 2},
};

// text_fp: a hash (FNV-1a) of the text at b that t describes, without numbers, ids, quoted text and blanks; never 0.
static __always_inline __u32 text_fp(const __u8 *b, const struct text *t)
{
  barrier(); // read *t from its map, not from registers: see scratch
  __u32 at = t->at, end = t->end, stop = t->stop, eol = t->eol, lines = t->lines, raw = t->raw, h = 2166136261, st = 0;
  for (int i = 0; i < HEAD && at < end; i++, at++) {
    __u32 c = b[at & (HEAD - 1)];
    lines -= ((c ^ eol) - 1) >> 31; // 1 if equal; a branch that stays in the loop would cost the verifier 12 times as much
    if (c == stop || !lines)
      break;
    __u32 k = st << 8 | c;
    barrier_var(k); // or the compiler drops the mask below, which the verifier of a kernel before 6.2 needs
    __u32 x    = ((const __u8 *)text)[k & 1023];
    __u32 keep = raw | -(x >> 7);
    h          = (h ^ (c & keep)) * (1 | (0x01000192 & keep));
    st         = x & 3;
  }
  return (h & 0x7fffffff) | 1;
}
