package commands

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/u007/htrcli/internal/api"
	"github.com/u007/htrcli/internal/cdp"
	"github.com/u007/htrcli/internal/output"
)

// runFindRefCDP finds an element via CDP, mints a ref for it, and saves it
// to the persistent ref store (~/.htrcli/refs.json). Each ref records the CDP
// target and document it was minted in, so a later wait can prove it is aimed
// at the same page rather than reading another tab's absence as "gone".
func runFindRefCDP(selector string, all bool) error {
	if frameFlag != "" {
		return fmt.Errorf("find --ref cannot be combined with --frame (refs are resolved in the top-level document)")
	}
	sel := parseSelector(selector)
	cssSel := ""
	if sel.Ref != "" {
		// Resolve from the ref store directly.
		rs, err := LoadRefStore()
		if err != nil {
			return err
		}
		backendID, ok := rs.Lookup(sel.Ref)
		if !ok {
			return fmt.Errorf("stale ref: %s is not known in the CDP ref store", sel.Ref)
		}
		if output.JSONOutput {
			output.PrintJSON(map[string]any{"ref": sel.Ref, "backendNodeId": backendID})
			return nil
		}
		fmt.Printf("%s => backendNodeId %d (from store)\n", sel.Ref, backendID)
		return nil
	}
	cssSel = sel.Selector
	if cssSel == "" {
		return fmt.Errorf("find --ref on CDP requires a CSS selector or an @eN ref, got %q", selector)
	}

	s, targetID, err := cdpSession()
	if err != nil {
		return err
	}
	defer s.Close()

	// Record the document each ref is minted in, so `wait --gone` can later tell
	// a removed node from a navigation without guessing.
	document, err := readMainFrameIdentity(s)
	if err != nil {
		return fmt.Errorf("reading the document identity for refs: %w", err)
	}

	rs, err := LoadRefStore()
	if err != nil {
		return err
	}

	if all {
		ids, err := cdp.ResolveRefTargets(s, cssSel)
		if err != nil {
			return fmt.Errorf("resolving ref targets: %w", err)
		}
		refs := make([]string, len(ids))
		for i, id := range ids {
			refs[i] = rs.AllocInDocument(id, document.LoaderID, targetID)
		}
		if err := rs.Save(); err != nil {
			return fmt.Errorf("saving ref store: %w", err)
		}
		if output.JSONOutput {
			output.PrintJSON(map[string]any{"refs": refs, "backendNodeIds": ids})
			return nil
		}
		for _, r := range refs {
			fmt.Println(r)
		}
	} else {
		backendID, err := cdp.ResolveBackendNodeID(s, cssSel)
		if err != nil {
			return fmt.Errorf("resolving backend node: %w", err)
		}
		ref := rs.AllocInDocument(backendID, document.LoaderID, targetID)
		if err := rs.Save(); err != nil {
			return fmt.Errorf("saving ref store: %w", err)
		}
		if output.JSONOutput {
			output.PrintJSON(map[string]any{"ref": ref, "backendNodeId": backendID})
			return nil
		}
		fmt.Println(ref)
	}
	return nil
}

// errUnsupportedCDP guards verbs not yet ported to the CDP transport, so a
// sticky `transport=cdp` config can never silently misroute them to the
// extension daemon (pressing keys or scrolling in the wrong browser).
func errUnsupportedCDP(name string) error {
	return fmt.Errorf("%s is not supported over --cdp yet — run it with --transport ext", name)
}

// errCDPOnly guards CDP-only verbs on the extension transport, so they fail
// loudly instead of being misrouted to the extension daemon.
func errCDPOnly(name string) error {
	return fmt.Errorf("%s is only supported over --cdp", name)
}

// checkFrameTarget rejects selector forms that cannot be scoped to --frame:
// @eN refs live in the top document's ref store, and xy= coordinates are
// top-viewport pixels, so neither can be meaningfully resolved inside a frame.
func checkFrameTarget(sel *api.TargetSelector) error {
	if frameFlag == "" || sel == nil {
		return nil
	}
	if sel.Ref != "" {
		return fmt.Errorf("@eN refs cannot be combined with --frame; use a CSS (or name=/label=/text=…) selector")
	}
	if sel.X != nil || sel.Y != nil {
		return fmt.Errorf("xy= coordinates cannot be combined with --frame; use an element selector")
	}
	return nil
}

// cdpSession opens the target page session for the current --tab/--cdp-port
// and re-applies the emulation stored for that port. CDP emulation overrides
// die with each session, so they are re-applied on every open.
func cdpSession() (*cdp.Session, string, error) {
	targetID := GetTabTarget()
	if err := ensureContextResolved(); err != nil {
		return nil, "", err
	}
	port := GetCDPPort()
	store, err := loadEmulationStore()
	if err != nil {
		return nil, "", err
	}
	// Only this port's entry is decoded, so a bad entry on another port never blocks it.
	e, err := portEmulation(store, port)
	if err != nil {
		return nil, "", err
	}
	// Resolve the target before dialing when --tab is unset: the returned ID is
	// then the target PageSession actually dials, which is what a mint records.
	// Dialing targets[0] from one listing and reporting targets[0] from a second
	// one can disagree if tab order shifts between the two calls, and a ref
	// stamped with the wrong target would make a later wait look at another tab.
	if targetID == "" {
		targets, err := cdp.ListTargets(port)
		if err != nil {
			return nil, "", err
		}
		if len(targets) == 0 {
			return nil, "", errors.New("no page targets open")
		}
		targetID = targets[0].ID
	}
	s, err := cdp.PageSession(port, targetID)
	if err != nil {
		return nil, "", err
	}
	s.SetFrame(frameFlag)
	// A port with no stored entry is the zero Emulation, which sends no CDP calls.
	if err := cdp.ApplyEmulation(s, e); err != nil {
		// intentionally not logged: the apply error is returned to the caller below, and a close failure on a session that already failed adds nothing
		_ = s.Close()
		return nil, "", fmt.Errorf("applying stored emulation for port %d: %w", port, err)
	}
	return s, targetID, nil
}

// runInteractCDP mirrors runInteract over the CDP transport.
func runInteractCDP(action, selector, value string) error {
	return runInteractCDPButton(action, selector, value, "left")
}

// runInteractCDPButton runs one verb over --cdp. button applies to click and
// dblclick (rightclick forces right); other verbs ignore it.
func runInteractCDPButton(action, selector, value, button string) error {
	if err := checkFrameTarget(parseSelector(selector)); err != nil {
		return err
	}
	s, targetID, err := cdpSession()
	if err != nil {
		return err
	}
	defer s.Close()

	switch action {
	case "click", "dblclick", "rightclick":
		if err := cdp.Click(s, targetID, parseSelector(selector), action, button); err != nil {
			return err
		}
	case "pressKey":
		if err := cdp.Press(s, targetID, value); err != nil {
			return err
		}
	case "keyDown":
		if err := cdp.KeyDown(s, targetID, value); err != nil {
			return err
		}
	case "keyUp":
		if err := cdp.KeyUp(s, targetID, value); err != nil {
			return err
		}
	case "mouseDown":
		if err := cdp.MouseDown(s, targetID, parseSelector(selector)); err != nil {
			return err
		}
	case "mouseUp":
		if err := cdp.MouseUp(s, targetID, parseSelector(selector)); err != nil {
			return err
		}
	case "mouseMove":
		if err := cdp.MouseMove(s, targetID, parseSelector(selector)); err != nil {
			return err
		}
	default: // fill, select, check, uncheck, clear, type — DOM verbs
		result, err := cdp.ExecDOM(s, api.Command{
			ID: "1", Action: action, Target: parseSelector(selector), Value: value,
		})
		if err != nil {
			return err
		}
		if !result.Success {
			return fmt.Errorf("%s failed: %s", action, result.Error)
		}
	}
	if output.JSONOutput {
		output.PrintJSON(map[string]any{"success": true, "action": action})
		return nil
	}
	fmt.Printf("%s %s (cdp)\n", strings.Title(action), selector)
	return nil
}

func runDragCDP(s *cdp.Session, targetID, src, dst string, steps, delay int, button string) error {
	srcSel := parseSelector(src)
	dstSel := parseSelector(dst)
	var refs *RefStore
	if srcSel.Ref != "" || dstSel.Ref != "" {
		var err error
		refs, err = LoadRefStore()
		if err != nil {
			return err
		}
	}

	srcEnd, err := resolveDragTargetCDP(refs, srcSel)
	if err != nil {
		return fmt.Errorf("resolve drag source: %w", err)
	}
	dstEnd, err := resolveDragTargetCDP(refs, dstSel)
	if err != nil {
		return fmt.Errorf("resolve drag destination: %w", err)
	}
	return cdp.Drag(s, targetID, srcEnd, dstEnd, steps, delay, button)
}

// resolveDragTargetCDP translates a persistent @eN ref in the command layer
// into the backendNodeId the cdp package drags by. RefStore belongs to
// commands; the cdp package only owns the protocol work. The ref is NOT
// turned into pixels here: the drag resolver scrolls both endpoints first and
// reads their positions afterwards, so a coordinate taken now would be stale
// by the time the other endpoint has been scrolled into view.
func resolveDragTargetCDP(refs *RefStore, sel *api.TargetSelector) (cdp.DragEndpoint, error) {
	if sel == nil || sel.Ref == "" {
		return cdp.DragEndpoint{Sel: sel}, nil
	}
	if refs == nil {
		return cdp.DragEndpoint{}, fmt.Errorf("stale ref %q: CDP ref store was not loaded", sel.Ref)
	}
	backendNodeID, ok := refs.Lookup(sel.Ref)
	if !ok {
		return cdp.DragEndpoint{}, fmt.Errorf("stale ref %q: not found in the CDP ref store", sel.Ref)
	}
	return cdp.DragEndpoint{BackendNodeID: backendNodeID}, nil
}

// runInspectCDP routes inspect verbs (find, getValue, getText, getHTML,
// getAttribute, getPageInfo, ...) through the embedded DOM bundle.
func runInspectCDP(action, selector, attr string) error {
	if err := checkFrameTarget(parseSelector(selector)); err != nil {
		return err
	}
	s, _, err := cdpSession()
	if err != nil {
		return err
	}
	defer s.Close()

	cmd := api.Command{ID: "1", Action: action, Target: parseSelector(selector)}
	if action == "getAttribute" && attr != "" {
		cmd.Options = map[string]any{"attribute": attr}
	}
	result, err := cdp.ExecDOM(s, cmd)
	if err != nil {
		return err
	}
	if !result.Success {
		return fmt.Errorf("%s failed: %s", action, result.Error)
	}
	if output.JSONOutput {
		output.PrintJSON(result)
		return nil
	}
	fmt.Printf("%v\n", result.Data)
	return nil
}

// runSnapshotCDP captures an accessibility snapshot through the embedded DOM
// bundle and renders it with the same pretty printer used by the extension
// transport.
func runSnapshotCDP() error {
	s, _, err := cdpSession()
	if err != nil {
		return err
	}
	defer s.Close()

	result, err := cdp.ExecDOM(s, api.Command{ID: "1", Action: "snapshot"})
	if err != nil {
		return err
	}
	if !result.Success {
		return fmt.Errorf("snapshot failed: %s", result.Error)
	}
	if output.JSONOutput {
		output.PrintJSON(result)
		return nil
	}
	return printSnapshotResult(result)
}

// runEvalCDP runs a user script via CDP Runtime.evaluate.
func runEvalCDP(expression string) error {
	s, _, err := cdpSession()
	if err != nil {
		return err
	}
	defer s.Close()

	raw, err := cdp.Evaluate(s, expression)
	if err != nil {
		return err
	}
	if output.JSONOutput {
		output.PrintJSON(json.RawMessage(raw))
		return nil
	}
	fmt.Printf("%s\n", raw)
	return nil
}

// runScreenshotCDP captures the page via CDP.
func runScreenshotCDP(path string, fullPage bool, annotate []api.TargetSelector) error {
	s, _, err := cdpSession()
	if err != nil {
		return err
	}
	defer s.Close()

	var png []byte
	if len(annotate) > 0 {
		png, err = captureAnnotatedCDP(s, fullPage, annotate)
	} else if fullPage {
		png, err = cdp.ScreenshotFullPage(s)
	} else {
		png, err = cdp.Screenshot(s)
	}
	if err != nil {
		return err
	}

	out := path
	if out == "" {
		out = filepath.Join(os.TempDir(), fmt.Sprintf("screenshot-%d.png", time.Now().UnixMilli()))
	}
	if err := os.WriteFile(out, png, 0644); err != nil {
		return fmt.Errorf("failed to write screenshot: %w", err)
	}
	if output.JSONOutput {
		output.PrintJSON(map[string]string{"screenshot": out})
		return nil
	}
	fmt.Printf("Screenshot saved to %s\n", out)
	return nil
}

// captureAnnotatedCDP draws numbered overlays over the annotate selectors,
// captures the page, then removes the overlays. Removal is deferred from the
// first draw attempt on, so a failed capture never leaves boxes on the user's
// page; a removal failure is joined into the returned error.
func captureAnnotatedCDP(s *cdp.Session, fullPage bool, annotate []api.TargetSelector) (png []byte, err error) {
	boxes, err := cdp.AnnotationBoxes(s, annotate)
	if err != nil {
		return nil, err
	}
	script, err := cdp.AnnotateScript(boxes)
	if err != nil {
		return nil, err
	}
	defer func() {
		if cerr := cdp.ClearAnnotations(s); cerr != nil {
			err = errors.Join(err, cerr)
		}
	}()
	if _, err := cdp.Evaluate(s, script); err != nil {
		return nil, fmt.Errorf("drawing annotation overlay: %w", err)
	}
	if fullPage {
		return cdp.ScreenshotFullPage(s)
	}
	return cdp.Screenshot(s)
}

// scrollDelta maps a scroll direction and pixel count to window.scrollBy offsets.
func scrollDelta(direction string, pixels int) (dx, dy int, err error) {
	switch direction {
	case "up":
		return 0, -pixels, nil
	case "down":
		return 0, pixels, nil
	case "left":
		return -pixels, 0, nil
	case "right":
		return pixels, 0, nil
	}
	return 0, 0, fmt.Errorf("invalid scroll direction %q (expected up, down, left, or right)", direction)
}

// runScrollCDP scrolls the top-level page and reports the position it lands on.
// Not frame-aware, same as the extension transport.
func runScrollCDP(direction string, pixels int) error {
	dx, dy, err := scrollDelta(direction, pixels)
	if err != nil {
		return err
	}
	s, _, err := cdpSession()
	if err != nil {
		return err
	}
	defer s.Close()

	raw, err := cdp.Evaluate(s, fmt.Sprintf(`(() => {
	window.scrollBy({left: %d, top: %d, behavior: "instant"});
	return {x: window.scrollX, y: window.scrollY};
})()`, dx, dy))
	if err != nil {
		return err
	}
	var pos struct {
		X float64 `json:"x"`
		Y float64 `json:"y"`
	}
	if err := json.Unmarshal(raw, &pos); err != nil {
		return fmt.Errorf("decoding scroll position: %w", err)
	}
	if output.JSONOutput {
		output.PrintJSON(map[string]any{"success": true, "direction": direction, "pixels": pixels, "scrollX": pos.X, "scrollY": pos.Y})
		return nil
	}
	fmt.Printf("Scrolled %s %dpx (cdp), now at x=%g y=%g\n", direction, pixels, pos.X, pos.Y)
	return nil
}

// runHistoryCDP moves one entry back (delta -1) or forward (delta +1).
func runHistoryCDP(delta int) error {
	direction := "back"
	if delta > 0 {
		direction = "forward"
	}
	s, _, err := cdpSession()
	if err != nil {
		return err
	}
	defer s.Close()

	if err := cdp.HistoryStep(s, delta, timeout); err != nil {
		return err
	}
	if output.JSONOutput {
		output.PrintJSON(map[string]any{"success": true, "direction": direction})
		return nil
	}
	fmt.Printf("Went %s (cdp)\n", direction)
	return nil
}

// runPrintPDFCDP saves the current page as a PDF via CDP.
func runPrintPDFCDP(outputPath string) error {
	s, _, err := cdpSession()
	if err != nil {
		return err
	}
	defer s.Close()

	pdfBytes, err := cdp.PrintPDF(s)
	if err != nil {
		return err
	}
	if err := os.WriteFile(outputPath, pdfBytes, 0644); err != nil {
		return fmt.Errorf("failed to write PDF: %w", err)
	}
	if output.JSONOutput {
		output.PrintJSON(map[string]any{"success": true, "path": outputPath, "bytes": len(pdfBytes)})
		return nil
	}
	fmt.Printf("PDF saved to %s (%d bytes)\n", outputPath, len(pdfBytes))
	return nil
}

// cdpDialogResult is the --json shape of a dialog handled over CDP.
type cdpDialogResult struct {
	DialogType     string `json:"dialogType"`
	Message        string `json:"message"`
	DefaultPrompt  string `json:"defaultPrompt"`
	ResolvedAction string `json:"resolvedAction"`
	RespondedText  string `json:"respondedText,omitempty"`
}

// answerDialogCDP waits up to timeoutMS for the next JavaScript dialog on s,
// answers it with action, and returns what it was. timeoutMS <= 0 waits
// without a deadline.
func answerDialogCDP(s *cdp.Session, action, text string, timeoutMS int) (cdpDialogResult, error) {
	if err := s.Call("Page.enable", nil, nil); err != nil {
		return cdpDialogResult{}, fmt.Errorf("Page.enable: %w", err)
	}
	deadline := cdpEventsDeadline(timeoutMS)
	var opening struct {
		Type          string `json:"type"`
		Message       string `json:"message"`
		DefaultPrompt string `json:"defaultPrompt"`
	}
	for {
		name, params, err := s.NextEvent(deadline)
		if errors.Is(err, cdp.ErrEventDeadline) {
			return cdpDialogResult{}, fmt.Errorf("no JavaScript dialog opened within %dms over --cdp (start `dialog handle --cdp` in the background before the action that opens the dialog)", timeoutMS)
		}
		if err != nil {
			return cdpDialogResult{}, err
		}
		if name == "Page.javascriptDialogOpening" {
			if err := json.Unmarshal(params, &opening); err != nil {
				return cdpDialogResult{}, fmt.Errorf("decoding Page.javascriptDialogOpening: %w", err)
			}
			break
		}
	}

	answer := map[string]any{"accept": action != "dismiss"}
	if action == "respond" {
		answer["promptText"] = text
	}
	if err := s.Call("Page.handleJavaScriptDialog", answer, nil); err != nil {
		return cdpDialogResult{}, fmt.Errorf("answering dialog: %w", err)
	}

	result := cdpDialogResult{
		DialogType:     opening.Type,
		Message:        opening.Message,
		DefaultPrompt:  opening.DefaultPrompt,
		ResolvedAction: action,
	}
	if action == "respond" {
		result.RespondedText = text
	}
	return result, nil
}

// runDialogHandleCDP waits up to timeoutMS for the next JavaScript dialog,
// answers it with action, and reports what it was. Over CDP there is no daemon
// to arm a policy in, so this is a foreground waiter: start it in the background
// before the action that opens the dialog. timeoutMS <= 0 waits without a deadline.
func runDialogHandleCDP(action, text string, timeoutMS int) error {
	s, _, err := cdpSession()
	if err != nil {
		return err
	}
	defer s.Close()

	result, err := answerDialogCDP(s, action, text, timeoutMS)
	if err != nil {
		return err
	}
	if output.JSONOutput {
		output.PrintJSON(result)
		return nil
	}
	line := fmt.Sprintf("%s %q", result.DialogType, result.Message)
	if result.DefaultPrompt != "" {
		line += fmt.Sprintf(" (default %q)", result.DefaultPrompt)
	}
	line += " → " + action
	if action == "respond" {
		line += fmt.Sprintf(" %q", text)
	}
	fmt.Println(line + " (cdp)")
	return nil
}

// runOpenCDP navigates the page via CDP.
func runOpenCDP(url string) error {
	s, _, err := cdpSession()
	if err != nil {
		return err
	}
	defer s.Close()

	if err := cdp.Navigate(s, url, timeout); err != nil {
		return err
	}
	if output.JSONOutput {
		output.PrintJSON(map[string]any{"success": true, "url": url})
		return nil
	}
	fmt.Printf("Navigated to %s (cdp)\n", url)
	return nil
}

// runReloadCDP mirrors runReload over the CDP transport.
func runReloadCDP() error {
	s, _, err := cdpSession()
	if err != nil {
		return err
	}
	defer s.Close()

	if err := cdp.Reload(s, timeout); err != nil {
		return err
	}
	if output.JSONOutput {
		output.PrintJSON(map[string]any{"success": true})
		return nil
	}
	fmt.Println("Reloaded (cdp)")
	return nil
}

// runTabsListCDP lists CDP page targets (no Active column — CDP has no
// reliable notion of "active").
func runTabsListCDP() error {
	if err := ensureContextResolved(); err != nil {
		return err
	}
	targets, err := cdp.ListTargets(GetCDPPort())
	if err != nil {
		return err
	}
	if output.JSONOutput {
		output.PrintJSON(targets)
		return nil
	}
	if len(targets) == 0 {
		fmt.Println("No tabs connected")
		return nil
	}
	table := output.NewTable("ID", "Title", "URL")
	for _, t := range targets {
		title := t.Title
		if len(title) > 40 {
			title = title[:37] + "..."
		}
		url := t.URL
		if len(url) > 40 {
			url = url[:37] + "..."
		}
		table.AddRow(t.ID, title, url)
	}
	fmt.Print(table)
	return nil
}
