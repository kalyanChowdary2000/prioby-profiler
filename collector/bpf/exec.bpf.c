// SPDX-License-Identifier: GPL-2.0
// The programs that start, so that the profiler can read each one before its first stack (exec.go).
#include "vmlinux.h"
#include <bpf/bpf_helpers.h>
#include <bpf/bpf_core_read.h>
#include "pid.h"

char LICENSE[] SEC("license") = "GPL";

struct {
  __uint(type, BPF_MAP_TYPE_RINGBUF);
  __uint(max_entries, 1 << 16);
} started SEC(".maps");

SEC("raw_tp/sched_process_exec") // runs as the program that starts
int exec(void *ctx)
{
  __u32 pid = cur_pid();
  if (pid)
    bpf_ringbuf_output(&started, &pid, sizeof(pid), 0); // full: it is read at its first stack
  return 0;
}
