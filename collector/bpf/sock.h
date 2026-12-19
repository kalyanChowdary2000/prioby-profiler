/* SPDX-License-Identifier: GPL-2.0 */
/* Shared by net.bpf.c and in.bpf.c: listening ports (which side of a connection a socket is), the
 * user buffer of a send or receive, and walk_bits. Include after vmlinux.h, the bpf headers and sample.h. */

struct lkey {
  __u32 netns; // network namespace inode
  __u16 port;
  __u16 pad;
};

// Listening ports: filled by the collector from /proc/<pid>/net/tcp{,6} (one process per
// namespace) and by listen_enter for servers started later.
// shortcut: a closed listener stays until evicted; a client later given that port in that
// namespace is skipped. Upgrade: drop entries the /proc scan no longer sees.
struct {
  __uint(type, BPF_MAP_TYPE_LRU_HASH);
  __uint(max_entries, 16384);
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

// is_server: the socket's local port is one something listens on in its namespace.
static __always_inline int is_server(struct sock *sk)
{
  struct lkey k = lkey_of(sk);
  return bpf_map_lookup_elem(&listeners, &k) != 0;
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

// Own walks: before the host-wide coin (sample.h coin_bits), each process gets one stack walk per
// stream and OWN_NS, so a quiet app's calls are named however busy its neighbours are. Host-wide, a
// stream's own walks are at most one per own_gap ns (the collector sets it to half the stream's
// budget; 0: none). An own walk stands for itself only: its id carries s = 0, so it claims none of
// the calls not unwound, which the coin's walks alone share (agg.addRest).
#define OWN_NS 1000000000ULL

const volatile __u64 own_gap = 0;

struct own_key {
  __u32 pid;
  __u32 stream;
};

struct {
  __uint(type, BPF_MAP_TYPE_LRU_HASH);
  __uint(max_entries, 16384);
  __type(key, struct own_key);
  __type(value, __u64); // the process's last own walk
} own SEC(".maps");

struct {
  __uint(type, BPF_MAP_TYPE_ARRAY);
  __uint(max_entries, 8);
  __type(key, __u32);
  __type(value, __u64); // the stream's last own walk, host-wide
} own_any SEC(".maps");

// walk_bits: stream i's id bits for an event of the current process (as coin_bits).
static __always_inline __u64 walk_bits(__u32 i)
{
  __u64 now        = bpf_ktime_get_ns();
  struct own_key k = {.pid = bpf_get_current_pid_tgid() >> 32, .stream = i};
  __u64 *p         = bpf_map_lookup_elem(&own, &k);
  __u64 *any       = bpf_map_lookup_elem(&own_any, &i);
  if (own_gap && any && (!p || now - *p >= OWN_NS) && now - *any >= own_gap) {
    *any = now;
    bpf_map_update_elem(&own, &k, &now, BPF_ANY);
    return 0; // s = 0: unwound
  }
  return coin_bits(i);
}
