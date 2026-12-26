// Copyright The OpenTelemetry Authors
// SPDX-License-Identifier: Apache-2.0

package php // import "go.opentelemetry.io/ebpf-profiler/interpreter/php"

import (
	"errors"
	"fmt"
	"sync/atomic"
	"unsafe"

	"go.opentelemetry.io/ebpf-profiler/internal/log"

	"github.com/elastic/go-freelru"

	"go.opentelemetry.io/ebpf-profiler/interpreter"
	"go.opentelemetry.io/ebpf-profiler/libc"
	"go.opentelemetry.io/ebpf-profiler/libpf"
	"go.opentelemetry.io/ebpf-profiler/metrics"
	npsr "go.opentelemetry.io/ebpf-profiler/nopanicslicereader"
	"go.opentelemetry.io/ebpf-profiler/process"
	"go.opentelemetry.io/ebpf-profiler/remotememory"
	"go.opentelemetry.io/ebpf-profiler/reporter"
	"go.opentelemetry.io/ebpf-profiler/successfailurecounter"
	"go.opentelemetry.io/ebpf-profiler/support"
	"go.opentelemetry.io/ebpf-profiler/util"
)

const (
	// zend_function.type definitions from PHP sources
	ZEND_USER_FUNCTION = (1 << 1)
	ZEND_EVAL_CODE     = (1 << 2)

	// This is used to check if the symbolized frame belongs to
	// top-level code.
	// From https://github.com/php/php-src/blob/PHP-8.0/Zend/zend_compile.h#L542
	ZEND_CALL_TOP_CODE = (1<<17 | 1<<16)
)

// phpFunction contains the information we cache for a corresponding
// PHP interpreter's zend_function structure.
type phpFunction struct {
	// name is the extracted name
	name libpf.String

	// sourceFileName is the extracted filename field
	sourceFileName libpf.String

	// lineStart is the first source code line for this function
	lineStart uint32
}

type phpInstance struct {
	interpreter.InstanceStubs

	// PHP symbolization metrics
	successCount atomic.Uint64
	failCount    atomic.Uint64
	// Failure count for finding the return address in execute_ex
	vmRTCount atomic.Uint64

	d  *phpData
	rm remotememory.RemoteMemory

	// addrToFunction maps a PHP Function object to a phpFunction which caches
	// the needed data from it.
	addrToFunction *freelru.LRU[libpf.Address, *phpFunction]

	// ztsData is what the tracer has of a ZTS build once it is located, nil in other builds (locateGlobals).
	ztsData *support.PHPProcInfo
	located bool
	bias    libpf.Address
	dtv     libc.DTVInfo
}

// locateGlobals hands the data of a ZTS build to the tracer as soon as the thread's pointer to the globals can be
// found: the C library's part (dtv) may still be missing, or the dynamic loader may not have reached libphp.so yet. On
// arm64 that cannot be told from an answer, so the place is looked up again each time the process is read.
func (i *phpInstance) locateGlobals(ebpf interpreter.EbpfHandler, pid libpf.PID) error {
	if i.ztsData == nil {
		return nil
	}
	info, pending, err := i.d.tsrmCache.Locate(i.rm, i.bias)
	if pending != nil {
		info, err = pending.VarInfo(i.dtv)
	}
	if err != nil {
		log.Debugf("PHP PID %d: globals not located: %v", pid, err)
		return nil
	}
	offset := i.rm.Uint64(libpf.Address(i.ztsData.Current_execute_data))
	if i.located && info == i.ztsData.Tls && offset == i.ztsData.Zts_offset {
		return nil
	}
	i.ztsData.Tls, i.ztsData.Zts_offset = info, offset
	if err := ebpf.UpdateProcData(libpf.PHP, pid, unsafe.Pointer(i.ztsData)); err != nil {
		return err
	}
	i.located = true
	return nil
}

func (i *phpInstance) UpdateLibcInfo(ebpf interpreter.EbpfHandler, pid libpf.PID,
	info libc.LibcInfo) error {
	i.dtv = info.DTVInfo
	return i.locateGlobals(ebpf, pid)
}

func (i *phpInstance) SynchronizeMappings(ebpf interpreter.EbpfHandler,
	_ reporter.ExecutableReporter, pr process.Process, _ []process.RawMapping) error {
	return i.locateGlobals(ebpf, pr.PID())
}

func (i *phpInstance) Detach(ebpf interpreter.EbpfHandler, pid libpf.PID) error {
	if i.ztsData != nil && !i.located {
		return nil
	}
	return ebpf.DeleteProcData(libpf.PHP, pid)
}

func (i *phpInstance) GetAndResetMetrics() ([]metrics.Metric, error) {
	addrToFuncStats := i.addrToFunction.ResetMetrics()

	return []metrics.Metric{
		{
			ID:    metrics.IDPHPSymbolizationSuccess,
			Value: metrics.MetricValue(i.successCount.Swap(0)),
		},
		{
			ID:    metrics.IDPHPSymbolizationFailure,
			Value: metrics.MetricValue(i.failCount.Swap(0)),
		},
		{
			ID:    metrics.IDPHPAddrToFuncHit,
			Value: metrics.MetricValue(addrToFuncStats.Hits),
		},
		{
			ID:    metrics.IDPHPAddrToFuncMiss,
			Value: metrics.MetricValue(addrToFuncStats.Misses),
		},
		{
			ID:    metrics.IDPHPAddrToFuncAdd,
			Value: metrics.MetricValue(addrToFuncStats.Inserts),
		},
		{
			ID:    metrics.IDPHPAddrToFuncDel,
			Value: metrics.MetricValue(addrToFuncStats.Removals),
		},
		{
			ID:    metrics.IDPHPFailedToFindReturnAddress,
			Value: metrics.MetricValue(i.vmRTCount.Swap(0)),
		},
	}, nil
}

func (i *phpInstance) getFunction(addr libpf.Address, typeInfo uint32) (*phpFunction, error) {
	if addr == 0 {
		return nil, errors.New("failed to read code object: null pointer")
	}
	if value, ok := i.addrToFunction.Get(addr); ok {
		return value, nil
	}

	vms := &i.d.vmStructs
	fobj := make([]byte, vms.zend_function.Sizeof)
	if err := i.rm.Read(addr, fobj); err != nil {
		return nil, fmt.Errorf("failed to read function object: %v", err)
	}

	// Parse the zend_function structure
	ftype := npsr.Uint8(fobj, uint(vms.zend_function.common_type))
	fname := i.rm.String(npsr.Ptr(fobj, uint(vms.zend_function.common_funcname)) +
		vms.zend_string.val)

	if fname != "" && !util.IsValidString(fname) {
		log.Debugf("Extracted invalid PHP function name at 0x%x '%v'", addr, []byte(fname))
		fname = ""
	}

	// Read the class name from common.scope (zend_class_entry pointer).
	// If the function is a method, scope points to the declaring class.
	scopePtr := npsr.Ptr(fobj, vms.zend_function.common_scope)
	if scopePtr != 0 {
		classNameStrPtr := i.rm.Ptr(scopePtr + libpf.Address(vms.zend_class_entry.name))
		if classNameStrPtr != 0 {
			className := i.rm.String(classNameStrPtr + vms.zend_string.val)
			if className != "" && !util.IsValidString(className) {
				log.Debugf("Extracted invalid PHP class name at 0x%x", addr)
				className = ""
			}
			// Combine class name and function name using PHP's ClassName::methodName convention.
			if className != "" && fname != "" {
				fname = className + "::" + fname
			}
		}
	}

	functionName := libpf.Intern(fname)
	if functionName == libpf.NullString {
		// If we're at the top-most scope then we can display that information.
		if typeInfo&ZEND_CALL_TOP_CODE > 0 {
			functionName = interpreter.TopLevelFunctionName
		} else {
			functionName = interpreter.UnknownFunctionName
		}
	}

	sourceFileName := ""
	lineStart := uint32(0)
	switch ftype {
	case ZEND_USER_FUNCTION, ZEND_EVAL_CODE:
		sourceAddr := npsr.Ptr(fobj, vms.zend_function.op_array_filename)
		sourceFileName = i.rm.String(sourceAddr + vms.zend_string.val)
		if !util.IsValidString(sourceFileName) {
			log.Debugf("Extracted invalid PHP source file name at 0x%x '%v'",
				addr, []byte(sourceFileName))
			sourceFileName = ""
		}

		if ftype == ZEND_EVAL_CODE {
			functionName = evalCodeFunctionName
			// To avoid duplication we get rid of the filename
			// It'll look something like "eval'd code", so no
			// information is lost here.
			sourceFileName = ""
		}

		lineStart = npsr.Uint32(fobj, vms.zend_function.op_array_linestart)
	}

	pf := &phpFunction{
		name:           functionName,
		sourceFileName: libpf.Intern(sourceFileName),
		lineStart:      lineStart,
	}
	i.addrToFunction.Add(addr, pf)
	return pf, nil
}

func (i *phpInstance) Symbolize(ef libpf.EbpfFrame, frames *libpf.Frames, _ libpf.FrameMapping) error {
	// With Symbolize() in opcacheInstance there is a dedicated function to symbolize JITTed
	// PHP frames. But as we also attach phpInstance to PHP processes with JITTed frames, we
	// use this function to symbolize all PHP frames, as the process to do so is the same.
	if !ef.Type().IsInterpType(libpf.PHP) &&
		!ef.Type().IsInterpType(libpf.PHPJIT) {
		return interpreter.ErrMismatchInterpreterType
	}

	sfCounter := successfailurecounter.New(&i.successCount, &i.failCount)
	defer sfCounter.DefaultToFailure()

	funcPtr := libpf.Address(ef.Variable(0))
	// We pack type info and the line number into linenos
	typeInfo := uint32(ef.Variable(1) >> 32)
	line := uint32(ef.Variable(1))

	f, err := i.getFunction(funcPtr, typeInfo)
	if err != nil {
		return fmt.Errorf("failed to get php function %x: %v", funcPtr, err)
	}

	funcOff := uint32(0)
	if f.lineStart != 0 && f.lineStart <= line {
		funcOff = line - f.lineStart
	}

	frames.Append(&libpf.Frame{
		Type:           libpf.PHPFrame,
		FunctionName:   f.name,
		SourceFile:     f.sourceFileName,
		SourceLine:     libpf.SourceLineno(line),
		FunctionOffset: funcOff,
	})

	sfCounter.ReportSuccess()
	return nil
}
