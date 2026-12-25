// What in.bpf.c makes of a server's reads and writes: run by TestProbesNative (native_test.go).
// A request is written "start+duration status" in ms.
#include "../in.bpf.c"
#include "fake.h"

static __u32 shape_seen;

static void on_event(void *p)
{
  struct http_req *e = p;
  unsigned l = strlen(seen);
  snprintf(seen + l, sizeof(seen) - l, " %g+%g:%d", ms_of(e->start), (e->last - e->start) / 1000 / 1000.0, e->status);
  shape_seen = e->fp;
}

static struct sock *accepts(void)
{
  struct sock *sk = new_sock(TCP_SYN_RECV, 8080, 50000);
  changes(sk, TCP_ESTABLISHED);
  return sk;
}

// reads: the app asks for up to size bytes and gets those of text, in one piece.
static void reads_up_to(struct sock *sk, const char *text, int size)
{
  int n = strlen(text);
  arrive(sk, n);
  recv_enter(0, sk, msg_of(memcpy(calloc(1, n + 256), text, n)), size);
  ((struct tcp_sock *)sk)->copied_seq += n;
  recv_piece(sk);
}
static void reads(struct sock *sk, const char *text) { reads_up_to(sk, text, 4096); }

#define OK "HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok"

static __u32 shape(const char *line, const char *response)
{
  struct sock *a = accepts();
  clock_ns += 10000000000;
  reads(a, line), says(a, response), closes(a);
  seen[0] = 0;
  return shape_seen;
}
static void same(const char *what, int want, __u32 a, __u32 b)
{
  if ((a == b) != want)
    printf("%s: shapes %#x and %#x\n", what, a, b), failed = 1;
}

int main(void)
{
  MAP(cfg), MAP(lost), MAP(listeners), MAP(shapes), MAP(head), MAP(progs), MAP(ext_probe_value), MAP(counter), MAP(reqs), MAP(rsk), MAP(firsts);
  thread = 7ULL << 32 | 7;
  __u32 k = 0, v = 33;
  bpf_map_update_elem(&cfg, &k, &v, 0);

  struct sock *a = accepts();
  at(0), reads(a, "GET /a HTTP/1.1\r\n\r\n"), at(30), says(a, OK), at(100), reads(a, "GET /b HTTP/1.1\r\n\r\n"), at(105), says(a, "HTTP/1.1 404 Not Found\r\n\r\n"), at(60000), closes(a);
  expect("two requests on one connection, closed a minute later", "0+30:200 100+5:404");

  a = accepts();
  at(0), reads(a, "GET /big HTTP/1.1\r\n\r\n"), at(30), says(a, OK);
  for (int i = 1; i <= 50; i++)
    at(30 + i * 1000), says(a, "more of the body");
  at(60000), closes(a);
  expect("a long response", "0+50030:200");

  a = accepts();
  at(0), reads(a, "GET /events HTTP/1.1\r\n\r\n"), at(30), says(a, OK);
  for (int i = 1; i <= 20; i++)
    at(i * 5000), says(a, "data: x\n\n");
  closes(a);
  expect("a subscription: the request is its first answer", "0+30:200");

  a = accepts();
  at(0), reads_up_to(a, "G", 1), at(1), reads(a, "ET /a HTTP/1.1\r\n\r\n"), at(30), says(a, OK), closes(a);
  expect("Go's server takes the first letter alone", "0+30:200");

  a = accepts();
  at(0), arrive(a, 30), recv_enter(0, a, msg_of("GET /peek HTTP/1.1\r\n\r\n"), 4096), recv_piece(a), at(1), reads(a, "GET /peek HTTP/1.1\r\n\r\n"), at(9), says(a, OK), closes(a);
  expect("a peek at the request first", "1+8:200");

  a = accepts();
  at(0), reads(a, "POST /a HTTP/1.1\r\nExpect: 100-continue\r\n\r\n"), at(1), says(a, "HTTP/1.1 100 Continue\r\n\r\n"), at(5), reads(a, "the body, which is not a request"), at(20), says(a, OK), closes(a);
  expect("100 Continue is not the answer", "0+20:200");

  a = accepts();
  at(0), reads(a, "GET /ws HTTP/1.1\r\nUpgrade: websocket\r\n\r\n"), at(1), says(a, "HTTP/1.1 101 Switching Protocols\r\n\r\n"), at(9), says(a, "\x81\5hello"), closes(a);
  expect("a WebSocket is not counted", "");

  a = accepts();
  at(0), reads(a, "GET /1 HTTP/1.1\r\n\r\nGET /2 HTTP/1.1\r\n\r\n"), at(10), says(a, OK), at(20), says(a, OK), at(30), closes(a);
  expect("pipelined: only the first counts", "0+10:200");

  a = accepts();
  at(0), reads(a, "GET /1 HTTP/1.1\r\n\r\n"), at(5), reads(a, "GET /2 HTTP/1.1\r\n\r\n"), at(10), says(a, OK), at(20), says(a, OK), at(30), closes(a);
  expect("or read one by one before the first answer", "0+10:200");

  a = accepts();
  at(0), arrive(a, 40), recv_enter(0, a, msg_of("GET /a HTTP/1.1\r\n\r\n"), 4096), ((struct tcp_sock *)a)->copied_seq += 3, recv_piece(a), at(1), ((struct tcp_sock *)a)->copied_seq += 37, recv_piece(a), at(9),
    says(a, OK), closes(a);
  expect("a request that arrives in two pieces, the first too short to tell", "1+8:200");

  a = accepts();
  at(0), reads(a, "GET /a HTTP/1.1\r\n\r\n"), at(1), peer_closes(a), at(30), says(a, OK), at(31), closes(a);
  expect("the client shuts down its side after the request", "0+30:200");

  a = accepts();
  at(0), reads(a, "PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n"), at(10), sends(a, "\0\0\0\4\0\0\0\0\0", 9), closes(a);
  expect("HTTP/2 is not counted", "");

  a = accepts();
  at(0), reads(a, "GET /a HTTP/1.1\r\n\r\n"), at(30), says(a, OK), at(40), peer_closes(a), at(50), closes(a);
  expect("the client closes first", "0+30:200");

  a = new_sock(TCP_ESTABLISHED, 41000, 80);
  at(0), reads(a, "GET /a HTTP/1.1\r\n\r\n"), at(30), says(a, OK), closes(a);
  expect("a client's socket", "");

  same("a route's ids", 1, shape("GET /user/17?x=1 HTTP/1.1\r\n", OK), shape("GET /user/18?y=2 HTTP/1.1\r\n", OK));
  same("two routes", 0, shape("GET /user/17 HTTP/1.1\r\n", OK), shape("GET /cart/17 HTTP/1.1\r\n", OK));
  same("two outcomes", 0, shape("GET /user/17 HTTP/1.1\r\n", OK), shape("GET /user/17 HTTP/1.1\r\n", "HTTP/1.1 500 Oops\r\n\r\n"));
  same("two statuses of one class", 1, shape("GET /user/17 HTTP/1.1\r\n", OK), shape("GET /user/17 HTTP/1.1\r\n", "HTTP/1.1 201 Created\r\n\r\n"));
  return failed;
}
