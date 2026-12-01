package commands

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/u007/htrcli/internal/api"
	"github.com/u007/htrcli/internal/output"
)

// pickExtensionServer captures the command the CLI sends and answers with a
// fixed CommandResult, mirroring how the daemon wraps an extension reply.
func pickExtensionServer(t *testing.T, result api.CommandResult) (*httptest.Server, *api.Command) {
	t.Helper()
	var got api.Command
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req api.CommandRequest
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			t.Errorf("decoding command request: %v", err)
			return
		}
		got = req.Command
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(api.ApiResponse{OK: true, Data: result})
	}))
	t.Cleanup(server.Close)
	return server, &got
}

func useExtensionTransport(t *testing.T) {
	t.Helper()
	resetTransportState()
	transportFlag = "ext"
	tabTarget = ""
	t.Cleanup(func() {
		client = nil
		resetTransportState()
		tabTarget = ""
	})
}

// `pick` on the extension must send the extension's pick action and print the
// same flat --json shape runPickCDP prints, so a caller parses one contract.
func TestPickExtensionSendsActionAndPrintsUnifiedJSON(t *testing.T) {
	server, got := pickExtensionServer(t, api.CommandResult{
		ID:      "1",
		Success: true,
		Data:    map[string]any{"value": "g", "matched": "Green", "selected": "Green", "mode": "select"},
	})
	useExtensionTransport(t)
	client = api.NewClient(server.URL, "")

	prevJSON := output.JSONOutput
	t.Cleanup(func() { output.JSONOutput = prevJSON })
	output.JSONOutput = true

	out := captureStdout(t, func() {
		if err := runPickExtension("#colour", "Green"); err != nil {
			t.Fatalf("runPickExtension: %v", err)
		}
	})

	if got.Action != "pick" {
		t.Errorf("action = %q, want pick", got.Action)
	}
	if got.Target == nil || got.Target.Selector != "#colour" {
		t.Errorf("target selector = %v, want #colour", got.Target)
	}
	if got.Value != "Green" {
		t.Errorf("value = %q, want Green", got.Value)
	}

	var decoded map[string]any
	if err := json.Unmarshal([]byte(out), &decoded); err != nil {
		t.Fatalf("--json output is not valid JSON: %v\n%s", err, out)
	}
	want := map[string]any{
		"success":  true,
		"action":   "pick",
		"selector": "#colour",
		"text":     "Green",
		"selected": "Green",
		"mode":     "select",
	}
	if len(decoded) != len(want) {
		t.Errorf("--json keys = %v, want exactly %v", jsonKeys(decoded), jsonKeys(want))
	}
	for k, v := range want {
		if decoded[k] != v {
			t.Errorf("--json %q = %v, want %v\n%s", k, decoded[k], v, out)
		}
	}
}

// A failed command envelope must surface as an error, not a success print.
func TestPickExtensionSurfacesCommandError(t *testing.T) {
	server, _ := pickExtensionServer(t, api.CommandResult{
		ID:      "1",
		Success: false,
		Error:   "pick: no option matches \"Purple\"",
	})
	useExtensionTransport(t)
	client = api.NewClient(server.URL, "")

	err := runPickExtension("#colour", "Purple")
	if err == nil || !strings.Contains(err.Error(), "no option matches") {
		t.Fatalf("error = %v, want the extension's failure message", err)
	}
}

// A success reply missing the result fields must fail loudly, never print a
// blank --json field (no fallbacks).
func TestPickExtensionRejectsIncompleteResult(t *testing.T) {
	for name, data := range map[string]any{
		"missing mode":     map[string]any{"selected": "Green"},
		"missing selected": map[string]any{"mode": "select"},
	} {
		t.Run(name, func(t *testing.T) {
			server, _ := pickExtensionServer(t, api.CommandResult{
				ID: "1", Success: true, Data: data,
			})
			useExtensionTransport(t)
			client = api.NewClient(server.URL, "")

			if err := runPickExtension("#colour", "Green"); err == nil {
				t.Fatalf("%s: expected an error, got nil", name)
			}
		})
	}
}

func jsonKeys(m map[string]any) []string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	return keys
}
