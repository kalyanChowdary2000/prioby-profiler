/* SPDX-License-Identifier: GPL-2.0 */
/* What a client sends (net.bpf.c), told from its first bytes: the fingerprint of a request (fp_of), HTTP/2 (is_h2), TLS (tls_of),
 * and what gets no answer (unanswered) or is no call at all (messages). Include after shape.h. */

// mysql_cmd: the send is a MySQL command: length, sequence number 0, the command.
static __always_inline int mysql_cmd(const __u8 *b, __u64 size)
{
  return !b[3] && b[4] && b[4] < 32 && le32(b) + 4 == size;
}

// A prepared statement runs by its name or number, which alone says little: S_1 is another statement on each connection, and some
// drivers use no name twice. So the fingerprint of the text it was prepared with is kept.
struct stmt {
  __u64 sk; // the connection
  __u8 name[56]; // PostgreSQL: its name; MySQL: its number, the server counts those of a connection from 1
};

struct {
  __uint(type, BPF_MAP_TYPE_LRU_HASH);
  __uint(max_entries, 16384);
  __type(key, struct stmt);
  __type(value, __u32);
} stmts SEC(".maps");

struct {
  __uint(type, BPF_MAP_TYPE_PERCPU_ARRAY);
  __uint(max_entries, 1);
  __type(key, __u32);
  __type(value, struct stmt);
} stmt_key SEC(".maps");

#define RUNS (1U << 31) // the request runs a statement that an earlier one prepared, whose fingerprint has this bit clear

// fp_of: the fingerprint of the request in s, of size in all, on connection sk; last: that of the request before it;
// *conn: what is known of the connection: a hash of the server's name (TLS), or how many MySQL statements were prepared on it.
static __always_inline __u32 fp_of(struct scratch *s, __u64 size, __u64 sk, __u32 last, __u32 *conn)
{
  const __u8 *b  = s->b;
  __u32 zero     = 0;
  struct stmt *k = bpf_map_lookup_elem(&stmt_key, &zero);
  if (!k)
    return 0;
  __builtin_memset(k, 0, sizeof(*k));
  s->t = (struct text){.end = s->n, .stop = ANY, .eol = ANY, .lines = 1};
  if (b[0] == 23 && b[1] == 3) { // TLS data: only the server's name and the size tell calls apart: four classes per doubling
    __u32 e = ilog2(size) & 31;
    return ((*conn ^ (e << 3 | (__u32)(size << 2 >> e & 3) << 1)) & 0x7fffffff) | 1;
  }
  if (mysql_cmd(b, size)) {
    s->t.at = 5;
    if (b[4] == 22) { // COM_STMT_PREPARE
      k->sk                = sk;
      *(__u32 *)&k->name   = ++*conn;
    } else if (b[4] == 23) { // COM_STMT_EXECUTE
      k->sk              = sk;
      *(__u32 *)&k->name = le32(b + 5);
      __u32 *fp          = bpf_map_lookup_elem(&stmts, k);
      return fp ? *fp | RUNS : le32(b + 5) << 8 | 1;
    }
  } else if ((__u8)((b[0] | 32) - 'a') < 26 && !b[1]) { // PostgreSQL: type, length, text
    s->t.at  = 5;
    s->t.eol = 0;
    if (b[0] == 'P') { // Parse: the statement's name, its text
      long l = bpf_probe_read_kernel_str(k->name, sizeof(k->name), b + 5);
      if (l > 1)
        k->sk = sk;
      s->t.at = 5 + l;
    } else if (b[0] == 'B' && !b[5]) { // Bind: the portal's name, the statement's
      if (!b[6]) // none: the statement that the last request prepared
        return last | RUNS;
      long l    = bpf_probe_read_kernel_str(k->name, sizeof(k->name), b + 6);
      k->sk     = sk;
      __u32 *fp = bpf_map_lookup_elem(&stmts, k);
      if (fp)
        return *fp | RUNS;
      k->sk    = 0; // prepared before this program was loaded, or in the middle of a send
      s->t.at  = 6;
      s->t.raw = l > 24 ? ~0U : 0; // a digest of the statement (pgx) counts in full, of a name with a number (s1, S_1) the letters
    } else if (b[0] == 'p') { // a password
      s->t.end = 0;
    }
  } else if (le32(b + 12) == 2013) { // MongoDB OP_MSG: the command, its collection and the first names after them
    s->t.at  = 26;
    s->t.end = s->n > 66 ? 66 : s->n;
  } else if (b[0] == '*') { // Redis: the command and its key, the key up to a colon
    s->t.stop  = ':';
    s->t.eol   = '\r';
    s->t.lines = 5;
  } else if ((b[0] == 1 || b[0] == 3) && b[1] == 1) { // SQL Server: a batch or a procedure call, in UTF-16
    s->t.at = 30;
  } else if (b[0] >= ' ') { // HTTP and other text: the first line, without a query
    s->t.stop = '?';
    s->t.eol  = '\r';
  } else { // lengths and numbers of the message come first
    s->t.at = 12;
  }
  __u32 fp = text_fp(b, &s->t);
  if (k->sk) // prepared with it
    bpf_map_update_elem(&stmts, k, &fp, BPF_ANY);
  return fp;
}

// http_of: 2 for an HTTP GET, 1 for another request that can have a body, 3 for the data of a PostgreSQL COPY, which are one.
static __always_inline __u8 http_of(const __u8 *b)
{
  __u32 w = le32(b);
  if (w == 0x20544547) // "GET "
    return 2;
  if ((w & 0xffff) == 'd')
    return 3;
  return w == 0x54534f50 || w == 0x20545550 || w == 0x43544150 || w == 0x454c4544; // POST, "PUT ", PATC, DELE
}

// capital: the top bit is set if c is a capital letter. No branch: see ilog2.
static __always_inline __u32 capital(__u32 c)
{
  c -= 'A';
  return (c - 26) & ~c;
}

// method: the send begins as an HTTP request does: four capitals, or three and a blank.
static __always_inline int method(const __u8 *b)
{
  return (capital(b[0]) & capital(b[1]) & capital(b[2]) & (capital(b[3]) | ((b[3] ^ ' ') - 1U))) >> 31;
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

// is_h2: a send that starts with b (its n bytes at p are contiguous) starts with the client preface, or with HTTP/2 frames that fit
// the buffer: frames that end exactly at its end, a header alone (the payload in the next iovec), or two whole frames in a row.
// Cleartext only: over TLS, tls_of reads ALPN from the ClientHello.
static __always_inline int is_h2(const __u8 *b, __u64 n, const __u8 *p)
{
  if (n < 9)
    return 0;
  if (le32(b) == 0x20495250 && b[4] == '*') // "PRI *"
    return 1;
  __u8 f[9];
  __u32 l;
  __u64 off = 0;
  if (!h2_frame(b, &l))
    return 0;
  for (int i = 0; i < 4; i++) {
    off += 9 + l;
    if (off == n || (i == 0 && n == 9) || (i == 1 && off <= n))
      return 1;
    if (off + 9 > n || bpf_probe_read_user(f, 9, p + off) || !h2_frame(f, &l))
      return 0;
  }
  return 1; // four whole frames in a row
}

// database: the port of one, whose protocol has nothing of HTTP/2: PostgreSQL, PgBouncer, MySQL, SQL Server, Redis, MongoDB.
static __always_inline int database(__u16 port)
{
  return port == 5432 || port == 6432 || port == 3306 || port == 1433 || port == 6379 || port == 6380 || port == 27017;
}

// What a send's first TLS record is (RFC 8446 section 5.1).
#define TLS_HELLO 1 // a ClientHello
#define TLS_H2 2 // one that offers HTTP/2 by ALPN (RFC 7301): the connection may carry many calls at once
#define TLS_CTL 3 // a handshake record after it, a ChangeCipherSpec or an alert: not a request
#define TLS_DATA 4

// alpn_h2: the ALPN extension's protocol list (at p, n bytes left) names "h2" among its first 4. b: 40 bytes in a map (before 5.12
// a program cannot read its stack at an offset that varies).
static __always_inline int alpn_h2(__u8 *b, const __u8 *p, __u64 n)
{
  __builtin_memset(b, 0, 40);
  if (n < 5 || bpf_probe_read_user(b, n < 32 ? 5 : 32, p))
    return 0;
  __u32 i = 2; // after the list length
  for (int k = 0; k < 4; k++) {
    barrier_var(i);
    const __u8 *q = b + (i & 31);
    if (i > 29)
      return 0;
    if (q[0] == 2 && q[1] == 'h' && q[2] == '2')
      return 1;
    i += 1 + q[0];
  }
  return 0;
}

// name_hash: of the server's name in a ClientHello (RFC 6066 section 3): l bytes at p, the first 32 count.
static __always_inline __u32 name_hash(const __u8 *p, __u32 l)
{
  __u64 w[4] = {};
  if (l > sizeof(w))
    l = sizeof(w);
  if (bpf_probe_read_user(w, l, p))
    return 0;
  const __u64 m = 0x9e3779b97f4a7c15ULL;
  return (((w[0] * m ^ w[1]) * m ^ w[2]) * m ^ w[3]) * m >> 32;
}

// tls_of: a TLS_ value, or 0, for the send in s, of size in all; of a ClientHello it also fills s->host and s->h2.
static __always_inline int tls_of(struct scratch *s, __u64 size)
{
  const __u8 *b = s->b, *p = (const __u8 *)s->p;
  __u64 n       = s->n;
  s->host = s->h2 = 0;
  if (b[0] < 20 || b[0] > 23 || b[1] != 3 || b[2] > 4)
    return 0;
  __u32 len = (__u32)b[3] << 8 | b[4];
  if (b[0] == 20) // one byte; with the Finished record after it about 60 bytes; a request in the same send makes it more
    return len == 1 ? size <= 100 ? TLS_CTL : TLS_DATA : 0;
  if (b[0] == 21) // 2 bytes, or encrypted (TLS 1.2: with nonce and tag)
    return len >= 2 && len <= 40 ? TLS_CTL : 0;
  if (b[0] == 23) // in TLS 1.3 an alert is data too: alert 2, type 1, tag 16, alone in the send
    return size == 24 && len == 19 ? TLS_CTL : TLS_DATA;
  if (len + 5 > size)
    return 0;
  // Certificate, ClientKeyExchange, CertificateVerify, Finished (TLS 1.2); a byte that is none of
  // these is another protocol that happened to start like a record
  if (b[5] == 11 || b[5] == 15 || b[5] == 16 || b[5] == 20)
    return TLS_CTL;
  if (b[5] != 1)
    return 0;
  // ClientHello: record 5, handshake header 4, version 2, random 32, then the session id,
  // cipher suites, compression methods and the extensions, each after its length.
  __u64 off = 43;
  __u8 l1;
  __u16 l2;
  if (off >= n || bpf_probe_read_user(&l1, 1, p + off))
    return TLS_HELLO;
  off += 1 + l1;
  if (off + 2 > n || bpf_probe_read_user(&l2, 2, p + off))
    return TLS_HELLO;
  off += 2 + bpf_ntohs(l2);
  if (off >= n || bpf_probe_read_user(&l1, 1, p + off))
    return TLS_HELLO;
  off += 1 + l1 + 2; // and the extensions' total length
  for (int k = 0; k < 32; k++) {
    __u16 e[2]; // type, length
    if (off + 4 > n || bpf_probe_read_user(e, sizeof(e), p + off))
      break;
    __u32 l = bpf_ntohs(e[1]);
    if (e[0] == 0 && l > 5) // server_name: the list's length, the type, the name's length
      s->host = name_hash(p + off + 9, l - 5);
    else if (bpf_ntohs(e[0]) == 16)
      s->h2 = alpn_h2(s->alpn, p + off + 4, n - off - 4);
    off += 4 + l;
  }
  return s->h2 ? TLS_H2 : TLS_HELLO;
}

// unanswered: a message that gets no reply, or one that nobody waits for: MySQL's COM_QUIT, COM_STMT_SEND_LONG_DATA and
// COM_STMT_CLOSE (Go's driver sends one after each query with arguments), PostgreSQL's Terminate, what a replica tells of itself, and
// Close with only a Sync after it (Rust's drivers send one before each query, for the statement of the last).
static __always_inline int unanswered(const __u8 *b, __u64 size)
{
  if (mysql_cmd(b, size))
    return b[4] == 1 || b[4] == 24 || b[4] == 25;
  // CopyData: a standby's status update ('r') or its feedback ('h'), 0 if it is one. One branch for both: the verifier follows each.
  __u64 d        = le32(b) ^ 'd';
  __u64 update   = d | (b[4] ^ 38) | (b[5] ^ 'r') | (__u32)(size ^ 39);
  __u64 feedback = d | (b[4] ^ 29) | (b[5] ^ 'h') | (__u32)(size ^ 30);
  if (!(update * feedback))
    return 1;
  return (b[0] == 'X' && size == 5) || (b[0] == 'C' && !b[1] && !b[2] && size == 6 + (b[3] << 8 | b[4]));
}

// messages: the first send seen on a connection is one of a protocol that sends messages, not calls, new or already open.
static __always_inline int messages(const __u8 *b, __u64 size)
{
  __u32 w = le32(b), end = 7 + ((__u32)b[3] << 24 | b[4] << 16 | b[5] << 8 | b[6]), l = b[1] & 127;
  int inside = end < HEAD;
  barrier_var(end); // or the compiler drops the mask below, which the verifier needs
  if (w == 0x50514d41 || (b[0] && b[0] <= 8 && inside && b[end & (HEAD - 1)] == 0xce)) // AMQP: "AMQP", a frame
    return 1;
  if ((w == 0x4e4e4f43 && b[8] == '{') || w == 0x20425550 || w == 0x42555048 || w == 0x474e4f50) // NATS: "CONNECT {", PUB, HPUB, PONG
    return 1;
  if (b[0] == 0x10 && (le32(b + 4) == 0x5454514d || le32(b + 5) == 0x5454514d)) // MQTT: CONNECT, its length, "MQTT"
    return 1;
  if (l == 126) // a WebSocket's masked frame (RFC 6455 section 5.2)
    l = 2 + (b[2] << 8 | b[3]);
  return b[0] >= 128 && b[1] >= 128 && size == 6 + l;
}
