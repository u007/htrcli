package host

import (
	"encoding/json"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"
)

// StartUnixSocketServer listens on socketPath for relay connections.
// Each accepted connection becomes the active relay for the daemon.
// It returns the net.Listener so the caller can close it during shutdown
// (the tray feature's clean-shutdown sequence depends on this). The accept
// loop runs in a background goroutine; StartUnixSocketServer itself returns
// as soon as the listener is bound.
func StartUnixSocketServer(d *Daemon, socketPath string, port int, bearerToken string) (net.Listener, error) {
	if runtime.GOOS == "windows" || strings.HasPrefix(socketPath, "tcp://") {
		addr := strings.TrimPrefix(socketPath, "tcp://")
		ln, err := net.Listen("tcp", addr)
		if err != nil {
			return nil, fmt.Errorf("listen tcp %s: %w", addr, err)
		}
		go acceptRelayConnections(d, ln, port, bearerToken)
		return ln, nil
	}
	if err := ensureSocketParentDir(socketPath); err != nil {
		return nil, fmt.Errorf("create socket dir: %w", err)
	}
	// Only clear a STALE socket file. If another daemon is actively
	// accepting on it, bail out instead of unlinking it from under them.
	if probe, err := net.DialTimeout("unix", socketPath, time.Second); err == nil {
		probe.Close()
		return nil, fmt.Errorf("another daemon is already accepting on %s", socketPath)
	}
	os.Remove(socketPath)
	ln, err := net.Listen("unix", socketPath)
	if err != nil {
		return nil, fmt.Errorf("listen unix %s: %w", socketPath, err)
	}

	go func() {
		// Remove the socket file when the listener is closed (shutdown).
		defer os.Remove(socketPath)
		acceptRelayConnections(d, ln, port, bearerToken)
	}()

	return ln, nil
}

func acceptRelayConnections(d *Daemon, ln net.Listener, port int, bearerToken string) {
	for {
		conn, err := ln.Accept()
		if err != nil {
			// Listener closed during shutdown — exit the loop.
			return
		}
		go handleRelayConn(d, conn, port, bearerToken)
	}
}

func ensureSocketParentDir(socketPath string) error {
	return os.MkdirAll(filepath.Dir(socketPath), 0700)
}

// knownBrowser reports whether v is a browser this build recognises. The values
// match the extension's getBrowserType(); anything else is rejected so it can
// never become a selectable connection identity.
func knownBrowser(v string) bool {
	return v == "chrome" || v == "firefox"
}

func handleRelayConn(d *Daemon, conn net.Conn, port int, bearerToken string) {
	defer conn.Close()

	// Each relay connection is one browser. Scope its tabs to this connection
	// so commands route to the right browser, and drop only this connection's
	// tabs when it disconnects (leaving other browsers working).
	rc := d.AddConn(func(msg []byte) error {
		return WriteMessage(conn, msg)
	})
	d.SetConnCloser(rc, conn.Close)
	defer d.RemoveConn(rc)

	// Greet the relay with an immediate ping. The extension treats the first
	// daemon message as proof the daemon is reachable (connectNative alone
	// succeeds even when it isn't) and only then reports itself connected.
	genPayload, _ := json.Marshal(map[string]any{
		"generation":  d.Events.Generation(),
		"httpBaseUrl": fmt.Sprintf("http://127.0.0.1:%d", port),
		"token":       bearerToken,
	})
	if greeting, err := json.Marshal(NativeMessage{Type: "ping", Payload: genPayload}); err == nil {
		if err := WriteMessage(conn, greeting); err != nil {
			log.Printf("[htrcli serve] greeting ping failed, dropping relay: %v", err)
			return
		}
	}

	// Read results from relay (extension responses)
	for {
		raw, err := ReadMessage(conn)
		if err != nil {
			return
		}
		var msg NativeMessage
		if err := json.Unmarshal(raw, &msg); err != nil {
			continue
		}
		// Any traffic proves the relay+extension are alive.
		d.TouchConn(rc)
		switch msg.Type {
		case "register":
			var info TabInfo
			if err := json.Unmarshal(msg.Payload, &info); err == nil {
				d.RegisterTab(rc, msg.TabID, info)
			}
		case "unregister":
			// A closed tab must leave the registry, or its ID keeps being
			// routed to and fails as "Invalid tab ID".
			d.RemoveTab(rc, msg.TabID)
		case "identify":
			// The extension reports which browser it is, so tab-less commands
			// (session recording) have something to select on. Validate before
			// storing: a stored value becomes selectable as a command target, so
			// a buggy or hostile extension must not be able to invent one. An
			// empty or unrecognised value is simply "not announced" and is
			// ignored — it must not disconnect the relay or fail the connection.
			var ident struct {
				Browser string `json:"browser"`
			}
			if err := json.Unmarshal(msg.Payload, &ident); err == nil && knownBrowser(ident.Browser) {
				d.SetConnBrowser(rc, ident.Browser)
			}
		case "command_result":
			var result CommandResult
			if err := json.Unmarshal(msg.Payload, &result); err == nil {
				d.ResolveCommand(result.ID, result)
			}
		case "heartbeat":
			// Liveness reply to the daemon's ping; TouchConn above already
			// refreshed lastSeen, so nothing else to do.
		case "paused":
			// The user paused this browser; the relay closes right after this, so
			// record the pause before the drop erases which browser it was.
			d.MarkPaused(rc)
		}
	}
}

// sendCommand sends a command to a tab and waits for the result.
// timeout is in milliseconds.
// sendBackgroundCommand is the tab-less twin of sendCommand: identical timeout
// semantics and identical pending-entry cleanup, but the relay is selected by
// connection identity and browser hint rather than by owning a tab.
func sendBackgroundCommand(d *Daemon, cmd Command, browserHint string, timeoutMs int) (*CommandResult, error) {
	if cmd.ID == "" {
		cmd.ID = generateID()
	}
	ch, err := d.EnqueueBackgroundCommand(cmd, browserHint)
	if err != nil {
		return nil, err
	}
	return awaitCommand(d, cmd.ID, ch, timeoutMs)
}

// sendBrowserCommand is sendBackgroundCommand pinned to browser: it never falls
// back to another browser's relay.
func sendBrowserCommand(d *Daemon, cmd Command, browser string, timeoutMs int) (*CommandResult, error) {
	if cmd.ID == "" {
		cmd.ID = generateID()
	}
	ch, err := d.EnqueueBrowserCommand(cmd, browser)
	if err != nil {
		return nil, err
	}
	return awaitCommand(d, cmd.ID, ch, timeoutMs)
}

func sendCommand(d *Daemon, tabID int, browser string, cmd Command, timeoutMs int) (*CommandResult, error) {
	ch, err := d.EnqueueCommand(tabID, browser, cmd)
	if err != nil {
		return nil, err
	}
	return awaitCommand(d, cmd.ID, ch, timeoutMs)
}

// awaitCommand waits up to timeoutMs for the result on ch. On timeout it drops
// the pending entry for id, so a late result has nowhere to land.
func awaitCommand(d *Daemon, id string, ch <-chan CommandResult, timeoutMs int) (*CommandResult, error) {
	timer := time.NewTimer(time.Duration(timeoutMs) * time.Millisecond)
	defer timer.Stop()
	select {
	case result := <-ch:
		return &result, nil
	case <-timer.C:
		d.mu.Lock()
		delete(d.pending, id)
		d.mu.Unlock()
		return nil, fmt.Errorf("command timed out after %dms", timeoutMs)
	}
}

func generateID() string {
	return fmt.Sprintf("cmd-%d", time.Now().UnixNano())
}

func jsonResponse(w http.ResponseWriter, status int, body any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	json.NewEncoder(w).Encode(body)
}

func apiOK(w http.ResponseWriter, data any) {
	jsonResponse(w, 200, map[string]any{"ok": true, "data": data})
}

func apiError(w http.ResponseWriter, status int, msg string) {
	jsonResponse(w, status, map[string]any{"ok": false, "error": msg})
}
