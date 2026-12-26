// Copyright The OpenTelemetry Authors
// SPDX-License-Identifier: Apache-2.0

package nodev8 // import "go.opentelemetry.io/ebpf-profiler/interpreter/nodev8"

import (
	"debug/elf"
	"errors"
	"fmt"

	"golang.org/x/arch/arm64/arm64asm"
	"golang.org/x/arch/x86/x86asm"

	"go.opentelemetry.io/ebpf-profiler/asm/amd"
	"go.opentelemetry.io/ebpf-profiler/asm/arm"
	"go.opentelemetry.io/ebpf-profiler/asm/expression"
	"go.opentelemetry.io/ebpf-profiler/libpf"
	"go.opentelemetry.io/ebpf-profiler/libpf/pfelf"
	"go.opentelemetry.io/ebpf-profiler/tls"
)

// findJsDispatchTable finds the way to V8's JSDispatchTable, through which a
// JSFunction refers to its code if V8 was built with V8_ENABLE_LEAPTIERING
// (Node.js 24 and later).
func (d *v8Data) findJsDispatchTable(ef *pfelf.File, syms relevantSymbols) error {
	sym := syms.JSDispatchTableAddress
	if sym == nil {
		if sym = syms.JSDispatchTableOfIsolate; sym == nil {
			return errors.New("js_dispatch_table_address not found")
		}
		isolate, err := tls.Resolve(ef, syms.CurrentIsolate)
		if err != nil {
			return fmt.Errorf("g_current_isolate_: %w", err)
		}
		d.currentIsolate = &isolate
	}
	offset, err := findJsDispatchTableOffset(ef, sym)
	if err != nil {
		return err
	}
	d.leaptiering, d.jsDispatchTableOffset = true, uint32(offset)
	return nil
}

func findJsDispatchTableOffset(ef *pfelf.File, sym *libpf.Symbol) (uint64, error) {
	// the most I've observed mattering is 80 bytes
	// and that was in debug mode; allow up to 256 just to be safe.
	sz := min(sym.Size, 256)
	code := make([]byte, sz)
	if _, err := ef.ReadAt(code, int64(sym.Address)); err != nil {
		return 0, fmt.Errorf("failed to read js_dispatch_table_address code: %w", err)
	}

	return decodeJsDispatchTableOffset(ef.Machine, code, uint64(sym.Address))
}

// decodeJsDispatchTableOffset runs js_dispatch_table_address(), whose code
// starts at addr, up to its first `ret`, and returns the offset in
// IsolateGroup that the return value was loaded from. Since V8 14.6 it is the
// offset in the Isolate that the function gets as its argument.
func decodeJsDispatchTableOffset(machine elf.Machine, code []byte, addr uint64) (uint64, error) {
	var retval, isolate expression.Expression
	switch machine {
	case elf.EM_AARCH64:
		it := arm.NewInterpreterWithCodeAt(code, expression.Imm(addr))
		isolate = it.Regs.Get(arm.X0)
		_, err := it.LoopWithBreak(func(i arm64asm.Inst) bool {
			return i.Op == arm64asm.RET
		})
		if err != nil {
			return 0, err
		}
		retval = it.Regs.Get(arm.X0)
	case elf.EM_X86_64:
		it := amd.NewInterpreterWithCodeAt(code, expression.Imm(addr))
		isolate = it.Regs.Get(amd.RDI)
		_, err := it.LoopWithBreak(func(i x86asm.Inst) bool {
			return i.Op == x86asm.RET
		})
		if err != nil {
			return 0, err
		}
		retval = it.Regs.Get(amd.RAX)
	default:
		return 0, fmt.Errorf("unsupported arch %s", machine.String())
	}
	// The IsolateGroup pointer is loaded either directly from
	// default_isolate_group_ or through its GOT entry.
	slot := expression.NewImmediateCapture("slot")
	offset := expression.NewImmediateCapture("offset")
	group := expression.Mem8(slot)
	if retval.Match(expression.Mem8(expression.Add(group, offset))) ||
		retval.Match(expression.Mem8(expression.Add(expression.Mem8(group), offset))) ||
		retval.Match(expression.Mem8(expression.Add(isolate, offset))) {
		return offset.CapturedValue(), nil
	}
	return 0, errors.New("failed to find js_dispatch_table_ field offset")
}
