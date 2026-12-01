package commands

import (
	"encoding/json"
	"fmt"

	"github.com/spf13/cobra"
	"github.com/u007/htrcli/internal/cdp"
	"github.com/u007/htrcli/internal/output"
)

var pickCmd = &cobra.Command{
	Annotations: FrameAwareAnnotations(),
	Use:         "pick <selector> <text>",
	Short:       "Choose an option in a combobox (react-select, autocomplete) or <select>",
	Long: `Choose the option matching <text> in a custom combobox or a native <select>.

Custom comboboxes (react-select, async autocompletes): focuses the input,
presses ArrowDown, types <text> with trusted input, waits up to 3s for
role=option entries (preferring the listbox named by aria-controls/aria-owns),
clicks the best match with a trusted mouse click (exact > prefix > contains,
case-insensitive; a tie is an error), then verifies the widget displays it.
On failure the error lists up to 15 available options.

Native <select>: resolves <text> to an option by value or visible text and
selects it, then verifies the selection.

Over --cdp the whole flow runs through the DevTools protocol (trusted input).
On the extension transport the same flow runs in the page as synthetic events.
--frame is CDP-only.

Examples:
  htrcli pick "#country" "Malaysia"
  htrcli pick "#location" "San Francisco, California, United States"
  htrcli --cdp --frame "#grnhse_iframe" pick "#gender" "Decline to self identify"`,
	Args: cobra.ExactArgs(2),
	RunE: func(cmd *cobra.Command, args []string) error {
		if !UseCDP() {
			return runPickExtension(args[0], args[1])
		}
		return runPickCDP(args[0], args[1])
	},
}

// runPickExtension sends the extension's pick action, the same way runInteract
// sends the other interaction verbs.
func runPickExtension(selector, text string) error {
	result, err := executeExtensionCommand("pick", parseSelector(selector), text)
	if err != nil {
		return err
	}
	raw, err := json.Marshal(result.Data)
	if err != nil {
		return fmt.Errorf("pick: decoding result: %w", err)
	}
	var picked struct {
		Selected *string `json:"selected"`
		Mode     *string `json:"mode"`
	}
	if err := json.Unmarshal(raw, &picked); err != nil {
		return fmt.Errorf("pick: decoding result: %w", err)
	}
	if picked.Selected == nil {
		return fmt.Errorf("pick: the extension returned no selected value")
	}
	if picked.Mode == nil || *picked.Mode == "" {
		return fmt.Errorf("pick: the extension returned no mode (reload the extension)")
	}
	if output.JSONOutput {
		// Same flat shape as runPickCDP, so a caller parses one contract on
		// both transports instead of unwrapping a CommandResult by hand.
		output.PrintJSON(map[string]any{
			"success": true, "action": "pick", "selector": selector,
			"text": text, "selected": *picked.Selected, "mode": *picked.Mode,
		})
		return nil
	}
	fmt.Printf("Picked %q in %s (%dms)\n", text, selector, result.Duration)
	return nil
}

func runPickCDP(selector, text string) error {
	sel := parseSelector(selector)
	if err := checkFrameTarget(sel); err != nil {
		return err
	}
	s, targetID, err := cdpSession()
	if err != nil {
		return err
	}
	defer s.Close()

	res, err := cdp.Pick(s, targetID, sel, text)
	if err != nil {
		return err
	}
	if output.JSONOutput {
		output.PrintJSON(map[string]any{
			"success": true, "action": "pick", "selector": selector,
			"text": text, "selected": res.Selected, "mode": res.Mode,
		})
		return nil
	}
	fmt.Printf("Picked %q in %s (cdp)\n", text, selector)
	return nil
}

func init() {
	rootCmd.AddCommand(pickCmd)
}
