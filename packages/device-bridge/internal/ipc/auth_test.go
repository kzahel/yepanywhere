package ipc

import (
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
	"strings"
	"testing"
	"testing/iotest"
	"time"

	"github.com/gorilla/websocket"
)

const testToken = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"

// startAuthServer serves the real WebSocket handler and a stub HTTP route on a
// real loopback listener. cmd/bridge tests the real routes.
func startAuthServer(t *testing.T) (addr, port string) {
	t.Helper()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	tcpPort := listener.Addr().(*net.TCPAddr).Port

	mux := http.NewServeMux()
	mux.HandleFunc("/ws", NewHandler("adb", nil, nil).ServeWS)
	mux.HandleFunc("/health", func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	})
	server := &httptest.Server{
		Listener: listener,
		Config:   NewServer(mux, testToken, tcpPort),
	}
	server.Start()
	t.Cleanup(server.Close)
	return listener.Addr().String(), strconv.Itoa(tcpPort)
}

func dialWS(addr, host string, header http.Header) (*websocket.Conn, int, error) {
	header = header.Clone()
	if header == nil {
		header = http.Header{}
	}
	if host != "" {
		header.Set("Host", host)
	}
	conn, resp, err := websocket.DefaultDialer.Dial("ws://"+addr+"/ws", header)
	if resp == nil {
		return conn, 0, err
	}
	return conn, resp.StatusCode, err
}

func TestRequireAuth(t *testing.T) {
	addr, port := startAuthServer(t)
	valid := []string{"Bearer " + testToken}

	tests := []struct {
		name   string
		host   string // empty means the listener address
		header http.Header
		want   int // 0 means admitted
	}{
		{"missing token", "", nil, 401},
		{"empty bearer", "", http.Header{"Authorization": {"Bearer "}}, 401},
		{"wrong token", "", http.Header{"Authorization": {"Bearer " + strings.Repeat("0", len(testToken))}}, 401},
		{"token prefix", "", http.Header{"Authorization": {"Bearer " + testToken[:32]}}, 401},
		{"token without scheme", "", http.Header{"Authorization": {testToken}}, 401},
		{"wrong scheme", "", http.Header{"Authorization": {"Basic " + testToken}}, 401},
		{"repeated credentials", "", http.Header{"Authorization": {valid[0], "Bearer other"}}, 401},

		{"evil origin", "", http.Header{"Authorization": valid, "Origin": {"https://evil.example"}}, 403},
		{"same origin", "", http.Header{"Authorization": valid, "Origin": {"http://" + addr}}, 403},
		{"localhost origin", "", http.Header{"Authorization": valid, "Origin": {"http://localhost:" + port}}, 403},
		{"null origin", "", http.Header{"Authorization": valid, "Origin": {"null"}}, 403},
		{"empty origin", "", http.Header{"Authorization": valid, "Origin": {""}}, 403},

		{"rebinding host", "evil.example:" + port, http.Header{"Authorization": valid}, 403},
		{"rebinding subdomain", "127.0.0.1.evil.example:" + port, http.Header{"Authorization": valid}, 403},
		{"wrong port", "127.0.0.1:1", http.Header{"Authorization": valid}, 403},
		{"missing port", "127.0.0.1", http.Header{"Authorization": valid}, 403},
		{"localhost missing port", "localhost", http.Header{"Authorization": valid}, 403},
		{"other loopback address", "127.0.0.2:" + port, http.Header{"Authorization": valid}, 403},

		{"valid", "", http.Header{"Authorization": valid}, 0},
		{"valid localhost", "localhost:" + port, http.Header{"Authorization": valid}, 0},
		{"valid mixed-case localhost", "LocalHost:" + port, http.Header{"Authorization": valid}, 0},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			wantHTTP, wantWS := tt.want, tt.want
			if tt.want == 0 {
				wantHTTP, wantWS = http.StatusOK, http.StatusSwitchingProtocols
			}

			req, err := http.NewRequest(http.MethodGet, "http://"+addr+"/health", nil)
			if err != nil {
				t.Fatal(err)
			}
			if tt.header != nil {
				req.Header = tt.header.Clone()
			}
			req.Host = tt.host
			resp, err := http.DefaultClient.Do(req)
			if err != nil {
				t.Fatal(err)
			}
			resp.Body.Close()
			if resp.StatusCode != wantHTTP {
				t.Errorf("GET /health = %d, want %d", resp.StatusCode, wantHTTP)
			}

			conn, status, err := dialWS(addr, tt.host, tt.header)
			if conn != nil {
				conn.Close()
			}
			if status != wantWS {
				t.Errorf("/ws upgrade = %d (%v), want %d", status, err, wantWS)
			}
		})
	}
}

// net/http answers "OPTIONS *" before the handler unless told not to.
func TestServerWideOptionsRequiresAuth(t *testing.T) {
	addr, _ := startAuthServer(t)
	resp, err := http.DefaultClient.Do(&http.Request{
		Method: http.MethodOptions,
		URL:    &url.URL{Scheme: "http", Host: addr, Opaque: "*"},
	})
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("OPTIONS * without token = %d, want 401", resp.StatusCode)
	}
}

// A new WebSocket replaces the server's, so a refused upgrade must not.
func TestRejectedUpgradeKeepsExistingConnection(t *testing.T) {
	addr, _ := startAuthServer(t)
	conn, _, err := dialWS(addr, "", http.Header{"Authorization": {"Bearer " + testToken}})
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()

	if intruder, status, _ := dialWS(addr, "", nil); status != http.StatusUnauthorized {
		if intruder != nil {
			intruder.Close()
		}
		t.Fatalf("unauthenticated upgrade = %d, want 401", status)
	}

	ponged := false
	conn.SetPongHandler(func(string) error {
		ponged = true
		// Ends the read loop below; there is no message to wait for.
		return errors.New("pong")
	})
	if err := conn.WriteControl(websocket.PingMessage, nil, time.Now().Add(5*time.Second)); err != nil {
		t.Fatal(err)
	}
	_ = conn.SetReadDeadline(time.Now().Add(5 * time.Second))
	if _, _, err := conn.ReadMessage(); !ponged {
		t.Fatalf("existing connection did not survive: %v", err)
	}
}

func TestServeWSRejectsOriginWithoutMiddleware(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(NewHandler("adb", nil, nil).ServeWS))
	defer server.Close()
	addr := strings.TrimPrefix(server.URL, "http://")

	conn, status, _ := dialWS(addr, "", http.Header{"Origin": {server.URL}})
	if conn != nil {
		conn.Close()
	}
	if status != http.StatusForbidden {
		t.Fatalf("upgrade with Origin = %d, want 403", status)
	}
}

func TestReadToken(t *testing.T) {
	min := strings.Repeat("a", MinTokenLength)
	tests := []struct {
		name  string
		input io.Reader
		want  string // empty means refused
	}{
		{"LF", strings.NewReader(testToken + "\n"), testToken},
		{"CRLF", strings.NewReader(testToken + "\r\n"), testToken},
		{"only the first line", strings.NewReader(testToken + "\nmore\n"), testToken},
		{"minimum length", strings.NewReader(min + "\n"), min},
		{"EOF", strings.NewReader(""), ""},
		{"empty line", strings.NewReader("\n"), ""},
		{"truncated before newline", strings.NewReader(testToken), ""},
		{"too short", strings.NewReader(min[1:] + "\n"), ""},
		{"short after CR trim", strings.NewReader(min[1:] + "\r\n"), ""},
		{"only whitespace", strings.NewReader(strings.Repeat(" ", 64) + "\n"), ""},
		{"leading space", strings.NewReader(" " + testToken + "\n"), ""},
		{"trailing space", strings.NewReader(testToken + " \n"), ""},
		{"inner tab", strings.NewReader(min + "\t" + min + "\n"), ""},
		{"inner CR", strings.NewReader(min + "\r" + min + "\n"), ""},
		{"NUL", strings.NewReader(min + "\x00\n"), ""},
		{"non-ASCII", strings.NewReader(min + "é\n"), ""},
		{"over the line limit", strings.NewReader(strings.Repeat("a", maxTokenLineBytes) + "\n"), ""},
		{"read error", iotest.ErrReader(errors.New("broken pipe")), ""},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got, err := ReadToken(tt.input)
			if got != tt.want || (err == nil) != (tt.want != "") {
				t.Fatalf("ReadToken() = %q, %v; want %q", got, err, tt.want)
			}
		})
	}
}
