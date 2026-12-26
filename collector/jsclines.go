package main

import (
	"regexp"
	"slices"
	"strings"
	"unicode/utf8"
)

// Bun runs a .ts file as a text of its own, without types and comments. The line of a function in the file is found by comparing both
// texts word by word: that needs nothing from Bun.

// jsFile: the lines of the file for places in the text that runs; both counted in characters from its start.
type jsFile struct {
	at []int32 // places, rising
	n  []int32 // their lines
}

func (f *jsFile) line(off int) int {
	i, ok := slices.BinarySearch(f.at, int32(off))
	if !ok {
		i--
	}
	if i < 0 {
		return 0
	}
	return int(f.n[i])
}

// linesOf: the text is the file.
func linesOf(s string) *jsFile {
	f := &jsFile{at: []int32{0}, n: []int32{1}}
	at := int32(0)
	for _, c := range s {
		at++
		if c > 0xffff {
			at++ // the engine counts in UTF-16
		}
		if c == '\n' {
			f.at, f.n = append(f.at, at), append(f.n, int32(len(f.n)+1))
		}
	}
	return f
}

var jsToken = regexp.MustCompile("//[^\\n]*|/\\*[\\s\\S]*?\\*/|\"(?:[^\"\\\\\\n]|\\\\.)*\"|'(?:[^'\\\\\\n]|\\\\.)*'|`(?:[^`\\\\]|\\\\[\\s\\S])*`|[\\w$#\\x{80}-\\x{10ffff}]+|=>|[^\\s\\w]")

// words cuts a source text into its words and signs, without comments: numbers that are equal when they are (by ids), and where they
// begin in s. Bun writes strings with quotes of its own choice.
func words(s string, ids map[string]int32) (t []int32, at []int) {
	for _, m := range jsToken.FindAllStringIndex(s, -1) {
		w := s[m[0]:m[1]]
		switch {
		case strings.HasPrefix(w, "//"), strings.HasPrefix(w, "/*"):
			continue
		case len(w) > 1 && (w[0] == '\'' || w[0] == '"' || w[0] == '`' && !strings.Contains(w, "${")):
			w = `"` + w[1:len(w)-1] + `"`
		}
		id, ok := ids[w]
		if !ok {
			id = int32(len(ids))
			ids[strings.Clone(w)] = id
		}
		t, at = append(t, id), append(at, m[0])
	}
	return t, at
}

// match finds for each word of a its partner in b, or -1. Bun also moves statements of the top level, so the order proves nothing: four
// words in a row that occur once in each text say where a block went. Each such place is extended to both sides, and what is left
// between two of them is compared word by word.
func match(a, b []int32) []int32 {
	type four [4]int32
	once := func(t []int32) map[four]int32 {
		m := make(map[four]int32, len(t))
		for i := 0; i+4 <= len(t); i++ {
			k := four(t[i:])
			if _, ok := m[k]; ok {
				m[k] = -1
			} else {
				m[k] = int32(i)
			}
		}
		return m
	}
	to := slices.Repeat([]int32{-1}, len(a))
	inA, inB := once(a), once(b)
	for i := 0; i+4 <= len(a); i++ {
		j, ok := inB[four(a[i:])]
		if !ok || j < 0 || to[i] >= 0 || inA[four(a[i:])] < 0 {
			continue
		}
		for x, y := i, int(j); x < len(a) && y < len(b) && a[x] == b[y] && to[x] < 0; x, y = x+1, y+1 {
			to[x] = int32(y)
		}
		for x, y := i-1, int(j)-1; x >= 0 && y >= 0 && a[x] == b[y] && to[x] < 0; x, y = x-1, y-1 {
			to[x] = int32(y)
		}
	}
	for i := 0; i < len(a); i++ {
		if to[i] >= 0 {
			continue
		}
		e, from, next := i, 0, len(b)
		for e < len(a) && to[e] < 0 {
			e++
		}
		if i > 0 {
			from = int(to[i-1]) + 1
		}
		if e < len(a) {
			next = int(to[e])
		}
		if n := e - i; next <= from || next-from >= 20*n+400 {
			next = min(len(b), from+3*n+60)
		}
		common(a[i:e], b[from:next], func(x, y int) { to[i+x] = int32(from + y) })
		i = e
	}
	return to
}

// common calls pair for the words of the longest sequence that a and b have in common.
func common(a, b []int32, pair func(x, y int)) {
	n, m := len(a), len(b)
	if n*m > 1e6 {
		return
	}
	w := m + 1
	l := make([]uint16, (n+1)*w)
	for i := n - 1; i >= 0; i-- {
		for j := m - 1; j >= 0; j-- {
			if a[i] == b[j] {
				l[i*w+j] = l[(i+1)*w+j+1] + 1
			} else {
				l[i*w+j] = max(l[(i+1)*w+j], l[i*w+j+1])
			}
		}
	}
	for i, j := 0, 0; i < n && j < m; {
		switch {
		case a[i] == b[j]:
			pair(i, j)
			i, j = i+1, j+1
		case l[(i+1)*w+j] >= l[i*w+j+1]:
			i++
		default:
			j++
		}
	}
}

// align: the lines in the source file src for the text running that Bun made of it.
func align(running, src string) *jsFile {
	ids := map[string]int32{}
	a, atA := words(running, ids)
	b, atB := words(src, ids)
	f := &jsFile{}
	line, seen := make([]int32, len(b)), 0
	n := int32(1)
	for i, at := range atB {
		n += int32(strings.Count(src[seen:at], "\n"))
		seen, line[i] = at, n
	}
	place, chars := 0, 0
	for i, y := range match(a, b) {
		for place < atA[i] { // from bytes to the engine's characters
			c, size := utf8.DecodeRuneInString(running[place:])
			place, chars = place+size, chars+1
			if c > 0xffff {
				chars++
			}
		}
		if y >= 0 && (len(f.n) == 0 || f.n[len(f.n)-1] != line[y]) {
			f.at, f.n = append(f.at, int32(chars)), append(f.n, line[y])
		}
	}
	return f
}
