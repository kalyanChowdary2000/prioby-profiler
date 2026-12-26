/* SPDX-License-Identifier: GPL-2.0 */
/* Whose event it is. Include after vmlinux.h and the bpf headers. */

const volatile __u32 self_pid = 0; // the collector's own process, which is not timed
const volatile __u32 pid_ns   = 0; // the collector's PID namespace (inode) if it is not the kernel's first one (kind, k3d, Docker in Docker)

// pid_of: the process of t as the collector's /proc numbers it; 0 for one it does not show there.
static __always_inline __u32 pid_of(struct task_struct *t)
{
  if (!pid_ns)
    return BPF_CORE_READ(t, tgid);
  struct pid *p = BPF_CORE_READ(t, group_leader, thread_pid);
  __u32 level   = BPF_CORE_READ(p, level);
  for (__u32 i = 1; i < 8 && i <= level; i++) { // its number in each namespace it is in, from the outside
    struct upid u;
    if (bpf_probe_read_kernel(&u, sizeof(u), (void *)&p->numbers + i * sizeof(u)))
      return 0;
    if (BPF_CORE_READ(u.ns, ns.inum) == pid_ns)
      return u.nr;
  }
  return 0;
}

static __always_inline __u32 cur_pid(void)
{
  return pid_ns ? pid_of((void *)bpf_get_current_task()) : bpf_get_current_pid_tgid() >> 32;
}
