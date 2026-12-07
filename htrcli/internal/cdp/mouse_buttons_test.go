package cdp

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/gorilla/websocket"
	"github.com/u007/htrcli/internal/api"
)

func TestClickMiddleSendsMiddleButtonBit(t *testing.T) {
	var methods []string
	var mouse []map[string]any
	url := clickFakeMouse(t, &methods, &mouse)
	s, err := Dial(url)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	defer s.Close()

	if err := Click(s, "T1", &api.TargetSelector{Selector: "#go"}, "click", "middle"); err != nil {
		t.Fatalf("click middle: %v", err)
	}
	if len(mouse) != 2 {
		t.Fatalf("mouse events = %d, want press and release", len(mouse))
	}
	for _, params := range mouse {
		if params["button"] != "middle" || params["buttons"] != float64(4) {
			t.Errorf("event %v: want button middle buttons 4", params)
		}
	}
}

func TestRightclickForcesRightEvenWhenButtonIsLeft(t *testing.T) {
	var methods []string
	var mouse []map[string]any
	url := clickFakeMouse(t, &methods, &mouse)
	s, err := Dial(url)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	defer s.Close()

	if err := Click(s, "T1", &api.TargetSelector{Selector: "#go"}, "rightclick", "left"); err != nil {
		t.Fatalf("rightclick: %v", err)
	}
	if mouse[0]["button"] != "right" || mouse[0]["buttons"] != float64(2) {
		t.Errorf("rightclick press = %v, want button right buttons 2", mouse[0])
	}
}

func TestClickRejectsUnknownButtonBeforeDispatch(t *testing.T) {
	var methods []string
	var mouse []map[string]any
	url := clickFakeMouse(t, &methods, &mouse)
	s, err := Dial(url)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	defer s.Close()

	err = Click(s, "T1", &api.TargetSelector{Selector: "#go"}, "click", "side")
	if err == nil || !strings.Contains(err.Error(), `unknown mouse button "side"`) {
		t.Fatalf("want unknown button error, got %v", err)
	}
	if len(mouse) != 0 {
		t.Errorf("dispatched %d mouse events for an unknown button, want 0", len(mouse))
	}
}

func TestDragMiddleHoldsMiddleAndReleasesIt(t *testing.T) {
	var calls []map[string]any
	url := fakeCDP(t, func(m fakeMsg, conn *websocket.Conn) {
		if m.Method == "Input.dispatchMouseEvent" {
			var params map[string]any
			if err := json.Unmarshal(m.Params, &params); err != nil {
				t.Errorf("decode drag params: %v", err)
			}
			calls = append(calls, params)
		}
		conn.WriteJSON(map[string]any{"id": m.ID, "result": map[string]any{}})
	})
	s, _ := Dial(url)
	defer s.Close()

	src := DragEndpoint{Sel: coordinateSelector(10, 20)}
	dst := DragEndpoint{Sel: coordinateSelector(30, 40)}
	if err := Drag(s, "T1", src, dst, 2, 0, "middle"); err != nil {
		t.Fatalf("drag middle: %v", err)
	}
	if len(calls) != 4 {
		t.Fatalf("events = %d, want press, two moves, release", len(calls))
	}
	want := []struct {
		typ     string
		buttons float64
	}{
		{"mousePressed", 4}, {"mouseMoved", 4}, {"mouseMoved", 4}, {"mouseReleased", 0},
	}
	for i, w := range want {
		if calls[i]["type"] != w.typ || calls[i]["button"] != "middle" || calls[i]["buttons"] != w.buttons {
			t.Errorf("event %d = %v, want %s button middle buttons %v", i, calls[i], w.typ, w.buttons)
		}
	}
}

func TestDragRejectsUnknownButtonBeforeDispatch(t *testing.T) {
	var calls int
	url := fakeCDP(t, func(m fakeMsg, conn *websocket.Conn) {
		if m.Method == "Input.dispatchMouseEvent" {
			calls++
		}
		conn.WriteJSON(map[string]any{"id": m.ID, "result": map[string]any{}})
	})
	s, _ := Dial(url)
	defer s.Close()

	src := DragEndpoint{Sel: coordinateSelector(10, 20)}
	dst := DragEndpoint{Sel: coordinateSelector(30, 40)}
	err := Drag(s, "T1", src, dst, 2, 0, "side")
	if err == nil || !strings.Contains(err.Error(), `unknown mouse button "side"`) {
		t.Fatalf("want unknown button error, got %v", err)
	}
	if calls != 0 {
		t.Errorf("dispatched %d mouse events for an unknown button, want 0", calls)
	}
}
