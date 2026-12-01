package commands

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/u007/htrcli/internal/api"
)

// executeExtensionCommand is the shared extension-transport path every
// interaction verb now uses; these tests pin the request it builds and the
// error it returns, so a refactor of one verb cannot silently change them.
func TestExecuteExtensionCommandSendsAction(t *testing.T) {
	var got api.Command
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req api.CommandRequest
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			t.Errorf("decoding command request: %v", err)
		}
		got = req.Command
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(api.ApiResponse{
			OK:   true,
			Data: api.CommandResult{ID: "1", Success: true},
		})
	}))
	t.Cleanup(server.Close)
	useExtensionTransport(t)
	client = api.NewClient(server.URL, "")

	if _, err := executeExtensionCommand("click", parseSelector("#go"), "v"); err != nil {
		t.Fatalf("executeExtensionCommand: %v", err)
	}
	if got.Action != "click" {
		t.Errorf("action = %q, want click", got.Action)
	}
	if got.Target == nil || got.Target.Selector != "#go" {
		t.Errorf("target = %v, want selector #go", got.Target)
	}
	if got.Value != "v" {
		t.Errorf("value = %q, want v", got.Value)
	}
}

func TestExecuteExtensionCommandBlankError(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(api.ApiResponse{
			OK:   true,
			Data: api.CommandResult{ID: "1", Success: false},
		})
	}))
	t.Cleanup(server.Close)
	useExtensionTransport(t)
	client = api.NewClient(server.URL, "")

	_, err := executeExtensionCommand("click", parseSelector("#go"), "")
	if err == nil || !strings.Contains(err.Error(), "without an error message") {
		t.Fatalf("error = %v, want the no-message wording", err)
	}
}
