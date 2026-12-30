package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

const (
	runMainEnv      = "DEVICE_BRIDGE_TEST_RUN_MAIN"
	tokenTimeoutEnv = "DEVICE_BRIDGE_TEST_TOKEN_TIMEOUT"
)

// TestMain lets the test binary stand in for the bridge executable.
func TestMain(m *testing.M) {
	if os.Getenv(runMainEnv) == "1" {
		if timeout, err := time.ParseDuration(os.Getenv(tokenTimeoutEnv)); err == nil {
			ipcTokenTimeout = timeout
		}
		main()
		os.Exit(0)
	}
	os.Exit(m.Run())
}

func bridgeCommand(t *testing.T, args ...string) *exec.Cmd {
	t.Helper()
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	cmd := exec.CommandContext(t.Context(), exe, args...)
	cmd.Env = append(os.Environ(), runMainEnv+"=1")
	return cmd
}

func TestVersionFlag(t *testing.T) {
	// -ipc without a token would fail, so this also shows -version wins.
	out, err := bridgeCommand(t, "--version", "--ipc").Output()
	if err != nil {
		t.Fatal(err)
	}
	if string(out) != bridgeVersion+"\n" {
		t.Fatalf("--version printed %q, want %q", out, bridgeVersion+"\n")
	}
}

func TestIPCRefusesToStartWithoutToken(t *testing.T) {
	token := strings.Repeat("a", 64)
	tests := []struct {
		name  string
		args  []string
		stdin string
	}{
		{"flag missing", []string{"--ipc"}, token + "\n"},
		{"stdin closed", []string{"--ipc", "--ipc-token-stdin"}, ""},
		{"empty token", []string{"--ipc", "--ipc-token-stdin"}, "\n"},
		{"short token", []string{"--ipc", "--ipc-token-stdin"}, "short\n"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			cmd := bridgeCommand(t, tt.args...)
			cmd.Stdin = strings.NewReader(tt.stdin)
			var stdout, stderr bytes.Buffer
			cmd.Stdout, cmd.Stderr = &stdout, &stderr
			if err := cmd.Run(); err == nil {
				t.Fatal("bridge exited successfully")
			}
			// The handshake follows the bind, so none means it never listened.
			if stdout.Len() != 0 {
				t.Errorf("unexpected stdout: %q", stdout.String())
			}
			if !strings.Contains(stderr.String(), "token") {
				t.Errorf("stderr does not explain the failure: %q", stderr.String())
			}
			if strings.Contains(stderr.String(), token) {
				t.Error("stderr contains the token")
			}
		})
	}
}

func TestIPCStopsWaitingForToken(t *testing.T) {
	cmd := bridgeCommand(t, "--ipc", "--ipc-token-stdin")
	cmd.Env = append(cmd.Env, tokenTimeoutEnv+"=50ms")
	// Held open and never written until the process exits.
	if _, err := cmd.StdinPipe(); err != nil {
		t.Fatal(err)
	}
	var stdout, stderr bytes.Buffer
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	if err := cmd.Run(); err == nil {
		t.Fatal("bridge exited successfully")
	}
	if stdout.Len() != 0 || !strings.Contains(stderr.String(), "No IPC token on stdin within 50ms") {
		t.Fatalf("stdout %q, stderr %q", stdout.String(), stderr.String())
	}
}

func TestIPCEnforcesAuthOnEveryRoute(t *testing.T) {
	token := strings.Repeat("0123456789abcdef", 4)
	cmd := bridgeCommand(t, "--ipc", "--ipc-token-stdin")
	cmd.Stdin = strings.NewReader(token + "\n")
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
	})

	line, err := bufio.NewReader(stdout).ReadString('\n')
	if err != nil {
		t.Fatal(err)
	}
	var handshake struct {
		Port    int    `json:"port"`
		Version string `json:"version"`
		Auth    bool   `json:"auth"`
	}
	if err := json.Unmarshal([]byte(line), &handshake); err != nil {
		t.Fatal(err)
	}
	if handshake.Port == 0 || handshake.Version != bridgeVersion || !handshake.Auth {
		t.Fatalf("unexpected handshake: %s", line)
	}

	addr := fmt.Sprintf("127.0.0.1:%d", handshake.Port)
	request := func(method, path, host string, header http.Header) int {
		t.Helper()
		req, err := http.NewRequest(method, "http://"+addr+path, nil)
		if err != nil {
			t.Fatal(err)
		}
		req.Header = header
		req.Host = host
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		return resp.StatusCode
	}
	authorized := http.Header{"Authorization": {"Bearer " + token}}
	crossSite := authorized.Clone()
	crossSite.Set("Origin", "https://evil.example")

	for _, route := range []struct{ method, path string }{
		{http.MethodGet, "/health"},
		{http.MethodGet, "/devices"},
		{http.MethodGet, "/devices/emulator-5554/screenshot"},
		{http.MethodPost, "/devices/avd-none/start"},
		{http.MethodPost, "/devices/emulator-5554/stop"},
		{http.MethodGet, "/ws"},
		{http.MethodPost, "/shutdown"},
	} {
		if got := request(route.method, route.path, addr, http.Header{}); got != http.StatusUnauthorized {
			t.Errorf("%s %s without token = %d, want 401", route.method, route.path, got)
		}
		if got := request(route.method, route.path, addr, crossSite); got != http.StatusForbidden {
			t.Errorf("%s %s with Origin = %d, want 403", route.method, route.path, got)
		}
		if got := request(route.method, route.path, "evil.example", authorized); got != http.StatusForbidden {
			t.Errorf("%s %s with foreign Host = %d, want 403", route.method, route.path, got)
		}
	}

	if got := request(http.MethodGet, "/health", addr, authorized); got != http.StatusOK {
		t.Errorf("authorized /health = %d, want 200", got)
	}
	conn, _, err := websocket.DefaultDialer.Dial("ws://"+addr+"/ws", authorized)
	if err != nil {
		t.Fatalf("authorized /ws: %v", err)
	}
	defer conn.Close()

	if got := request(http.MethodPost, "/shutdown", addr, authorized); got != http.StatusOK {
		t.Errorf("authorized /shutdown = %d, want 200", got)
	}
	exited := make(chan error, 1)
	go func() { exited <- cmd.Wait() }()
	select {
	case err := <-exited:
		if err != nil {
			t.Errorf("bridge exit after /shutdown: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Error("bridge did not exit after /shutdown")
	}
}
