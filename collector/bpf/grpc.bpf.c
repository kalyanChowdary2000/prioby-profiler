// SPDX-License-Identifier: GPL-2.0
// Go calls and waits timed per goroutine, one uprobe_multi link per executable. The kinds (grpc.go goFuncs):
//   0: google.golang.org/grpc.(*ClientConn).Invoke (unary gRPC calls),
//   1: google.golang.org/grpc.(*clientStream).RecvMsg (one wait for the next message of a stream),
//   2: net/http.(*Transport).roundTrip (an HTTP request, until the response headers),
//   3: sync.Mutex and RWMutex waits (the runtime_Semacquire*Mutex* functions the sync package calls to sleep),
//   4: channel waits: from a call to runtime.gopark inside chansend, chanrecv or selectgo to its return,
//   5: GC stop-the-world pauses: stopTheWorldWithSema (reason GC) to the return of startTheWorldWithSema.
// The cookie is kind << 2 | role: ROLE_ENTRY and ROLE_RET (a function's first instruction and each RET), or
// ROLE_PARK and ROLE_RESUME (a call to gopark and the instruction after it, where the goroutine resumes).
// A wait is keyed by process, goroutine (the g register) and kind, so it is matched although the goroutine
// may resume on another thread, and kinds may nest (a mutex wait inside an HTTP request).
// At a RET the stack is taken where the frame pointer and return address are the caller's again, as at the
// entry; at a resume, inside the function's own frame. It is the kernel's frame-pointer walk (Go keeps frame
// pointers): the profiler's unwinder cannot be tail-called from a uprobe_multi program (the kernel requires
// one attach type per program array).
#include "vmlinux.h"
#include <bpf/bpf_helpers.h>
#include <bpf/bpf_tracing.h>
#include "sample.h"

char LICENSE[] SEC("license") = "GPL";

// ip[0] plus up to 127 from bpf_get_stack: 127 is the kernel's default perf_event_max_stack, which caps the walk.
#define MAX_FRAMES 128
#define KIND_INVOKE 0
#define KIND_RECV 1
#define KIND_HTTP 2
#define KIND_GC 5
#define ROLE_ENTRY 0
#define ROLE_RET 1
#define ROLE_PARK 2
#define ROLE_RESUME 3
// runtime.stwReason (Go 1.21+): stwGCMarkTerm, stwGCSweepTerm
#define STW_GC_MARK_TERM 1
#define STW_GC_SWEEP_TERM 2

struct call_key {
  __u64 g; // 0 for KIND_GC: one pause at a time per process, begun and ended on system stacks
  __u32 pid; // Go heaps start at the same address in every process: g alone collides
  __u32 kind;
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
  __u32 n; // frames in ip; 0: not unwound (GC pauses never are)
  __u32 kind; // the kind, and at bits 8-15 the shift e it was drawn with (pps; 0 for GC)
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

// walk puts the goroutine's stack in c->ip and returns its frames; 0 if it failed (the call is then sent
// as not unwound, its time still counted).
static __always_inline __u32 walk(struct pt_regs *ctx, struct call *c, __u32 role)
{
  if (role == ROLE_RESUME) { // inside the function's frame: the walk has every frame
    long b = bpf_get_stack(ctx, c->ip, sizeof(c->ip) - sizeof(c->ip[0]), BPF_F_USER_STACK);
    return b < (long)sizeof(__u64) ? 0 : b / sizeof(__u64);
  }
  // At a RET the frame-pointer walk gives the probed function and then the caller's caller: the caller is only in the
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
  return b / sizeof(__u64) + 1;
}

SEC("uprobe.multi/go_call")
int go_call(struct pt_regs *ctx)
{
  __u64 pid_tgid = bpf_get_current_pid_tgid();
  if ((__u32)(pid_tgid >> 32) == self_pid)
    return 0;
  __u64 cookie = bpf_get_attach_cookie(ctx);
  __u32 kind = cookie >> 2, role = cookie & 3;
  struct call_key k = {.pid = pid_tgid >> 32, .kind = kind};
#if defined(__TARGET_ARCH_arm64)
  k.g = ((const struct user_pt_regs *)ctx)->regs[28];
  __u64 arg0 = ((const struct user_pt_regs *)ctx)->regs[0]; // Go's register ABI: 1st argument (R0)
  __u64 arg1 = ((const struct user_pt_regs *)ctx)->regs[1]; // 2nd argument (R1)
#else
  k.g = ctx->r14;
  __u64 arg0 = ctx->ax; // Go's register ABI: 1st argument (RAX)
  __u64 arg1 = ctx->bx; // 2nd argument (RBX)
#endif
  if (kind == KIND_GC) {
    k.g = 0;
    // stopTheWorldWithSema(reason stwReason): other reasons (ReadMemStats, goroutine profiles) are not GC
    if (role == ROLE_ENTRY && (__u8)arg0 != STW_GC_MARK_TERM && (__u8)arg0 != STW_GC_SWEEP_TERM)
      return 0;
  }
  __u64 now = bpf_ktime_get_ns();
  struct call_start *s = bpf_map_lookup_elem(&calls, &k);

  if (role == ROLE_ENTRY || role == ROLE_PARK) {
    // Entered again within 1 ms on the same goroutine: the stack grew (morestack) and the function restarted,
    // same call. An older entry is a call that never returned (a panic): replaced.
    if (s && now - s->ns < 1000000)
      return 0;
    if (kind == KIND_RECV) { // the unary call's own RecvMsg: timed as the call
      struct call_key ik = k;
      ik.kind = KIND_INVOKE;
      if (bpf_map_lookup_elem(&calls, &ik))
        return 0;
    }
    struct call_start v = {.ns = now, .arg = arg1, .kind = kind};
    bpf_map_update_elem(&calls, &k, &v, BPF_ANY);
    return 0;
  }

  if (!s) // a RET or a resume: the call or wait is over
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
  if (kind == KIND_GC) { // no stack: a pause stops every goroutine
    c->n = 0;
    if (bpf_ringbuf_output(&events, c, __builtin_offsetof(struct call, ip), 0))
      count_lost();
    return 0;
  }
  __u32 e = cfg_get(kind & 7, 10, 40, 24); // a stream per kind (grpc.go goStreams)
  c->kind |= e << 8;
  if (kind == KIND_HTTP)
    readURL(c, req); // also when not unwound: the port labels the call
  c->n = pps(c->dur, e) ? walk(ctx, c, role) : 0;
  __u32 size = __builtin_offsetof(struct call, ip) + c->n * sizeof(c->ip[0]); // the frames in use only
  if (size > sizeof(*c))
    size = sizeof(*c);
  if (bpf_ringbuf_output(&events, c, size, 0))
    count_lost();
  return 0;
}
