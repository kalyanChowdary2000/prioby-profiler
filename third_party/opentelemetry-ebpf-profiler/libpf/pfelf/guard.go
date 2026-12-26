// Copyright The OpenTelemetry Authors
// SPDX-License-Identifier: Apache-2.0

package pfelf // import "go.opentelemetry.io/ebpf-profiler/libpf/pfelf"

import (
	"fmt"
	"runtime/debug"
)

// Guard calls read, which reads files or memory that belong to a container (prioby). What they hold can be anything, and a
// mapped file can be cut short while it is read, which is a fault: both are an error then, and do not end the profiler.
func Guard(read func() error) (err error) {
	defer debug.SetPanicOnFault(debug.SetPanicOnFault(true))
	defer func() {
		if e := recover(); e != nil {
			err = fmt.Errorf("unreadable: %v", e)
		}
	}()
	return read()
}
