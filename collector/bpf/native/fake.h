// Fake sockets, and what an app and its peer do with them. Include after the probe. Times are in ms.
static char seen[1 << 16]; // what the probe reported since the last expect
static int failed;

static void at(double ms) { clock_ns = 1000000000000 + (__u64)(ms * 1000) * 1000; }
static double ms_of(__u64 ns) { return (long long)(ns - 1000000000000) / 1000 / 1000.0; }

static void expect(const char *what, const char *want)
{
  const char *got = seen[0] ? seen + 1 : seen;
  if (strcmp(got, want)) {
    printf("%s\n   got: %s\n  want: %s\n", what, got, want);
    failed = 1;
  }
  seen[0] = 0;
}

static struct sock *new_sock(int state, unsigned short local, unsigned short remote)
{
  struct sock *sk = calloc(1, 1 << 14);
  *(void **)sk    = calloc(1, 1 << 16); // its network namespace: sock___net has it first, and is not relocated here
  sk->__sk_common.skc_num    = local;
  sk->__sk_common.skc_dport  = bpf_htons(remote);
  sk->__sk_common.skc_state  = state;
  sk->__sk_common.skc_family = 10;
  ((struct tcp_sock *)sk)->write_seq = ((struct tcp_sock *)sk)->snd_una = 1000;
  return sk;
}

static struct msghdr *msg_of(const void *b)
{
  struct msghdr *m      = calloc(1, sizeof(*m));
  m->msg_iter.iter_type = ITER_UBUF;
  m->msg_iter.ubuf      = (void *)b;
  return m;
}

// sends: size bytes that start with b.
static void sends(struct sock *sk, const void *b, int size)
{
  send_enter(0, sk, msg_of(memcpy(calloc(1, size + 256), b, size < 256 ? size : 256)), size);
  ((struct tcp_sock *)sk)->write_seq += size;
}
static void says(struct sock *sk, const char *text) { sends(sk, text, strlen(text)); }

static void changes(struct sock *sk, int state)
{
  int old = sk->__sk_common.skc_state;
  state_change(sk, old, state);
  sk->__sk_common.skc_state = state;
}

// closes: the app does, everything read.
static void closes(struct sock *sk)
{
  sk->sk_shutdown = 3;
  changes(sk, sk->__sk_common.skc_state == TCP_CLOSE_WAIT ? TCP_LAST_ACK : TCP_FIN_WAIT1);
}

// arrive: n bytes of the peer, which had all that the app sent before it sent them (its ACK says so).
static void arrive(struct sock *sk, int n)
{
  ((struct tcp_sock *)sk)->rcv_nxt += n;
  ((struct tcp_sock *)sk)->snd_una = ((struct tcp_sock *)sk)->write_seq;
}

static void peer_closes(struct sock *sk)
{
  arrive(sk, 1);
  sk->sk_shutdown |= 1;
  changes(sk, TCP_CLOSE_WAIT);
}
