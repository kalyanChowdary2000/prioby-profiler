// SPDX-License-Identifier: GPL-2.0
// Go client calls, one uprobe_multi link per executable, at the entry and at each RET instruction of:
//   kind 0: google.golang.org/grpc.(*ClientConn).Invoke (unary gRPC calls),
//   kind 1: google.golang.org/grpc.(*clientStream).RecvMsg (one wait for the next message of a stream),
//   kind 2: net/http.(*Transport).roundTrip (an HTTP request, until the response headers).
// The cookie is kind << 1 | (1 at a RET). A call is keyed by process and goroutine (the g register), so it
// is matched although the goroutine may wait and resume on another thread.
// The stack is taken at the RET, where the frame pointer and return address are the caller's again, as at
// the entry. It is the kernel's frame-pointer walk (Go keeps frame pointers): the profiler's unwinder cannot
// be tail-called from a uprobe_multi program (the kernel requires one attach type per program array).
#include "vmlinux.h"
#include <bpf/bpf_helpers.h>
#include <bpf/bpf_tracing.h>

char LICENSE[] SEC("license") = "GPL";

// ip[0] plus up to 127 from bpf_get_stack: 127 is the kernel's default perf_event_max_stack, which caps the walk.
#define MAX_FRAMES 128
#define KIND_INVOKE 0
#define KIND_RECV 1
#define KIND_HTTP 2

struct call_key {
  __u64 g;
  __u64 pid; // Go heaps start at the same address in every process: g alone collides
};

struct call_start {
  __u64 ns;
  __u64 arg; // KIND_HTTP: the *http.Request
  __u32 kind;
  __u32 pad;
};

struct call {
  __u64 dur;
  __u32 pid;
  __u32 n; // frames in ip
  __u32 kind;
  __u32 host_len; // KIND_HTTP: req.URL.Host, as much as fits
  __u8 host[64];
  __u8 scheme[8];
  __u64 ip[MAX_FRAMES]; // leaf first: the probed function, its caller, ...
};

struct {
  __uint(type, BPF_MAP_TYPE_LRU_HASH);
  __uint(max_entries, 16384);
  __type(key, struct call_key);
  __type(value, struct call_start);
} calls SEC(".maps");

struct {
  __uint(type, BPF_MAP_TYPE_PERCPU_ARRAY);
  __uint(max_entries, 1);
  __type(key, int);
  __type(value, struct call);
} scratch SEC(".maps");

struct {
  __uint(type, BPF_MAP_TYPE_RINGBUF);
  __uint(max_entries, 1 << 22);
} events SEC(".maps");

const volatile __u32 self_pid = 0;

struct gostring {
  __u64 ptr;
  __u64 len;
};

// readURL copies req.URL.Scheme and req.URL.Host (net/http.Request: URL at +16; net/url.URL: Scheme at +0,
// Host at +40; unchanged since Go 1.0). A failed read leaves host_len 0: the call is kept without a port.
static __always_inline void readURL(struct call *c, __u64 req)
{
  __u64 url;
  struct gostring s, h;
  if (!req || bpf_probe_read_user(&url, sizeof(url), (void *)(req + 16)) || !url)
    return;
  if (bpf_probe_read_user(&s, sizeof(s), (void *)url) || bpf_probe_read_user(&h, sizeof(h), (void *)(url + 40)))
    return;
  __u32 n = s.len < sizeof(c->scheme) ? s.len : sizeof(c->scheme);
  if (bpf_probe_read_user(c->scheme, n, (void *)s.ptr))
    return;
  n = h.len < sizeof(c->host) ? h.len : sizeof(c->host);
  if (!bpf_probe_read_user(c->host, n, (void *)h.ptr))
    c->host_len = n;
}

SEC("uprobe.multi/go_call")
int go_call(struct pt_regs *ctx)
{
  __u64 pid_tgid = bpf_get_current_pid_tgid();
  if ((__u32)(pid_tgid >> 32) == self_pid)
    return 0;
  struct call_key k = {.pid = pid_tgid >> 32};
#if defined(__TARGET_ARCH_arm64)
  k.g = ((const struct user_pt_regs *)ctx)->regs[28];
  __u64 arg1 = ((const struct user_pt_regs *)ctx)->regs[1]; // Go's register ABI: 2nd argument (R1)
#else
  k.g = ctx->r14;
  __u64 arg1 = ctx->bx; // Go's register ABI: 2nd argument (RBX)
#endif
  __u64 now    = bpf_ktime_get_ns();
  __u64 cookie = bpf_get_attach_cookie(ctx);
  __u32 kind   = cookie >> 1;
  struct call_start *s = bpf_map_lookup_elem(&calls, &k);

  if (!(cookie & 1)) { // entry
    if (s) {
      // Entered again within 1 ms on the same goroutine: the stack grew (morestack) and the function restarted,
      // same call. An older entry is a call that never returned (a panic): replaced.
      if (s->kind == kind && now - s->ns < 1000000)
        return 0;
      if (s->kind == KIND_INVOKE && kind == KIND_RECV) // the unary call's own RecvMsg: timed as the call
        return 0;
    }
    struct call_start v = {.ns = now, .arg = arg1, .kind = kind};
    bpf_map_update_elem(&calls, &k, &v, BPF_ANY);
    return 0;
  }

  if (!s || s->kind != kind) // a RET: the call is over
    return 0;
  __u64 began = s->ns, req = s->arg;
  bpf_map_delete_elem(&calls, &k);
  int zero      = 0;
  struct call *c = bpf_map_lookup_elem(&scratch, &zero);
  if (!c)
    return 0;
  c->dur      = now - began;
  c->pid      = k.pid;
  c->kind     = kind;
  c->host_len = 0;
  __builtin_memset(c->scheme, 0, sizeof(c->scheme)); // shorter schemes than the last call's
  // The frame-pointer walk gives the probed function and then the caller's caller: the caller is only in the
  // return address (LR on arm64, the top of the stack on amd64), so it is put in by hand.
  long b = bpf_get_stack(ctx, &c->ip[1], sizeof(c->ip) - sizeof(c->ip[0]), BPF_F_USER_STACK);
  if (b < (long)sizeof(__u64))
    return 0;
  c->ip[0] = c->ip[1];
#if defined(__TARGET_ARCH_arm64)
  c->ip[1] = PT_REGS_RET(ctx);
#else
  if (bpf_probe_read_user(&c->ip[1], sizeof(__u64), (void *)PT_REGS_SP(ctx)))
    return 0;
#endif
  c->n = b / sizeof(__u64) + 1;
  if (kind == KIND_HTTP)
    readURL(c, req);
  __u32 size = __builtin_offsetof(struct call, ip) + c->n * sizeof(c->ip[0]); // the frames in use only
  if (size > sizeof(*c))
    size = sizeof(*c);
  bpf_ringbuf_output(&events, c, size, 0);
  return 0;
}
