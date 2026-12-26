// Copyright The OpenTelemetry Authors
// SPDX-License-Identifier: Apache-2.0

package tracer

import (
	"testing"

	"github.com/stretchr/testify/assert"
)

func TestHostMapSize(t *testing.T) {
	for cpus, want := range map[int]int{1: 13, 2: 13, 8: 13, 9: 14, 16: 14, 17: 15, 33: 16, 64: 16, 512: 16} {
		assert.Equal(t, want, hostMapSize(cpus), "%d CPUs", cpus)
	}
}

func TestTraceRingSize(t *testing.T) {
	for _, c := range []struct{ rate, cpus, mib int }{{19, 2, 1}, {0, 15, 8}, {19, 64, 32}, {19, 128, 64}, {19, 512, 64}, {1000, 16, 64}, {1000, 512, 64}} {
		assert.EqualValues(t, c.mib<<20, traceRingSize(c.rate, c.cpus), "%d a second on %d CPUs", c.rate, c.cpus)
	}
}
