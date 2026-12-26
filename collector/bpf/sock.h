/* SPDX-License-Identifier: GPL-2.0 */
/* Shared by net.bpf.c and in.bpf.c: listening ports (which side of a connection a socket is), and the
 * user buffer of a send or receive. Include after vmlinux.h and the bpf headers. */

struct lkey {
  __u32 netns; // network namespace inode
  __u16 port;
  __u16 pad;
};

// Listening ports: filled by the collector from /proc/<pid>/net/tcp{,6} (one process per
// namespace), by listen_enter for servers started later, and by accepted. The collector drops those that have closed.
struct {
  __uint(type, BPF_MAP_TYPE_LRU_HASH);
  __uint(max_entries, 8192); // more on large hosts: probes.go sizeMaps
  __type(key, struct lkey);
  __type(value, __u8);
} listeners SEC(".maps");

// The x86 header comes from a kernel built without network namespaces (possible_net_t empty);
// this local view is relocated against the running kernel like any other CO-RE access.
struct sock___net {
  struct {
    struct {
      struct net *net;
    } skc_net;
  } __sk_common;
} __attribute__((preserve_access_index));

static __always_inline struct lkey lkey_of(struct sock *sk)
{
  struct lkey k = {
    .netns = BPF_CORE_READ((struct sock___net *)sk, __sk_common.skc_net.net, ns.inum),
    .port  = BPF_CORE_READ(sk, __sk_common.skc_num),
  };
  return k;
}

// is_server: the socket's local port is one something listens on in its namespace, or one that clients are not given.
static __always_inline int is_server(struct sock *sk)
{
  struct lkey k = lkey_of(sk);
  return k.port < 1024 || bpf_map_lookup_elem(&listeners, &k);
}

// accepted: a connection becomes established (inet_sock_set_state); from SYN_RECV, only a server's does. Its port is so known also
// where /proc hides the server (AppArmor hides the host's processes from a container).
static __always_inline void accepted(struct sock *sk, int old)
{
  if (old != TCP_SYN_RECV)
    return;
  struct lkey k = lkey_of(sk);
  __u8 one      = 1;
  if (!bpf_map_lookup_elem(&listeners, &k))
    bpf_map_update_elem(&listeners, &k, &one, BPF_ANY);
}

SEC("kprobe/inet_csk_listen_start")
int BPF_KPROBE(listen_enter, struct sock *sk)
{
  struct lkey k = lkey_of(sk);
  __u8 one      = 1;
  if (k.port) // 0: bound inside listen(); the next /proc scan adds it
    bpf_map_update_elem(&listeners, &k, &one, BPF_ANY);
  return 0;
}

// Before 6.4 the iovec pointer was named iov.
struct iov_iter___old {
  const struct iovec *iov;
} __attribute__((preserve_access_index));

// msg_buf: the user buffer of a send (or, at entry, of a receive) and how many bytes of it are
// contiguous, at most size; 0 if unknown.
static __always_inline __u64 msg_buf(struct msghdr *msg, __u64 size, const __u8 **buf)
{
  struct iov_iter *it = &msg->msg_iter;
  const void *p;
  if (bpf_core_field_exists(it->__iov))
    p = BPF_CORE_READ(it, __iov);
  else
    p = BPF_CORE_READ((struct iov_iter___old *)it, iov);
  __u64 off = BPF_CORE_READ(it, iov_offset);
  if (bpf_core_enum_value_exists(enum iter_type, ITER_UBUF) &&
      BPF_CORE_READ(it, iter_type) == bpf_core_enum_value(enum iter_type, ITER_UBUF)) {
    *buf = (const __u8 *)p + off; // one user buffer (write, send, read, recv)
    return size;
  }
  // an iovec array (sendmsg, writev); a kernel vector fails the user read that follows
  struct iovec v;
  if (bpf_probe_read_kernel(&v, sizeof(v), p) || v.iov_len <= off)
    return 0;
  *buf    = (const __u8 *)v.iov_base + off;
  __u64 n = v.iov_len - off;
  return n < size ? n : size;
}

// unread: received bytes that the app has not read yet (the peer's end of stream counts as one).
static __always_inline __u32 unread(struct sock *sk)
{
  struct tcp_sock *t = (void *)sk;
  return BPF_CORE_READ(t, rcv_nxt) - BPF_CORE_READ(t, copied_seq);
}

// ended_by_app: a state change of a TCP socket (inet_sock_set_state) by which its connection is over for the app: 1 when
// the app closed it (both directions; shutdown(SHUT_WR) alone is one), 0 when it did not, -1 when it goes on.
// It may run in another process's context (loopback): the current PID means nothing here.
static __always_inline int ended_by_app(struct sock *sk, int state)
{
  if (BPF_CORE_READ(sk, sk_shutdown) == 3)
    return 1;
  return state == TCP_CLOSE ? 0 : -1;
}
