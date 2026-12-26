/* SPDX-License-Identifier: GPL-2.0 */
/* Include after vmlinux.h and the bpf headers, in every file with a uprobe program (but touch.bpf.c, which says why). */

/* OWN_STACK: every uprobe program needs it. From Linux 6.13 (arm64: 6.17) on, a program that uses 64 bytes of stack or more gets
 * one stack per CPU. But a uprobe program can be interrupted, and the thread that runs next on the CPU may run it too: the two
 * then write to each other's variables (whose call, how long, the size of the record it reserved in the ring). A program with a
 * tail call keeps its thread's own stack. This one is never made: no cookie has more than 32 bits. */
struct {
  __uint(type, BPF_MAP_TYPE_PROG_ARRAY);
  __uint(max_entries, 1);
  __type(key, __u32);
  __type(value, __u32);
} no_program SEC(".maps");

#define OWN_STACK(ctx, cookie)              \
  do {                                      \
    if ((cookie) >> 32)                     \
      bpf_tail_call(ctx, &no_program, 0);   \
  } while (0)
