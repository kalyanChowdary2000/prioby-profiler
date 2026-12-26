/* SPDX-License-Identifier: GPL-2.0 */
/* The JavaScript functions of Bun (bun.go). Include after vmlinux.h and the bpf headers. */

// Where Bun's JavaScript engine (JavaScriptCore) keeps what tells a function, as bun.go found it in the memory of the process. A
// frame, of the interpreter and of compiled code, has the caller's frame, the return address, its CodeBlock, the function object and
// the number of arguments with the call site; CodeBlock -> executable (owner) -> source: provider, start and end of the text.
struct bun {
  __u32 block; // the cell type of a CodeBlock; 0: not known yet, then the frames are sent without the function
  __u32 owner, jit, source; // offsets: in a CodeBlock its executable and compiled code, in an executable the source
  __u32 generator; // the cell type of what an async function that goes on gets as its first argument, the next one is an async generator's; 0: not known yet
  __u32 pad;
};
struct {
  __uint(type, BPF_MAP_TYPE_HASH);
  __uint(max_entries, 1024);
  __type(key, __u32); // pid
  __type(value, struct bun);
} buns SEC(".maps");
