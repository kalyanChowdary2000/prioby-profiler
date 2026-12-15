package main

import (
	"bytes"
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
// gateway (POST /api/profiles/writeraw). The server has no auth on this endpoint.
func writeRaw(ctx context.Context, server string, ss []series) error {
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
	for _, s := range ss {
		var buf bytes.Buffer
		if err := s.prof.Write(&buf); err != nil { // gzip-compressed pprof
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
