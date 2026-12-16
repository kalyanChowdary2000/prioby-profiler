/* SPDX-License-Identifier: GPL-2.0 */
/* Kernel types per target arch; bpf2go defines __TARGET_ARCH_<arch> for each -target.
 * arm64/vmlinux.h: dumped from the lab kernel (7.0, Docker Desktop).
 * x86/vmlinux.h: libbpf/vmlinux.h include/x86_64/vmlinux_6.19.h at c32912840154 (generated from kernel BTF).
 * CO-RE relocates field offsets at load time, so the header's kernel version need not match the node's. */
#if defined(__TARGET_ARCH_x86)
#include "x86/vmlinux.h"
#elif defined(__TARGET_ARCH_arm64)
#include "arm64/vmlinux.h"
#else
#error "unsupported target arch: build with bpf2go -target amd64 or arm64"
#endif
