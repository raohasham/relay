package api

import (
	"net/http/httptest"
	"strings"
	"testing"
)

func TestBoundary(t *testing.T) {
	h, err := Gateway([]Server{{Tenant: "test", Credentials: []Credential{{strings.Repeat("operator", 8), Operator}, {strings.Repeat("worker", 8), Worker}}}}, ".")
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		method, url, token, body string
		code                     int
	}{
		{"GET", "/healthz", "", "", 200},
		{"GET", "/v1/info", "", "", 401},
		{"GET", "/v1/info", "worker", "", 403},
		{"GET", "/v1/info", "operator", "", 200},
		{"POST", "/v1/runs/id/cancel", "worker", "{}", 403},
		{"POST", "/v1/claim", "worker", "{", 400},
		{"POST", "/v1/runs", "operator", "{} {}", 400},
		{"POST", "/v1/runs", "operator", "{\"typo\":1}", 400},
		{"POST", "/v1/runs", "operator", strings.Repeat(" ", 600000) + "{}", 400},
	} {
		r := httptest.NewRequest(tc.method, tc.url, strings.NewReader(tc.body))
		r.Header.Set("Content-Type", "application/json")
		if tc.token != "" {
			r.Header.Set("Authorization", "Bearer "+strings.Repeat(tc.token, 8))
		}
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		if w.Code != tc.code {
			t.Errorf("%s: got %d, want %d", tc.url, w.Code, tc.code)
		}
	}
}
