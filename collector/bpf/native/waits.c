// Which waits get a stack (waits.h): run by TestProbesNative (native_test.go).
#include "vmlinux.h"
#include <bpf/bpf_helpers.h>
#include <bpf/bpf_tracing.h>
#include <bpf/bpf_core_read.h>
#include "../waits.h"

static void on_event(void *p) {}

int main(void)
{
  MAP(cfg), MAP(lost), MAP(fast), MAP(walked), MAP(walks), MAP(ext_probe_value), MAP(progs);
  // One wait of a second or more is always unwound. Two processes share the host: each waits for 0.5 s per window, one in 100
  // waits, one in two.
  const int windows = 1000;
  struct { __u32 pid; int n; __u64 dur; int without; double sum, stacks; } p[] = {{7, 100, 5000000}, {8, 2, 250000000}};
  __u32 k0 = 0, k1 = 1, e = 30;
  bpf_map_update_elem(&cfg, &k0, &e, 0);
  for (int w = 0; w < windows; w++) {
    __u32 win = w & 3;
    clock_ns += 10000000000; // a window later
    bpf_map_update_elem(&cfg, &k1, &win, 0);
    for (int i = 0; i < 2; i++) {
      struct fast_key fk = {p[i].pid, win << 1};
      bpf_map_delete_elem(&walked, &fk); // as the collector does once a window is settled
      int before = unwound;
      for (int j = 0; j < p[i].n; j++) {
        int had = unwound;
        wait_done(0, p[i].pid, p[i].dur, 0);
        __u64 v = *(__u64 *)bpf_map_lookup_elem(&ext_probe_value, &k0), t = 1ULL << (v >> E_SHIFT & 63);
        if (unwound > had) // the time that this stack stands for (sample.go ppsClaim)
          p[i].sum += t > p[i].dur ? t : p[i].dur;
      }
      p[i].without += unwound == before;
      p[i].stacks += unwound - before;
    }
  }
  int failed = 0;
  for (int i = 0; i < 2; i++) {
    double share = p[i].sum / ((double)windows * p[i].n * p[i].dur);
    printf("process %u: %.1f stacks a window, %d of %d windows without one, which stand for %.2f of its time\n", p[i].pid, p[i].stacks / windows, p[i].without, windows, share);
    if (p[i].without > windows / 100 || p[i].stacks / windows > 2 || share < 0.9 || share > 1.1)
      failed = 1;
  }
  return failed;
}
