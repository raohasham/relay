package api

import (
	"net/http/httptest"
	"strings"
	"testing"
)

func TestBoundary(t *testing.T) {
	h := Server{Token: "operator", WorkerToken: "worker", WebDir: "."}.Handler()
	for _, tc := range []struct {
		method, url, token, body string
		code                     int
	}{
		{"GET", "/healthz", "", "", 200},
		{"GET", "/v1/info", "", "", 401},
		{"GET", "/v1/info", "worker", "", 401},
		{"GET", "/v1/info", "operator", "", 200},
		{"POST", "/v1/runs/id/cancel", "worker", "{}", 401},
		{"POST", "/v1/claim", "worker", "{", 400},
		{"POST", "/v1/runs", "operator", "{} {}", 400},
		{"POST", "/v1/runs", "operator", "{\"typo\":1}", 400},
		{"POST", "/v1/runs", "operator", strings.Repeat(" ", 600000) + "{}", 400},
	} {
		r := httptest.NewRequest(tc.method, tc.url, strings.NewReader(tc.body))
		r.Header.Set("Content-Type", "application/json")
		if tc.token != "" {
			r.Header.Set("Authorization", "Bearer "+tc.token)
		}
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		if w.Code != tc.code {
			t.Errorf("%s: got %d, want %d", tc.url, w.Code, tc.code)
		}
	}
}
