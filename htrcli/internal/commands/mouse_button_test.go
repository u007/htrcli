package commands

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/u007/htrcli/internal/api"
)

func TestRunMouseInteractSendsButtonOption(t *testing.T) {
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

	if err := runMouseInteract("click", "#go", "middle"); err != nil {
		t.Fatalf("runMouseInteract: %v", err)
	}
	if got.Action != "click" {
		t.Errorf("action = %q, want click", got.Action)
	}
	if got.Options["button"] != "middle" {
		t.Errorf("options.button = %v, want middle", got.Options["button"])
	}
}

func TestRunMouseInteractRejectsUnknownButtonBeforeSending(t *testing.T) {
	hits := 0
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits++
	}))
	t.Cleanup(server.Close)
	useExtensionTransport(t)
	client = api.NewClient(server.URL, "")

	err := runMouseInteract("mouseDown", "#go", "side")
	if err == nil || !strings.Contains(err.Error(), `unknown --button "side"`) {
		t.Fatalf("want unknown --button error, got %v", err)
	}
	if hits != 0 {
		t.Errorf("sent %d requests for an unknown button, want 0", hits)
	}
}

func TestRunMouseInteractCDPRejectsNonLeftButton(t *testing.T) {
	resetTransportState()
	cdpFlag = true
	defer resetTransportState()

	err := runMouseInteract("mouseUp", "#go", "middle")
	if err == nil || !strings.Contains(err.Error(), "--button middle") {
		t.Fatalf("want --cdp to refuse a middle button, got %v", err)
	}
}

func TestDragSendsButtonOption(t *testing.T) {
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
	mouseButton = "middle"
	t.Cleanup(func() { mouseButton = "left" })

	if err := dragCmd.RunE(dragCmd, []string{"#from", "#to"}); err != nil {
		t.Fatalf("drag: %v", err)
	}
	if got.Action != "drag" {
		t.Errorf("action = %q, want drag", got.Action)
	}
	if got.Options["button"] != "middle" {
		t.Errorf("options.button = %v, want middle", got.Options["button"])
	}
}

func TestDragRejectsUnknownButtonBeforeSending(t *testing.T) {
	hits := 0
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits++
	}))
	t.Cleanup(server.Close)
	useExtensionTransport(t)
	client = api.NewClient(server.URL, "")
	mouseButton = "side"
	t.Cleanup(func() { mouseButton = "left" })

	err := dragCmd.RunE(dragCmd, []string{"#from", "#to"})
	if err == nil || !strings.Contains(err.Error(), `unknown --button "side"`) {
		t.Fatalf("want unknown --button error, got %v", err)
	}
	if hits != 0 {
		t.Errorf("sent %d requests for an unknown button, want 0", hits)
	}
}

func TestDragCDPRejectsNonLeftButton(t *testing.T) {
	resetTransportState()
	cdpFlag = true
	mouseButton = "back"
	defer resetTransportState()
	t.Cleanup(func() { mouseButton = "left" })

	err := dragCmd.RunE(dragCmd, []string{"#from", "#to"})
	if err == nil || !strings.Contains(err.Error(), "--button back") {
		t.Fatalf("want --cdp to refuse a back button on drag, got %v", err)
	}
}
