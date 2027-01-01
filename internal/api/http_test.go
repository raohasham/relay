package api

import (
	"io"
	"net/http/httptest"
	"os"
	"path/filepath"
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
		{"POST", "/v1/runs", "operator", strings.Repeat(" ", 600000) + "{}", 413},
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

func TestMutationEnvelope(t *testing.T) {
	h, err := Gateway([]Server{{Tenant: "test", Dev: true}}, "")
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		media, body string
		code        int
	}{
		{"application/json", "null", 400},
		{"application/json", "{}" + strings.Repeat(" ", 600000), 413},
		{"application/json; charset=utf-8", "{", 400},
		{"Application/JSON; charset=UTF-8", "null", 400},
		{"application/jsonp", "{}", 415},
		{"application/json; charset=utf-16", "{}", 415},
		{"application/json; bogus", "{}", 415},
	} {
		r := httptest.NewRequest("POST", "/v1/runs/id/cancel", strings.NewReader(tc.body))
		r.Header.Set("Content-Type", tc.media)
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		if w.Code != tc.code {
			t.Errorf("media=%q got %d, want %d", tc.media, w.Code, tc.code)
		}
	}
}

func TestOnlyPublicDashboardFiles(t *testing.T) {
	dir := t.TempDir()
	if err := os.Mkdir(filepath.Join(dir, "assets"), 0700); err != nil {
		t.Fatal(err)
	}
	for _, file := range []string{"index.html", "relay.svg", "assets/index-Ab_9.js", "assets/font-7.woff2", "assets/index-a.css", "private.txt", "assets/index.js.map"} {
		if err := os.WriteFile(filepath.Join(dir, file), []byte(file), 0600); err != nil {
			t.Fatal(err)
		}
	}
	outside := filepath.Join(t.TempDir(), "external.js")
	if err := os.WriteFile(outside, []byte("outside"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(dir, "assets/link.js")); err != nil {
		t.Fatal(err)
	}
	h, err := Gateway([]Server{{Tenant: "test", Dev: true}}, dir)
	if err != nil {
		t.Fatal(err)
	}
	for url, want := range map[string]int{"/": 200, "/index.html": 200, "/relay.svg": 200, "/assets/index-Ab_9.js": 200, "/assets/font-7.woff2": 200, "/assets/index-a.css": 200, "/assets/": 404, "/private.txt": 404, "/assets/link.js": 404, "/assets/index.js.map": 404} {
		w := httptest.NewRecorder()
		h.ServeHTTP(w, httptest.NewRequest("GET", url, nil))
		if w.Code != want {
			t.Errorf("%s: got %d, want %d", url, w.Code, want)
		}
	}
}
