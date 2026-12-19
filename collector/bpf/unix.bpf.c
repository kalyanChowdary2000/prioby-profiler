// SPDX-License-Identifier: GPL-2.0
// Outgoing rounds on Unix stream sockets (-unix, with -net): a database or other server reached over a
// socket path (/var/run/postgresql/.s.PGSQL.5432, mysqld.sock, redis.sock) or an abstract name. The same
// round as TCP (net.bpf.c): the first send after a reply, up to the last reply bytes before the next send.
// This file includes net.bpf.c and the collector loads only the programs below, with net's maps
// (rounds, rsk, events, counter, wakes, cfg, progs), so ids, the ring buffer, the coin (stream 0, the
// TCP rounds') and the hand-off follow are shared; a kernel without these functions loses only -unix.
// Rounds are stored with kind 0 (the coin's stream); the event carries K_UNIX, added at emit.
// Client side only: a socket with no address of its own whose peer has one. The server's accepted
// socket carries its listener's address; both ends of a socketpair have none. A client that bound its
// own address (or was autobound by SO_PASSCRED) is not timed. HTTP/2 (gRPC over a socket: containerd,
// the CRI) is not timed, as on TCP. No dport: the event's dport is 0.
#include "net.bpf.c"

#define K_UNIX 0x40
#define RCV_SHUTDOWN 1 // include/net/sock.h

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
  __u32 pid = bpf_get_current_pid_tgid() >> 32;
  if (pid == self_pid)
    return 0;
  struct sock *sk = BPF_CORE_READ(sock, sk);
  if (!sk || !unix_client(sk))
    return 0;
  __u64 key         = (__u64)sk;
  struct round *cur = bpf_map_lookup_elem(&rounds, &key);
  struct round n    = {};
  if (cur && (cur->skip || !cur->last))
    return 0; // HTTP/2, or more sends inside the same round
  if (is_h2(msg, size)) {
    n.skip = 1;
    bpf_map_update_elem(&rounds, &key, &n, BPF_ANY);
    return 0;
  }
  if (cur)
    emit(cur, cur->last, K_UNIX);
  n.pid = pid;
  return start_round(ctx, key, &n);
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

// The socket is released (its last close): end its round. One with no reply: END_CLOSED if the peer
// had already closed (it shut this end down), else END_NONE.
SEC("kprobe/unix_release")
int BPF_KPROBE(unix_close_enter, struct socket *sock)
{
  struct sock *sk = BPF_CORE_READ(sock, sk);
  __u64 key       = (__u64)sk;
  struct round *r = sk ? bpf_map_lookup_elem(&rounds, &key) : 0;
  if (!r)
    return 0;
  if (r->skip) {
  } else if (r->last) {
    emit(r, r->last, K_UNIX);
  } else {
    __u8 shut = BPF_CORE_READ_BITFIELD_PROBED(sk, sk_shutdown);
    emit(r, bpf_ktime_get_ns(), K_UNIX | (shut & RCV_SHUTDOWN ? END_CLOSED : END_NONE));
  }
  bpf_map_delete_elem(&rounds, &key);
  return 0;
}
