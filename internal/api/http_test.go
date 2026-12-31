package api

import (
	"io"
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

type heldBody struct {
	started chan struct{}
	release chan struct{}
}

func (b heldBody) Read([]byte) (int, error) {
	close(b.started)
	<-b.release
	return 0, io.EOF
}

func TestSubmissionCapacityIsTenantLocalAndReleasedOnError(t *testing.T) {
	servers := []Server{}
	for _, name := range []string{"one", "two"} {
		servers = append(servers, Server{Tenant: name, SubmissionLimit: 1, Credentials: []Credential{{strings.Repeat(name, 12), Operator}}})
	}
	h, err := Gateway(servers, "")
	if err != nil {
		t.Fatal(err)
	}
	request := func(tenant, path string, body io.Reader) *httptest.ResponseRecorder {
		r := httptest.NewRequest("POST", path, body)
		r.Header.Set("Authorization", "Bearer "+strings.Repeat(tenant, 12))
		r.Header.Set("Content-Type", "application/json")
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		return w
	}
	body := heldBody{make(chan struct{}), make(chan struct{})}
	done := make(chan int, 1)
	go func() { done <- request("one", "/v1/runs", body).Code }()
	select {
	case <-body.started:
	case code := <-done:
		t.Fatalf("did not enter gate: %d", code)
	}
	w := request("one", "/v1/runs", nil)
	if w.Code != 429 || w.Header().Get("Retry-After") != "1" {
		t.Errorf("expected backpressure: %v", w)
	}
	// Invalid bodies must reach validation on independent lanes.
	if request("two", "/v1/runs", nil).Code != 400 || request("one", "/v1/claim", nil).Code != 400 {
		t.Error("worker or second tenant blocked by producer")
	}
	close(body.release)
	if <-done != 400 || request("one", "/v1/runs", nil).Code != 400 {
		t.Error("slot leaked after bad request")
	}
}
