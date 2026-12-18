package main

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"sort"
	"time"
)

// writeRaw sends profiles to Parca's ProfileStoreService.WriteRaw through the HTTP
// gateway (POST /api/profiles/writeraw). Parca itself has no auth on this endpoint; token, when
// set (PRIOBY_TOKEN), is sent as a bearer token for a proxy in front of it.
func writeRaw(ctx context.Context, server, token string, ss []series) error {
	type label struct {
		Name  string `json:"name"`
		Value string `json:"value"`
	}
	type rawSample struct {
		RawProfile string `json:"rawProfile"`
	}
	type rawSeries struct {
		Labels  map[string][]label `json:"labels"`
		Samples []rawSample        `json:"samples"`
	}
	body := struct {
		Series []rawSeries `json:"series"`
	}{}
	zw := gzip.NewWriter(nil) // one for every series: each new one allocates about 1 MB
	for _, s := range ss {
		var buf bytes.Buffer
		zw.Reset(&buf)
		if err := s.prof.WriteUncompressed(zw); err != nil { // gzip-compressed pprof, as prof.Write
			return err
		}
		if err := zw.Close(); err != nil {
			return err
		}
		ls := make([]label, 0, len(s.labels))
		for k, v := range s.labels {
			ls = append(ls, label{k, v})
		}
		sort.Slice(ls, func(i, j int) bool { return ls[i].Name < ls[j].Name })
		body.Series = append(body.Series, rawSeries{
			Labels:  map[string][]label{"labels": ls},
			Samples: []rawSample{{RawProfile: base64.StdEncoding.EncodeToString(buf.Bytes())}},
		})
	}
	if len(body.Series) == 0 {
		return nil
	}
	js, err := json.Marshal(body)
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, server+"/api/profiles/writeraw", bytes.NewReader(js))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		msg, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
		return fmt.Errorf("writeraw: %s: %s", resp.Status, msg)
	}
	return nil
}

// sender writes each flush window in order and keeps the windows that failed, so a Parca
// restart or a network blip loses nothing; past max windows the oldest is dropped (counted).
type sender struct {
	server, token string
	max           int
	pending       [][]series
	m             *metrics
}

func (s *sender) send(ctx context.Context, ss []series) {
	if len(ss) > 0 {
		s.pending = append(s.pending, ss)
	}
	for len(s.pending) > 0 {
		w := s.pending[0]
		if err := writeRaw(ctx, s.server, s.token, w); err != nil {
			s.m.writeErrors.Add(1)
			logf("write: %v (%d windows kept, retried at the next flush)", err, len(s.pending))
			break
		}
		s.m.seriesWritten.Add(uint64(len(w)))
		s.m.lastWrite.Store(time.Now().Unix())
		s.pending = s.pending[1:]
	}
	if n := len(s.pending) - s.max; n > 0 {
		s.pending = s.pending[n:]
		s.m.windowsDropped.Add(uint64(n))
		logf("write: Parca unreachable; dropped the oldest window (%d kept)", s.max)
	}
	s.m.pendingWindows.Store(int64(len(s.pending)))
}
