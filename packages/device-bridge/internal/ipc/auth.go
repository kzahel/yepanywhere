package ipc

import (
	"bufio"
	"crypto/subtle"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"
)

const (
	// MinTokenLength is the shortest IPC token accepted, in bytes.
	MinTokenLength = 32

	maxTokenLineBytes = 4096
)

// ReadToken reads the newline-terminated IPC token line the parent writes.
// It never returns a partial, short or malformed token. Errors never include
// the input.
func ReadToken(r io.Reader) (string, error) {
	line, err := bufio.NewReader(io.LimitReader(r, maxTokenLineBytes)).ReadString('\n')
	if errors.Is(err, io.EOF) {
		return "", fmt.Errorf("no newline-terminated token within %d bytes", maxTokenLineBytes)
	}
	if err != nil {
		return "", fmt.Errorf("read token: %w", err)
	}

	token := strings.TrimSuffix(strings.TrimSuffix(line, "\n"), "\r")
	if len(token) < MinTokenLength {
		return "", fmt.Errorf("token must be at least %d bytes", MinTokenLength)
	}
	for i := 0; i < len(token); i++ {
		if token[i] <= ' ' || token[i] > '~' {
			return "", errors.New("token must be printable ASCII without whitespace")
		}
	}
	return token, nil
}

// RequireAuth admits only requests made by the parent process that supplied
// token. Binding to loopback is not enough: any web page can reach a loopback
// port, directly or through DNS rebinding. The parent is not a browser, so an
// Origin header (even an empty or localhost one) is always refused, as is a
// Host other than the bound loopback address.
func RequireAuth(next http.Handler, token string, port int) http.Handler {
	portSuffix := ":" + strconv.Itoa(port)
	want := []byte("Bearer " + token)

	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if hasOrigin(r) {
			http.Error(w, "forbidden origin", http.StatusForbidden)
			return
		}
		if r.Host != "127.0.0.1"+portSuffix && !strings.EqualFold(r.Host, "localhost"+portSuffix) {
			http.Error(w, "forbidden host", http.StatusForbidden)
			return
		}
		credentials := r.Header.Values("Authorization")
		if len(credentials) != 1 || subtle.ConstantTimeCompare([]byte(credentials[0]), want) != 1 {
			w.Header().Set("WWW-Authenticate", "Bearer")
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		next.ServeHTTP(w, r)
	})
}

// NewServer returns the IPC server for port, with RequireAuth in front of
// handler for every request.
func NewServer(handler http.Handler, token string, port int) *http.Server {
	return &http.Server{
		Handler:     RequireAuth(handler, token, port),
		ReadTimeout: 30 * time.Second,
		IdleTimeout: 120 * time.Second,
		// net/http otherwise answers "OPTIONS *" itself, without the handler.
		DisableGeneralOptionsHandler: true,
	}
}

func hasOrigin(r *http.Request) bool {
	return len(r.Header.Values("Origin")) > 0
}
