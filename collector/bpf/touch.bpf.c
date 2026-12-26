// SPDX-License-Identifier: GPL-2.0
// Reads pages of a process from inside it. The unwinder in the kernel can read a page only if the processor can at that moment. A
// page that Linux has marked as old (on ARM processors that do not set the mark themselves, such as Apple's: Docker Desktop on a
// Mac), is about to move to another NUMA node, or has dropped is out of its reach until the process reads it again. This program may
// wait for a page, so for a moment it sits at the start of C library functions that the process calls all the time. touch.go says
// which pages.
#include "vmlinux.h"
#include <bpf/bpf_core_read.h>
#include <bpf/bpf_helpers.h>

char LICENSE[] SEC("license") = "GPL";

#define PAGES 32768 // a power of two; a JVM's records of 128 MB of compiled code, or more
#define EACH  512   // per call, so that no thread is held up for long

struct pages {
  __u32 n;
  __u32 next;
  __s32 slots; // from a thread's own pointer to where the address of its pthread_getspecific slots is; 0: not asked for
  __u32 key;   // the slot
  __u32 main;  // the process's first thread has read its own
  __u64 at[PAGES];
};
struct {
  __uint(type, BPF_MAP_TYPE_ARRAY);
  __uint(max_entries, 1);
  __type(key, __u32);
  __type(value, struct pages);
} pages SEC(".maps");

// No OWN_STACK (ownstack.h): it needs less than 64 bytes of stack, and older kernels refuse a program that may wait a tail call.
SEC("uprobe.multi.s") // not a single one, which newer kernels give only to CAP_SYS_ADMIN
int touch(void *ctx)
{
  __u32 zero      = 0;
  struct pages *p = bpf_map_lookup_elem(&pages, &zero);
  if (!p)
    return 0;
  char c;
  if (p->slots) {
    struct task_struct *t = (void *)bpf_get_current_task();
#if defined(__TARGET_ARCH_arm64)
    __u64 at = BPF_CORE_READ(t, thread.uw.tp_value) + p->slots;
#else
    __u64 at = BPF_CORE_READ(t, thread.fsbase) + p->slots;
#endif
    if (!bpf_copy_from_user(&at, sizeof(at), (void *)at))
      bpf_copy_from_user(&c, 1, (void *)(at + 8ULL * p->key));
    __u64 id = bpf_get_current_pid_tgid();
    if (id >> 32 == (__u32)id)
      p->main = 1;
  }
  if (p->next >= p->n)
    return 0;
  __u32 from = p->next; // two threads at once may read the same pages
  p->next    = from + EACH;
  for (__u32 i = 0; i < EACH; i++) {
    __u32 at = from + i;
    if (at >= p->n)
      break;
    bpf_copy_from_user(&c, 1, (void *)p->at[at & (PAGES - 1)]);
  }
  return 0;
}
