// What net.bpf.c makes of the sends, reads and closes of a client: run by TestProbesNative (native_test.go).
// An event is written "start+duration" in ms, with "!" and how the call ended without a reply.
#include "../net.bpf.c"
#include "fake.h"

static __u32 shape_seen, id_walks; // of the last event; events whose stack was unwound

static void on_event(void *p)
{
  static const char *how[] = {"", "!none", "!closed", "!reset", "!refused", "!timeout", "!error"};
  struct event *e = p;
  unsigned l = strlen(seen);
  snprintf(seen + l, sizeof(seen) - l, " %s%g+%g%s%s", e->kind & K_CONNECT ? "connect " : e->kind & K_UDP ? "udp " : e->kind & K_UNIX ? "unix " : "", ms_of(e->start), e->dur / 1000 / 1000.0, how[e->kind & 15],
           e->wid ? " woken" : "");
  shape_seen = e->fp;
  id_walks += !(e->id & ID_NOSTACK);
}

static unsigned short port = 40000;
static struct sock *client(unsigned short to) { return new_sock(TCP_ESTABLISHED, ++port, to); }
static void reads(struct sock *sk, int n)
{
  arrive(sk, n);
  ((struct tcp_sock *)sk)->copied_seq += n;
  recv_piece(sk);
}

static __u64 not_timed(unsigned short to, unsigned short why)
{
  struct untimed_key k = {.pid = thread >> 32, .port = to, .why = why};
  __u64 *n = bpf_map_lookup_elem(&untimed, &k);
  return n ? *n : 0;
}
static void expect_untimed(const char *what, unsigned short to, unsigned short why)
{
  if (not_timed(to, why) != 1) {
    printf("%s: not counted as untimed (port %d, reason %d)\n", what, to, why);
    failed = 1;
  }
  expect(what, "");
}

// shape: the fingerprint of a call that sends size bytes starting with b, on sk.
static __u32 shape(struct sock *sk, const void *b, int size)
{
  clock_ns += 10000000000; // another period, for NEW_SHAPES
  sends(sk, b, size);
  reads(sk, 100);
  sends(sk, "X\0\0\0\4", 5); // PostgreSQL's Terminate: ends the call, starts none
  seen[0] = 0;
  return shape_seen;
}
static void same(const char *what, int want, __u32 a, __u32 b)
{
  if ((a == b) != want) {
    printf("%s: shapes %#x and %#x\n", what, a, b);
    failed = 1;
  }
}

// record: a TLS record of type t with n bytes, whose first is b.
static const __u8 *tls_record(int t, int n, int b)
{
  static __u8 r[256];
  __builtin_memset(r, 0, sizeof(r));
  r[0] = t, r[1] = 3, r[2] = 3, r[3] = n >> 8, r[4] = n, r[5] = b;
  return r;
}
static void sends_tls(struct sock *sk, int size) { sends(sk, tls_record(23, size - 5, 0x5a), size); }

// hello: a ClientHello to the server named name, one offering HTTP/2 or not. The name comes last, as some libraries have it.
static int hello(__u8 *b, int h2, const char *name)
{
  __u8 x[128] = {0, 0, 0, 5, 0, 3, 0, 0, 0, 0, 16, 0, 11, 0, 9, 8, 'h', 't', 't', 'p', '/', '1', '.', '1'}, two[] = {0, 16, 0, 14, 0, 12, 2, 'h', '2', 8, 'h', 't', 't', 'p', '/', '1', '.', '1'};
  int l = 24, o = 43, s = strlen(name);
  if (h2)
    memcpy(x + 9, two, sizeof(two)), l = 9 + sizeof(two);
  memcpy(x + l, (__u8[]){0, 0, 0, s + 5, 0, s + 3, 0, 0, s}, 9);
  memcpy(x + l + 9, name, s), l += 9 + s;
  memcpy(b, tls_record(22, 0, 1), 64);
  b[o++] = 0; // session id
  b[o++] = 0, b[o++] = 2, b[o++] = 0x13, b[o++] = 1; // cipher suites
  b[o++] = 1, b[o++] = 0; // compression
  b[o++] = 0, b[o++] = l;
  memcpy(b + o, x, l);
  o += l;
  b[3] = (o - 5) >> 8, b[4] = o - 5;
  return o;
}

static void ends(void)
{
  struct sock *a = client(443);
  sends(a, "\x16\3\1\0\5\2\0\0\1\0", 10); // no ClientHello: another protocol's bytes
  closes(a);
  seen[0] = 0;

  a = client(5000);
  for (int i = 0; i < 4; i++)
    at(i * 100), sends_tls(a, 400), at(i * 100 + 50), reads(a, 900);
  at(65000), reads(a, 24), sends(a, tls_record(21, 19, 0), 24), closes(a);
  expect("kept alive; the server's close_notify is read 65 s after the last call", "0+50 100+50 200+50 300+50");

  a = client(5000);
  at(0), sends_tls(a, 400), at(50), reads(a, 900), at(70000), closes(a);
  expect("closed after 70 s without a read", "0+50");

  a = client(5000);
  at(0), sends_tls(a, 400), at(50), reads(a, 900), at(60000), peer_closes(a), at(70000), closes(a);
  expect("the peer closes the idle connection first", "0+50");

  a = client(3306);
  at(0), sends(a, "\x0f\0\0\0\3select 1;", 14), at(2), reads(a, 60), at(600000), reads(a, 1), closes(a);
  expect("a pool looks at the connection ten minutes later and finds a farewell", "0+2");

  a = client(80);
  at(0), says(a, "GET /big HTTP/1.1\r\n");
  for (int i = 1; i <= 100; i++)
    at(i * 1000), reads(a, 10);
  closes(a);
  expect("a slow download: each piece within the pause", "0+100000");

  a = client(80);
  at(0), says(a, "GET /report HTTP/1.1\r\n"), at(20), reads(a, 200), at(8000), reads(a, 10000), at(8010), reads(a, 1), at(9000), closes(a);
  expect("headers at once, the body after 8 s", "0+8010");

  a = client(80);
  at(0), says(a, "GET /events HTTP/1.1\r\n"), at(20), reads(a, 200);
  for (int i = 1; i <= 10; i++)
    at(i * 5000), reads(a, 600);
  closes(a);
  expect("a subscription: the call is its first answer", "0+20");

  a = client(80);
  at(0), says(a, "GET /events HTTP/1.1\r\n"), at(20), reads(a, 200);
  for (int i = 1; i <= 10; i++)
    at(i * 5000), reads(a, 60);
  closes(a);
  expect("one of small messages", "0+20");

  a = client(80);
  at(0), says(a, "POST /up HTTP/1.1\r\n"), at(10), sends(a, "body", 1000), at(20), sends(a, "body", 1000), at(70), reads(a, 200), at(80), closes(a);
  expect("a request in three sends", "0+70");

  a = client(80);
  at(0), says(a, "GET /wait HTTP/1.1\r\n"), at(500), closes(a);
  expect("the app gives up after 500 ms", "0+500!none");

  a = client(80);
  at(0), says(a, "GET /last HTTP/1.1\r\n"), at(20), reads(a, 200), at(30), says(a, "bye"), at(30.5), closes(a);
  expect("a farewell just before the close is no call", "0+20");

  a = client(80);
  at(0), says(a, "GET / HTTP/1.1\r\n"), at(300), peer_closes(a), at(310), closes(a);
  expect("the peer closes without a reply", "0+310!closed");

  a = client(80);
  at(0), says(a, "GET / HTTP/1.1\r\n"), at(300), changes(a, TCP_CLOSE);
  expect("a reset", "0+300!reset");

  a = client(80);
  at(0), says(a, "GET / HTTP/1.0\r\n"), at(1), a->sk_shutdown = 2, changes(a, TCP_FIN_WAIT1), changes(a, TCP_FIN_WAIT2);
  at(40), reads(a, 500), at(41), a->sk_shutdown = 3, changes(a, TCP_CLOSE);
  expect("the app shuts down its side, then reads the reply", "0+40");

  a = client(80);
  at(0), says(a, "GET / HTTP/1.1\r\n"), at(30), arrive(a, 500), at(50), closes(a);
  expect("closed with the reply unread", "0+50");
}

static void no_calls(void)
{
  struct sock *a = new_sock(TCP_ESTABLISHED, 8080, 50000);
  __u8 b[256];
  listen_enter(0, new_sock(TCP_LISTEN, 8080, 0));
  a->__sk_common.skc_net = (possible_net_t){}; // the same namespace: see new_sock
  at(0), says(a, "HTTP/1.1 200 OK\r\n"), at(10), reads(a, 100), closes(a);

  a = client(5000);
  at(0);
  for (int i = 0; i < 5; i++)
    at(i * 2000), says(a, "a log line\n");
  closes(a);
  expect_untimed("sends that never get a reply", 5000, UNTIMED_ONE_WAY);

  a = client(6000);
  at(0), says(a, "a log line\n");
  for (int i = 0; i < 200; i++)
    at(i * 500), says(a, "a log line\n");
  closes(a);
  expect_untimed("nor when they come close together", 6000, UNTIMED_ONE_WAY);

  a = client(443);
  sends(a, b, hello(b, 1, "api.pay.example")), at(200000), reads(a, 100), sends_tls(a, 100), at(200010), reads(a, 100), closes(a);
  expect_untimed("HTTP/2 offered over TLS", 443, UNTIMED_H2);

  a = client(8443);
  sends_tls(a, 100), at(200020), reads(a, 100), closes(a);
  expect_untimed("TLS to an HTTPS port that was open before", 8443, UNTIMED_OLD);

  a = client(50051);
  says(a, "PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n"), at(200030), reads(a, 100), closes(a);
  expect_untimed("HTTP/2 in clear text", 50051, UNTIMED_H2);

  a = client(50052);
  sends(a, "\0\0\x04\x01\x04\0\0\0\x05\x82\x86\x84\x87\0\0\5\0\1\0\0\0\5hello", 27), closes(a);
  expect_untimed("HTTP/2 that was open before", 50052, UNTIMED_H2);

  a = client(8000);
  at(0), says(a, "GET /ws HTTP/1.1\r\n"), at(10), reads(a, 150), at(20), sends(a, "\x81\x85\1\2\3\4abcde", 11), at(30), reads(a, 20), closes(a);
  if (not_timed(8000, UNTIMED_MANY) != 1)
    printf("a WebSocket is not counted as untimed\n"), failed = 1;
  expect("a WebSocket: its handshake is a call, its messages are not", "0+10");

  a = client(4222);
  says(a, "CONNECT {\"verbose\":false}\r\n"), closes(a);
  expect_untimed("NATS", 4222, UNTIMED_MANY);
  a = client(5672);
  sends(a, "AMQP\0\0\x09\1", 8), closes(a);
  expect_untimed("AMQP", 5672, UNTIMED_MANY);
  a = client(1883);
  sends(a, "\x10\x10\0\4MQTT\4\2\0\x3c\0\4abcd", 18), closes(a);
  expect_untimed("MQTT", 1883, UNTIMED_MANY);

  a = client(443);
  at(0), sends(a, b, hello(b, 0, "api.pay.example")), at(30), reads(a, 3000), at(31), sends(a, tls_record(20, 1, 1), 64), at(32), sends_tls(a, 300), at(80), reads(a, 500), closes(a);
  expect("TLS: the handshake is a call, its last message is not", "0+30 32+48");
}

static int be32(__u8 *b, int v) { return b[0] = v >> 24, b[1] = v >> 16, b[2] = v >> 8, b[3] = v, 4; }

// pg_parse, pg_bind: PostgreSQL's messages for statement name.
static __u32 pg_parse(struct sock *sk, const char *name, const char *text)
{
  __u8 b[256] = {'P'};
  int l = 5 + snprintf((char *)b + 5, 250, "%s%c%s", name, 0, text) + 1 + 2;
  be32(b + 1, l - 1);
  return shape(sk, b, l);
}
static __u32 pg_bind(struct sock *sk, const char *name, const char *arg)
{
  __u8 b[256] = {'B'};
  int l = 6 + snprintf((char *)b + 6, 250, "%s%c%c%c%s", name, 0, 0, 1, arg);
  be32(b + 1, l - 1);
  return shape(sk, b, l);
}
static __u32 mysql(struct sock *sk, int command, const char *text, int l)
{
  __u8 b[256] = {l + 1, 0, 0, 0, command};
  memcpy(b + 5, text, l);
  return shape(sk, b, l + 5);
}

static void shapes_of(void)
{
  struct sock *a = client(80), *b = client(80);
#define S(sk, text) shape(sk, text, sizeof(text) - 1)
  same("a route's ids", 1, S(a, "GET /user/17?x=1 HTTP/1.1\r\n"), S(a, "GET /user/18?y=2 HTTP/1.1\r\n"));
  same("two routes", 0, S(a, "GET /user/17 HTTP/1.1\r\n"), S(a, "GET /cart/17 HTTP/1.1\r\n"));
  same("two methods", 0, S(a, "GET /user/17 HTTP/1.1\r\n"), S(a, "PUT /user/17 HTTP/1.1\r\n"));
  same("a Redis key's id", 1, S(a, "*2\r\n$3\r\nGET\r\n$7\r\nuser:17\r\n"), S(a, "*2\r\n$3\r\nGET\r\n$9\r\nuser:1800\r\n"));
  same("two Redis keys", 0, S(a, "*2\r\n$3\r\nGET\r\n$7\r\nuser:17\r\n"), S(a, "*2\r\n$3\r\nGET\r\n$7\r\ncart:17\r\n"));
  same("two Redis commands", 0, S(a, "*2\r\n$3\r\nGET\r\n$7\r\nuser:17\r\n"), S(a, "*2\r\n$3\r\nDEL\r\n$7\r\nuser:17\r\n"));
  same("a query's values", 1, S(a, "Q\0\0\0\x30select a from t where id = 17 and n = 'Ann'"), S(a, "Q\0\0\0\x31select a from t where id = 9 and n = 'Robert'"));
  same("two queries", 0, S(a, "Q\0\0\0\x30select a from t where id = 17"), S(a, "Q\0\0\0\x31select a from u where id = 17"));
  same("TLS sizes far apart", 0, shape(a, tls_record(23, 100, 1), 105), shape(a, tls_record(23, 200, 1), 205));
  same("TLS sizes close together", 1, shape(a, tls_record(23, 200, 1), 205), shape(a, tls_record(23, 210, 1), 215));

  __u8 h[256];
  __u32 calls[3];
  const char *names[] = {"api.pay.example", "bucket.store.example", "bucket.store.example"};
  for (int i = 0; i < 3; i++) { // three connections, the same request on each
    struct sock *c = client(443);
    sends(c, h, hello(h, 0, names[i])), reads(c, 3000);
    calls[i] = shape(c, tls_record(23, 200, 1), 205);
  }
  same("TLS: one request to two servers", 0, calls[0], calls[1]);
  same("TLS: one request to one server on two connections", 1, calls[1], calls[2]);

  __u32 one = pg_parse(a, "s1", "select one"), two = pg_parse(b, "s1", "select two");
  same("two statements of one name on two connections", 0, one, two);
  __u32 run_one = pg_bind(a, "s1", "x"), run_two = pg_bind(b, "s1", "x");
  same("their runs", 0, run_one, run_two);
  same("a run is not the preparation", 0, one, run_one);
  pg_parse(a, "s2", "select one");
  same("one statement under two names", 1, run_one, pg_bind(a, "s2", "y"));
  same("numbered statements prepared earlier", 1, pg_bind(a, "s77", "x"), pg_bind(b, "s78", "x"));
  same("named ones", 0, pg_bind(a, "loadUser", "x"), pg_bind(b, "loadCart", "x"));
  same("digests", 0, pg_bind(a, "stmtcache_1f00a9b8c7d6e5f4a3b2c1d0", "x"), pg_bind(b, "stmtcache_1f00a9b8c7d6e5f4a3b2c1d1", "x"));
  pg_parse(a, "", "select one");
  same("the statement without a name", 1, run_one, pg_bind(a, "", "x"));

  a = client(3306), b = client(3306);
  mysql(a, 22, "select one", 10), mysql(a, 22, "select two", 10), mysql(b, 22, "select two", 10);
  one = mysql(a, 23, "\1\0\0\0\0\1\0\0\0", 9), two = mysql(a, 23, "\2\0\0\0\0\1\0\0\0", 9);
  same("two MySQL statements", 0, one, two);
  same("one under two numbers", 1, two, mysql(b, 23, "\1\0\0\0\0\1\0\0\0", 9));

  at(0), says(a, "\x0b\0\0\0\3select 1"), at(5), reads(a, 60), at(5.1), sends(a, "\5\0\0\0\x19\1\0\0\0", 9), at(900), sends(a, "\1\0\0\0\1", 5), closes(a);
  expect("MySQL: closing a statement and quitting are no calls", "0+5");
  a = client(5432);
  at(0), sends(a, "C\0\0\0\x0cSs28084\0S\0\0\0\4", 18), at(1), pg_parse(a, "s9", "select nine"), closes(a);
  expect("PostgreSQL: nor is closing a statement", "");
}

static void walks_of(void)
{
  struct sock *a = client(80);
  __u32 n = 0, rare = 0;
  at(0);
  for (int i = 0; i < 100000; i++) { // 100 s: a call each ms, and a rare one every 7 s
    int r = i % 7000 == 6999, w = id_walks;
    at(i), r ? says(a, "GET /rare HTTP/1.1\r\n") : says(a, "GET /busy HTTP/1.1\r\n"), at(i + 0.5), reads(a, 100), at(i + 0.6), sends(a, "X\0\0\0\4", 5);
    seen[0] = 0;
    r ? (rare += id_walks - w) : (n += id_walks - w);
  }
  if (rare != 14) // so few per period of 2^33 ns: all
    printf("a rare call: %u of 14 unwound\n", rare), failed = 1;
  if (n < 80 || n > 170) // 12 periods: the first and 4 more, in the very first about 60
    printf("a busy one: %u of 99986 unwound\n", n), failed = 1;

  char t[64];
  id_walks = 0;
  for (int i = 0; i < 4000; i++) { // a shape of its own each
    snprintf(t, sizeof(t), "GET /%c%c%c HTTP/1.1\r\n", 'a' + i % 20, 'a' + i / 20 % 20, 'a' + i / 400);
    at(200000 + i), says(a, t), at(200000.5 + i), reads(a, 100), at(200000.6 + i), sends(a, "X\0\0\0\4", 5);
    seen[0] = 0;
  }
  if (id_walks < 40 || id_walks > 110) // 16 of their own, then those that share a shape
    printf("shapes that never come back: %u of 4000 unwound\n", id_walks), failed = 1;
}

static void others(void)
{
  struct sock *a = new_sock(TCP_ESTABLISHED, 41000, 53);
  at(0), udp_send_enter(0, a, msg_of("12345678901a\4shop\3svc\0\0\1\0\1"), 28), at(0.1), udp_send_enter(0, a, msg_of("12345678901b\4shop\3svc\0\0\1\0\1"), 28);
  at(10), udp_recv(0, a), at(12), udp_recv(0, a), at(13), udp_close(0, a);
  expect("DNS: A and AAAA are one lookup", "udp 0+12");

  __u16 to[14] = {10, bpf_htons(5432)};
  __u64 me = thread;
  a = new_sock(TCP_SYN_SENT, 41001, 5432);
  at(0), connect_enter(0, a, (void *)to), thread = 77ULL << 32, at(3), changes(a, TCP_ESTABLISHED), thread = me;
  expect("a connect, answered while another process runs", "connect 0+3");
  at(0), a = new_sock(TCP_SYN_SENT, 41002, 5432), connect_enter(0, a, (void *)to), at(1), a->sk_err = 111, changes(a, TCP_CLOSE);
  expect("one refused", "connect 0+1!refused");
  at(0), a = new_sock(TCP_SYN_SENT, 41003, 5432), connect_enter(0, a, (void *)to), at(1), a->sk_err = 110, changes(a, TCP_CLOSE);
  expect("one that timed out", "connect 0+1!timeout");

  a = new_sock(TCP_SYN_RECV, 47000, 50000), changes(a, TCP_ESTABLISHED), at(0), says(a, "hello"), at(1), reads(a, 5), closes(a);
  expect("a server whose listening port is not known", "");

  struct comm writer = {"DefaultSocketMa"};
  __u8 yes = 1;
  bpf_map_update_elem(&handoff, &writer, &yes, 0);
  struct task_struct *t = calloc(1, sizeof(*t));
  struct futex_q___task q = {t};
  memcpy(t->comm, "DefaultSocketMa", 16), t->tgid = 7, t->pid = 9;
  int w = walks;
  a = client(6379);
  at(0), wake_enter(0, 0, &q), at(0.5), thread = 7ULL << 32 | 9, memcpy(thread_name, "DefaultSocketMa", 16), says(a, "*1\r\n$4\r\nPING\r\n"), at(2), reads(a, 7), closes(a);
  expect("a library's writer thread: the thread that woke it is unwound too", "0.5+1.5 woken");
  if (walks != w + 2)
    printf("stacks unwound for it: %d\n", walks - w), failed = 1;
  thread = me;

  struct unix_address *addr = (void *)1;
  struct unix_sock___prioby *peer = calloc(1, 1 << 14), *u = calloc(1, 1 << 14);
  peer->addr = addr, u->peer = (void *)peer;
  struct socket so = {.sk = (void *)u};
  at(0), unix_send_enter(0, &so, msg_of("*1\r\n$4\r\nPING\r\n"), 14), at(1), unix_recv_enter(0, &so), at(4), unix_recv_exit(0, 7), unix_recv_enter(0, &so), unix_recv_exit(0, -11), at(9), unix_close_enter(0, &so);
  expect("a call on a Unix socket", "unix 0+4");
}

int main(void)
{
  MAP(cfg), MAP(lost), MAP(listeners), MAP(shapes), MAP(head), MAP(stmts), MAP(stmt_key), MAP(progs), MAP(ext_probe_value), MAP(rounds), MAP(next), MAP(counter), MAP(untimed), MAP(parca),
    MAP(handoff), MAP(wakes), MAP(conns), MAP(rsk);
  thread = 7ULL << 32 | 7;
  for (__u32 i = 0, v = 33; i < 3; i++) // as the collector sets it (sample.go newPeriod)
    bpf_map_update_elem(&cfg, &i, &v, 0);
  ends(), no_calls(), shapes_of(), walks_of(), others();
  return failed;
}
