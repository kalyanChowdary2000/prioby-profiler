// Stand-ins for libbpf's headers and the kernel's helpers, so that net.c, in.c and waits.c can run the probes' own code as a normal program:
// a clock the test sets, one CPU, maps without a limit.
#pragma once
#define SEC(x)
#define __always_inline inline __attribute__((always_inline))
#define __uint(name, val) int(*name)[val]
#define __type(name, val) typeof(val) *name
#define __builtin_preserve_access_index(x) (x)
#define barrier() asm volatile("" ::: "memory")
#define barrier_var(v) asm volatile("" : "+r"(v))
#define BPF_KPROBE(name, args...) name(struct pt_regs *ctx, ##args)
#define BPF_KRETPROBE BPF_KPROBE
#define BPF_PROG(name, args...) name(args)
#define PT_REGS_SP_CORE(x) stack_pointer
#define PT_REGS_SP(x) stack_pointer
#define bpf_ntohs __builtin_bswap16
#define bpf_htons __builtin_bswap16
#define READ1(s, a) ((s)->a)
#define READ2(s, a, b) ((s)->a->b)
#define READN(_1, _2, N, ...) N
#define BPF_CORE_READ(s, ...) READN(__VA_ARGS__, READ2, READ1)(s, __VA_ARGS__)
#define BPF_CORE_READ_STR_INTO(d, s, a) memcpy(d, (s)->a, sizeof(*(d)))
#define bpf_core_field_exists(x) 1
#define bpf_core_enum_value_exists(t, v) 1
#define bpf_core_enum_value(t, v) (v)

int printf(const char *, ...);
int snprintf(char *, unsigned long, const char *, ...);
void *calloc(unsigned long, unsigned long);
void *memcpy(void *, const void *, unsigned long);
int memcmp(const void *, const void *, unsigned long);
int strcmp(const char *, const char *);
unsigned long strlen(const char *);

struct entry {
  struct entry *next;
  char *k, *v;
};
static struct map {
  void *at;
  int array, key, value;
  struct entry *e;
} maps[32];
#define MAP(m) (maps[__COUNTER__] = (struct map){&m, sizeof(*(m).type) / sizeof(int) == BPF_MAP_TYPE_ARRAY || sizeof(*(m).type) / sizeof(int) == BPF_MAP_TYPE_PERCPU_ARRAY, sizeof(*(m).key), sizeof(*(m).value)})

static struct entry **find(void *at, const void *k, struct map **of)
{
  struct map *m = maps;
  while (m->at != at)
    if (++m == maps + 32) {
      printf("a map is not in the test's list\n");
      __builtin_trap();
    }
  struct entry **e = &m->e;
  while (*e && memcmp((*e)->k, k, m->key))
    e = &(*e)->next;
  *of = m;
  return e;
}
static long bpf_map_update_elem(void *at, const void *k, const void *v, __u64 flags)
{
  struct map *m;
  struct entry **e = find(at, k, &m);
  if (!*e) {
    *e      = calloc(1, sizeof(**e));
    (*e)->k = memcpy(calloc(1, m->key), k, m->key);
    (*e)->v = calloc(1, m->value);
  }
  if (v)
    memcpy((*e)->v, v, m->value);
  return 0;
}
static void *bpf_map_lookup_elem(void *at, const void *k)
{
  struct map *m;
  struct entry **e = find(at, k, &m);
  if (!*e && m->array)
    bpf_map_update_elem(at, k, 0, 0);
  return *e ? (*e)->v : 0;
}
static long bpf_map_delete_elem(void *at, const void *k)
{
  struct map *m;
  struct entry **e = find(at, k, &m);
  if (*e)
    *e = (*e)->next;
  return 0;
}

static __u64 clock_ns = 1000000000000, thread, stack_pointer, record[64];
static __u32 random_state = 1;
static char thread_name[16];
static int unwound; // stacks
static void on_event(void *);
static __u64 bpf_ktime_get_ns(void) { return clock_ns; }
static __u64 bpf_get_current_pid_tgid(void) { return thread; }
static struct task_struct self; // the thread that runs
static void *bpf_get_current_task(void) { return &self; }
static void *bpf_get_current_task_btf(void) { return 0; }
static long bpf_task_pt_regs(void *t) { return 0; }
static __u32 bpf_get_smp_processor_id(void) { return 0; }
static __u32 bpf_get_prandom_u32(void) // xorshift
{
  random_state ^= random_state << 13;
  random_state ^= random_state >> 17;
  return random_state ^= random_state << 5;
}
static long bpf_get_current_comm(void *b, __u32 n) { return memcpy(b, thread_name, n), 0; }
static long bpf_probe_read_kernel(void *d, __u32 n, const void *s) { return s ? memcpy(d, s, n), 0 : -14; }
static long bpf_probe_read_user(void *d, __u32 n, const void *s) { return s ? memcpy(d, s, n), 0 : -14; }
static long bpf_probe_read_kernel_str(void *d, __u32 n, const void *s) { return snprintf(d, n, "%s", (const char *)s), strlen(d) + 1; }
static void *bpf_ringbuf_reserve(void *m, __u64 n, __u64 f) { return record; }
static void bpf_ringbuf_submit(void *p, __u64 f) { on_event(p); }
static __u64 output[8 * 16]; // the last records that went straight to a ring
static int outputs;
static long bpf_ringbuf_output(void *m, const void *p, __u64 n, __u64 f) { return memcpy(output + 16 * (outputs++ & 7), p, n), 0; }
static __u64 bpf_get_attach_cookie(void *ctx) { return 0; }
#define bpf_tail_call(ctx, map, i) (unwound++)
