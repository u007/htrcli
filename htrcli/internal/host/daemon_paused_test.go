package host_test

import (
	"strings"
	"testing"

	"github.com/u007/htrcli/internal/host"
)

// A browser the user paused must still be named after its relay has dropped,
// so a failed command explains the pause instead of a bare "not connected".
func TestPausedBrowserIsNamedAfterRelayDrops(t *testing.T) {
	d := host.NewDaemon()
	chrome := newProbe(d)
	d.SetConnBrowser(chrome.rc, "chrome")
	d.MarkPaused(chrome.rc)
	d.RemoveConn(chrome.rc)

	_, err := d.EnqueueBrowserCommand(host.Command{Action: "recordingList"}, "chrome")
	if err == nil || !strings.Contains(err.Error(), "paused by the user: chrome") {
		t.Fatalf("want error naming the paused browser, got %v", err)
	}
}

// Identifying again means the browser is back, so the pause must stop being
// reported and commands must route to it.
func TestReidentifyClearsPause(t *testing.T) {
	d := host.NewDaemon()
	first := newProbe(d)
	d.SetConnBrowser(first.rc, "chrome")
	d.MarkPaused(first.rc)
	d.RemoveConn(first.rc)

	second := newProbe(d)
	d.SetConnBrowser(second.rc, "chrome")
	if _, err := d.EnqueueBrowserCommand(host.Command{Action: "recordingList"}, "chrome"); err != nil {
		t.Fatalf("EnqueueBrowserCommand after re-identify: %v", err)
	}

	d.RemoveConn(second.rc)
	_, err := d.EnqueueBrowserCommand(host.Command{Action: "recordingList"}, "chrome")
	if err == nil || strings.Contains(err.Error(), "paused") {
		t.Fatalf("want a plain not-connected error once re-identified, got %v", err)
	}
}

// A relay that never identified has no browser to attribute the pause to, so
// nothing is recorded and the error stays plain.
func TestUnidentifiedPauseIsNotRecorded(t *testing.T) {
	d := host.NewDaemon()
	rc := noopConn(d)
	d.MarkPaused(rc)
	d.RemoveConn(rc)

	_, err := d.EnqueueBackgroundCommand(host.Command{Action: "recordingList"}, "")
	if err == nil || strings.Contains(err.Error(), "paused") {
		t.Fatalf("want a plain no-browser error, got %v", err)
	}
}
