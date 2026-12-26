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

// crosses: the app reads n bytes that the peer sent when it had only what the app sent before position had.
static void crosses(struct sock *sk, int n, __u32 had)
{
  struct tcp_sock *t = (void *)sk;
  t->rcv_nxt += n, t->copied_seq += n, t->snd_una = had;
  recv_piece(sk);
}
// confirms: the peer confirms all that the app sent.
static void confirms(struct sock *sk) { ((struct tcp_sock *)sk)->snd_una = ((struct tcp_sock *)sk)->write_seq; }
static __u32 sent_to(struct sock *sk) { return ((struct tcp_sock *)sk)->write_seq; }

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

  a = client(5432);
  for (int i = 0; i < 4; i++)
    at(i * 100), sends_tls(a, 400), at(i * 100 + 50), reads(a, 900);
  at(65000), reads(a, 24), sends(a, tls_record(21, 19, 0), 24), closes(a);
  expect("kept alive; the server's close_notify is read 65 s after the last call", "0+50 100+50 200+50 300+50");

  int alerts[] = {24, 31, 23};
  for (int i = 0; i < 3; i++) {
    a = client(5432);
    at(0), sends_tls(a, 400), at(50), reads(a, 900), at(100), sends_tls(a, 400), at(150), reads(a, 900);
    at(2150), reads(a, 5), reads(a, alerts[i] - 5), at(2150.1), peer_closes(a), at(2151), sends(a, tls_record(21, 19, 0), 24), closes(a);
    expect("a TLS server that ends an idle connection after 2 s", "0+50 100+50");
    a = client(5432);
    at(0), sends_tls(a, 400), at(50), reads(a, 900), at(2050), arrive(a, alerts[i]), peer_closes(a);
    ((struct tcp_sock *)a)->copied_seq += 5, recv_piece(a), ((struct tcp_sock *)a)->copied_seq += alerts[i] - 5, recv_piece(a), closes(a);
    expect("and the app looks when it has ended", "0+50");
  }
  a = client(5432);
  at(0), sends_tls(a, 400), at(50), reads(a, 900), at(2050), reads(a, 24), at(3000), sends_tls(a, 400), at(3050), reads(a, 24), at(3051), peer_closes(a), closes(a);
  expect("a small last piece of a reply is no farewell, nor is a small reply", "0+2050 3000+50");
  a = client(5432);
  at(0), sends_tls(a, 400), at(50), reads(a, 900), at(2050), reads(a, 24), reads(a, 24), peer_closes(a), closes(a);
  expect("nor is that last piece with the farewell behind it", "0+2050");

  a = client(5432);
  at(0), sends_tls(a, 400), at(50), reads(a, 900), at(70000), closes(a);
  expect("closed after 70 s without a read", "0+50");

  a = client(5432);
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
  at(0), says(a, "PUT /backup HTTP/1.1\r\n");
  for (int i = 1; i <= 10; i++)
    at(i * 1300), sends(a, "body", 100);
  at(13100), reads(a, 200), at(14000), says(a, "GET /x HTTP/1.1\r\n"), at(14020), reads(a, 200), closes(a);
  expect("a body made as it goes, a piece each 1.3 s, and the next request", "0+13100 14000+20");

  a = client(5432);
  at(0), sends_tls(a, 200);
  for (int i = 1; i <= 10; i++)
    at(i * 3000), sends_tls(a, i < 10 ? 16384 : 700);
  at(30100), reads(a, 200), at(31000), sends_tls(a, 200), at(31020), reads(a, 200), closes(a);
  expect("an upload over a slow link, inside TLS", "0+30100 31000+20");

  a = client(80);
  for (int i = 0; i < 2; i++) {
    at(i * 9000), sends(a, "POST /up HTTP/1.1\r\n", 60000), at(i * 9000 + 4), reads(a, 100), at(i * 9000 + 5), sends(a, "body", 60000), at(i * 9000 + 6), sends(a, "body", 60000);
    at(i * 9000 + 500), says(a, i ? "GET /x HTTP/1.1\r\n" : "MOVE /x HTTP/1.1\r\n"), at(i * 9000 + 510), reads(a, 200);
  }
  closes(a);
  expect("the server refuses an upload early; the rest of it is no call, nor a part of the next", "0+4 500+10 9000+4 9500+10");

  a = client(80);
  at(0), says(a, "PUT /up HTTP/1.1\r\nExpect: 100-continue\r\n"), at(4), reads(a, 25), at(5), sends(a, "body", 60000), at(6), sends(a, "body", 60000), at(20), reads(a, 200), closes(a);
  expect("Expect: 100-continue: the headers are one call, the body another", "0+4 5+15");

  a = client(5432);
  at(0), sends_tls(a, 16000), at(4), reads(a, 100), at(5), sends_tls(a, 16000), at(6), sends_tls(a, 16000);
  confirms(a), at(9000), sends_tls(a, 200), at(9010), reads(a, 200), closes(a);
  expect("the same inside TLS: the next call has nothing of the idle time", "0+4 9000+10");

  a = client(5432);
  at(0), sends_tls(a, 16000), at(4), reads(a, 100), at(5), sends_tls(a, 16000);
  at(3000), sends_tls(a, 16000), at(6000), sends_tls(a, 300), at(6010), reads(a, 200), closes(a);
  expect("a second upload, over a slow link, is one call", "0+4 5+6005");

  a = client(80);
  at(0), says(a, "PUT /backup HTTP/1.1\r\n");
  for (int i = 1; i <= 100; i++)
    at(i * 1300), sends(a, "body", 16384);
  changes(a, TCP_CLOSE);
  expect("one that the server resets after 130 s", "0+130000!reset");

  a = client(80);
  at(0), says(a, "GET /wait HTTP/1.1\r\n"), at(500), closes(a);
  expect("the app gives up after 500 ms", "0+500!none");

  a = client(80);
  at(0), says(a, "GET /last HTTP/1.1\r\n"), at(20), reads(a, 200), at(30), says(a, "bye"), at(30.5), closes(a);
  expect("a farewell just before the close is no call", "0+20");

  a = client(80);
  at(0), says(a, "GET / HTTP/1.1\r\n"), at(300), peer_closes(a), at(310), closes(a);
  expect("the peer closes without a reply", "0+310!closed");

  a = client(3306);
  at(0), sends_tls(a, 40), at(5), reads(a, 60), at(6), sends_tls(a, 27), at(6.1), peer_closes(a), at(6.2), closes(a);
  expect("a farewell inside TLS, which the peer answers with its own", "0+5");

  a = client(80);
  at(0), says(a, "GET / HTTP/1.1\r\n"), at(0.1), peer_closes(a), ((struct tcp_sock *)a)->copied_seq++, at(0.2), closes(a);
  expect("the peer closes at once and the app, waiting for a reply, sees it", "0+0.2!closed");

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

  a = client(6001);
  for (int i = 0; i < 20; i++)
    at(i * 5000), sends(a, "\1a batch of log lines", 8000);
  changes(a, TCP_CLOSE);
  expect_untimed("nor batches of them, though the peer ends the connection", 6001, UNTIMED_ONE_WAY);

  a = client(443);
  sends(a, b, hello(b, 1, "api.pay.example")), at(200000), reads(a, 100), sends_tls(a, 100), at(200010), reads(a, 100), closes(a);
  expect_untimed("HTTP/2 offered over TLS", 443, UNTIMED_H2);

  a = client(8443);
  sends_tls(a, 100), at(200020), reads(a, 100), closes(a);
  expect_untimed("TLS to an HTTPS port that was open before", 8443, UNTIMED_OLD);

  a = client(6443);
  for (int i = 0; i < 6; i++) // a call of 50 ms, then a WINDOW_UPDATE
    at(200100 + i * 500), sends_tls(a, 100), at(200150 + i * 500), reads(a, 8000), at(200151 + i * 500), sends_tls(a, 35);
  closes(a);
  expect_untimed("nor to another port: it may be HTTP/2 there too", 6443, UNTIMED_OLD);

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

  unsigned short brokers[] = {5671, 8883, 4222};
  for (int i = 0; i < 3; i++) {
    a = client(brokers[i]);
    int l = hello(b, 0, "mq.example"), was = not_timed(brokers[i], UNTIMED_MANY);
    at(0), sends(a, b, l), at(30), reads(a, 3000), at(1000), sends_tls(a, 100), at(6000), reads(a, 100), closes(a);
    if (not_timed(brokers[i], UNTIMED_MANY) != was + 1)
      printf("a message queue inside TLS, port %d: not listed\n", brokers[i]), failed = 1;
    expect("a message queue inside TLS", "");
  }

  a = client(443);
  at(0), sends(a, b, hello(b, 0, "api.pay.example")), at(30), reads(a, 3000), at(31), sends(a, tls_record(20, 1, 1), 64), at(32), sends_tls(a, 300), at(80), reads(a, 500), closes(a);
  expect("TLS: the handshake is a call, its last message is not", "0+30 32+48");
}

#define GET_USER "*2\r\n$3\r\nGET\r\n$7\r\nuser:17\r\n"

// a shared connection: calls of took ms, one sent each gap ms, over a network of rtt ms; b: how each begins.
static void share(struct sock *a, const void *b, int size, double gap, double took, double rtt)
{
  __u32 had[2000];
  int s = 0, r = 0;
  for (double t = 0; r < 1000; t += 0.05) {
    if (s < 1000 && t >= s * gap)
      self.nvcsw++, at(t), sends(a, b, size), had[s++] = sent_to(a);
    if (r < s && t >= r * gap + took) {
      int k = (t - rtt) / gap; // the last that the server had when it answered
      at(t + 0.01), crosses(a, 7, had[k < r ? r : k >= s ? s - 1 : k]), r++;
    }
  }
}

static void shared(void)
{
  struct sock *a = client(6379);
  share(a, GET_USER, 32, 4, 10.5, 0), closes(a);
  expect_untimed("Redis: commands that overlap on one connection", 6379, UNTIMED_OVERLAP);
  a = client(9042);
  share(a, "\4\0\0\1\x0a\0\0\0\x17", 32, 4, 10.5, 0), closes(a);
  expect_untimed("Cassandra", 9042, UNTIMED_OVERLAP);
  a = client(9092);
  share(a, "\0\0\0\x1c\0\0\0\x09", 32, 4, 10.5, 0), closes(a);
  expect_untimed("Kafka", 9092, UNTIMED_OVERLAP);

  a = client(6380);
  share(a, tls_record(23, 55, 0x5a), 60, 0.4, 1, 0.8), closes(a);
  if (not_timed(6380, UNTIMED_OVERLAP) != 1 || strlen(seen) > 100)
    printf("overlapping calls inside TLS: listed %d times; reported %.200s\n", (int)not_timed(6380, UNTIMED_OVERLAP), seen), failed = 1;
  seen[0] = 0;

  a = client(6379);
  for (int i = 0; i < 100; i++) {
    for (int k = 0; k < 5; k++)
      at(i * 10 + k * 0.05), says(a, GET_USER);
    at(i * 10 + 3), reads(a, 14), at(i * 10 + 4), reads(a, 21);
    if (i < 98)
      seen[0] = 0;
  }
  closes(a);
  expect("a pipeline in five sends, one wait", "970+4 980+4 990+4");

  a = client(6379);
  for (int i = 0; i < 100; i++) {
    at(i * 6), says(a, GET_USER), at(i * 6 + 3), says(a, GET_USER), at(i * 6 + 4), reads(a, 14);
    if (i < 98)
      seen[0] = 0;
  }
  closes(a);
  expect("one whose thread had to give up its CPU between two sends", "582+4 588+4 594+4");

  a = client(6379);
  for (int i = 0; i < 100; i++) {
    at(i * 10), says(a, "*3\r\n$3\r\nSET\r\n$1\r\na\r\n$5\r\n"), at(i * 10 + 2), says(a, "hello\r\n"), at(i * 10 + 5), reads(a, 5);
    if (i < 98)
      seen[0] = 0;
  }
  closes(a);
  expect("a command in two sends", "970+5 980+5 990+5");

  a = client(6379);
  for (int i = 0; i < 3; i++) {
    at(i * 1000), says(a, GET_USER), self.nvcsw++, at(i * 1000 + 2), says(a, GET_USER), at(i * 1000 + 5), reads(a, 7), at(i * 1000 + 6), says(a, GET_USER), at(i * 1000 + 7), reads(a, 7), at(i * 1000 + 11), reads(a, 7);
    at(i * 1000 + 30), says(a, GET_USER), at(i * 1000 + 35), reads(a, 7);
  }
  closes(a);
  expect("calls that overlap now and then are one wait, until the last reply", "0+11 30+5 1000+11 1030+5 2000+11 2030+5");

  a = client(8080);
  for (int i = 0; i < 100; i++) {
    at(i * 100), says(a, "GET /file HTTP/1.1\r\n"), ((struct tcp_sock *)a)->snd_una -= i ? 0 : 1, recv_piece(a), at(i * 100 + 20), reads(a, 500);
    if (i < 98)
      seen[0] = 0;
  }
  closes(a);
  expect("splice(2) looks for the reply before it is there", "9700+20 9800+20 9900+20");

  a = client(6379);
  for (int i = 0; i < 5; i++)
    self.nvcsw++, at(i * 1100), says(a, GET_USER);
  for (int i = 0; i < 5; i++)
    at(5000 + i), reads(a, 7);
  at(20000), says(a, GET_USER), at(20001), reads(a, 7), closes(a);
  expect("a server that hangs for 5 s while commands come", "0+5004 20000+1");

  a = client(5432);
  __u32 had = sent_to(a);
  at(0), sends_tls(a, 300);
  for (int i = 0; i < 4; i++)
    at(1 + i), crosses(a, 100, had);
  at(6000), reads(a, 300), at(6100), sends_tls(a, 300), at(6120), reads(a, 300), closes(a);
  expect("session tickets that crossed the request are not its reply", "0+6000 6100+20");

  a = client(5432);
  for (int i = 0; i < 100; i++) { // a client that looks at its connection only when it has something to ask
    at(i * 100), ((struct tcp_sock *)a)->rcv_nxt += 40;
    at(i * 100 + 30), sends(a, "Q\0\0\0\x0dselect 1", 14), ((struct tcp_sock *)a)->copied_seq += 40, recv_piece(a), at(i * 100 + 35), reads(a, 60);
    if (i < 98)
      seen[0] = 0;
  }
  closes(a);
  expect("a notification that came while the app was idle is no other call's reply", "9730+5 9830+5 9930+5");

  a = client(6379);
  for (int i = 0; i < 100; i++) // two commands in one send each time; the app sends the next two when it has read the first reply
    at(i * 10), says(a, GET_USER GET_USER), at(i * 10 + 3), reads(a, 7), arrive(a, 7), ((struct tcp_sock *)a)->copied_seq += i ? 7 : 0;
  closes(a);
  if (not_timed(6379, UNTIMED_OVERLAP) != 2 || strlen(seen) > 200)
    printf("replies to earlier Redis commands that are here when the next goes out: listed %d times; reported %.200s\n", (int)not_timed(6379, UNTIMED_OVERLAP), seen), failed = 1;
  seen[0] = 0;

  a = client(3306);
  at(0), says(a, "\x0b\0\0\0\3select 1"), at(5), reads(a, 60), had = sent_to(a);
  at(9000), says(a, "\x0b\0\0\0\3select 1"), at(9000.1), crosses(a, 80, had), peer_closes(a), at(9001), closes(a);
  expect("nor is a farewell to an idle connection", "0+5 9000+1!closed");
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

  a = client(5432);
  at(0), sends(a, "Q\0\0\0\27copy t from stdin", 24), at(3), reads(a, 10);
  at(4), sends(a, "d\0\0\0\x5sam", 9000), at(5), sends(a, "am\nd\0\0\0\x5", 9000), at(6), sends(a, "d\0\0\0\x5sam", 200), at(14), reads(a, 20), closes(a);
  expect("a COPY: the server's word that it may begin, then the data and the wait for the end", "0+3 4+10");
  a = client(5432);
  at(0), sends(a, "d\0\0\0\x5sam", 9000), at(5), reads(a, 20), at(6), sends(a, "Q\0\0\0\x0dselect 1", 14), at(8), reads(a, 60), closes(a);
  expect("and the query after it", "0+5 6+2");
  a = client(5432);
  at(0), sends(a, "Q\0\0\0\27copy t from stdin", 24), at(3), reads(a, 10);
  for (int i = 1; i < 9; i++)
    at(i * 1500), sends(a, "d\0\0\0\x5row", 9);
  at(13000), sends(a, "c\0\0\0\4", 5), at(13005), reads(a, 20), closes(a);
  expect("one with a small row now and then", "0+3 1500+11505");
  a = client(5432);
  at(0), sends(a, "Q\0\0\0\27START_REPLICATION", 24), at(3), reads(a, 10);
  for (int i = 1; i < 9; i++)
    at(i * 100), sends(a, "d\0\0\0\x26r", 39), at(i * 100 + 50), reads(a, 700);
  closes(a);
  expect("a replica's status updates are no calls", "0+3");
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

#define ASKS(id) udp_send_enter(0, a, msg_of(id "345678901a\4shop\3svc\0\0\1\0\1"), 28)
  a = new_sock(TCP_ESTABLISHED, 41000, 53);
  at(0), ASKS("Aa"), at(0.1), ASKS("Bb"), at(1), udp_recv(0, a), at(5001), ASKS("Aa"), at(5002), udp_recv(0, a), at(5002.1), ASKS("Bb"), at(5003), udp_recv(0, a);
  at(5004), ASKS("Cc"), at(5005), udp_recv(0, a), at(5006), udp_close(0, a);
  expect("DNS: one of the two replies is lost, glibc asks again after 5 s; then another lookup", "udp 0+5003 udp 5004+1");

  a = new_sock(TCP_ESTABLISHED, 41000, 53);
  at(0), ASKS("Aa"), ASKS("Aa"), at(1), udp_recv(0, a), at(100), ASKS("Aa"), ASKS("Aa"), at(101), udp_recv(0, a), at(200), ASKS("Aa"), at(5200), ASKS("Aa"), at(5201), udp_recv(0, a), udp_close(0, a);
  expect("DNS: lookups that all have one number, each send seen twice; the last is asked again", "udp 0+1 udp 100+1 udp 200+5001");

  a = new_sock(TCP_ESTABLISHED, 41000, 53);
  at(0), ASKS("Aa"), ASKS("Bb"), at(1), udp_recv(0, a), at(1000), ASKS("Cc"), ASKS("Dd"), at(1002), udp_recv(0, a), udp_recv(0, a), udp_close(0, a);
  expect("DNS: a lost reply does not join a resolver's next lookup to this one", "udp 0+1 udp 1000+2");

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
  int w = unwound;
  a = client(6379);
  at(0), wake_enter(0, 0, &q), at(0.5), thread = 7ULL << 32 | 9, memcpy(thread_name, "DefaultSocketMa", 16), says(a, "*1\r\n$4\r\nPING\r\n"), at(2), reads(a, 7), closes(a);
  expect("a library's writer thread: the thread that woke it is unwound too", "0.5+1.5 woken");
  if (unwound != w + 2)
    printf("stacks unwound for it: %d\n", unwound - w), failed = 1;
  thread = me;

  struct unix_address *addr = (void *)1;
  struct unix_sock___prioby *peer = calloc(1, 1 << 14), *u = calloc(1, 1 << 14);
  peer->addr = addr, u->peer = (void *)peer;
  struct socket so = {.sk = (void *)u};
  at(0), unix_send_enter(0, &so, msg_of("*1\r\n$4\r\nPING\r\n"), 14), at(1), unix_recv_enter(0, &so), at(4), unix_recv_exit(0, 7), unix_recv_enter(0, &so), unix_recv_exit(0, -11), at(9), unix_close_enter(0, &so);
  expect("a call on a Unix socket", "unix 0+4");
}

// goes_on: the entries of the Bun app's thread since the last time: whose reply (a, b, ...: in the order that they came up here; 0:
// another thread's), "?" when another reply was open too, "read" for a reply that waits for its function.
static void goes_on(const char *what, const char *want)
{
  static __u64 ids[8];
  char got[128] = "";
  for (int i = 0; i < outputs; i++) {
    struct bun_entry *e = (void *)(output + 16 * i);
    int n = 0;
    while (n < 7 && ids[n] && ids[n] != e->id)
      n++;
    if (e->id)
      ids[n] = e->id;
    int l = strlen(got);
    snprintf(got + l, sizeof(got) - l, " %s%c%s", e->kind & ENTRY_REPLY ? "read " : "", e->id ? 'a' + n : '0', e->kind & ENTRY_UNSURE ? "?" : "");
  }
  if (strcmp(outputs ? got + 1 : got, want))
    printf("%s\n   got: %s\n  want: %s\n", what, got + 1, want), failed = 1;
  outputs = 0, seen[0] = 0;
}

static void bun(void)
{
  __u64 generator[1] = {0x2bULL << 40 | 77}, object[1] = {0x11ULL << 40 | 78}, reader[1] = {0x2cULL << 40 | 79}, exec[4] = {0, 5, 6}, block[2] = {0, (__u64)exec};
  __u64 async[5] = {(__u64)block, 1, 5, 0, (__u64)generator}, other[5] = {(__u64)block, 1, 5, 0, (__u64)object}, gen[5] = {(__u64)block, 1, 5, 0, (__u64)reader};
  struct bun at7 = {.owner = 8, .source = 8, .generator = 0x2b};
  __u32 pid = 7;
#define ENTER(f) (stack_pointer = (__u64)f, bun_enter(0))
#define CALL(sk) (self.nvcsw++, says(sk, GET_USER))
  struct sock *a = client(5432), *b = client(5432), *c = client(5432);
  outputs = 0;
  at(0), CALL(a), at(1), reads(a, 7), ENTER(async);
  goes_on("not known as a Bun app", "");
  bpf_map_update_elem(&buns, &pid, &at7, 0);
  at(10), CALL(a), at(11), reads(a, 7), ENTER(other), ENTER(async);
  goes_on("a reply, then a function that is not async, then one that is", "a");
  at(15), CALL(a), at(16), reads(a, 7), ENTER(gen), ENTER(async);
  goes_on("a reply, then an async generator and the function that reads from it", "b b");
  at(20), CALL(a), at(21), reads(a, 7), self.nvcsw++, ENTER(async);
  goes_on("the thread has slept since the reply", "");
  at(30), CALL(a), CALL(b), at(31), reads(a, 7), reads(b, 7), ENTER(async), ENTER(async);
  goes_on("two replies read before it goes on", "read c d? d?");
  __u64 me = thread;
  at(40), CALL(c), at(41), thread = me + 1, reads(c, 7), thread = me, self.nvcsw++, ENTER(async);
  goes_on("a reply that another thread reads", "read e 0");
  struct round r = {.id = ID_NOSTACK | 1, .pid = 7};
  self.nvcsw++, bun_got(&r), ENTER(async), ENTER(async), self.nvcsw++, ENTER(async);
  goes_on("one of its own that is not followed: only what comes after a sleep can be another thread's", "0");
  at(50), self.nvcsw++, bun_got(&r), says(a, GET_USER), at(51), reads(a, 7), ENTER(async);
  goes_on("one that is not followed, then one that is", "f?");
}

int main(void)
{
  MAP(cfg), MAP(lost), MAP(listeners), MAP(shapes), MAP(head), MAP(stmts), MAP(stmt_key), MAP(progs), MAP(ext_probe_value), MAP(rounds), MAP(next), MAP(counter), MAP(untimed), MAP(parca),
    MAP(handoff), MAP(wakes), MAP(conns), MAP(rsk), MAP(buns), MAP(bun_threads), MAP(bun_posted), MAP(bun_hits), MAP(no_program);
  thread = 7ULL << 32 | 7;
  for (__u32 i = 0, v = 33; i < 3; i++) // as the collector sets it (sample.go newPeriod)
    bpf_map_update_elem(&cfg, &i, &v, 0);
  ends(), no_calls(), shared(), shapes_of(), walks_of(), others(), bun();
  return failed;
}
