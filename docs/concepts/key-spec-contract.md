---
type: Concept
title: Key-spec contract — one grammar for `press`/`keydown`/`keyup` on both transports
description: Shared key-spec grammar for press/keydown/keyup on both transports. The extension holds modifiers across commands and sends macOS editing commands; --cdp sends one event pair.
resource: src/utils/keyMap.ts; src/utils/heldInput.ts; src/utils/macEditingCommands.ts; src/background/cdpInput.ts; src/background/index.ts; src/contentScript/commandExecutor.ts; htrcli/internal/cdp/input.go; scripts/check-cdp-bundle.ts
tags: [keyboard, input, press, cdp, extension, contract, macos]
timestamp: 2026-12-03T05:18:31Z
status: active
---

# Key-spec contract

The `press` verb, `keydown`/`keyup`, and the extension's `pressKey` action take one string that names a modifier combo plus a key: `"Enter"`, `"a"`, `"Ctrl+a"`, `"Ctrl+Shift+a"`, `"Meta+z"`, `"F5"`, `"+"`, `"Ctrl++"`.

Two things are shared, and one is not:

- **The grammar and the descriptors are shared.** `src/utils/keyMap.ts` (`resolveKey`, `resolveKeySpec`) on the extension and `parseKey`/`keyParams` in `htrcli/internal/cdp/input.go` accept the same strings and produce the same key, code, VK and text.
- **The event sequence is not shared.** The extension emits the Playwright sequence described under "Held modifiers" below. `--cdp` emits the older single event pair. See "Three input paths".

## Grammar

- Split on `+`. The last segment is the key, the preceding segments are modifiers.
- **`+` is both separator and key.** A bare `"+"` is the plus key; `"Ctrl++"` is Ctrl held with it. A lone trailing `"+"` after a modifier (`"Ctrl+"`) names no key and stays an error.
- Whitespace around any segment is trimmed (`"Ctrl + a"` works).
- Modifier aliases are case-insensitive: `Ctrl`/`Control`; `Alt`/`Option`; `Meta`/`Cmd`/`Command`; `Shift`.
- A bare modifier (`"Ctrl"`, `"Cmd"`, `"Shift"`) resolves as a key so `keydown`/`keyup` can hold it.
- An unknown multi-character name (`"Ener"`) is an error, never a dispatched key: the caller gets a clear failure instead of exit 0 with garbage input.

## Shift semantics

- `Ctrl+Shift+a` produces key `"A"`, not `"a"`; the Shift transform applies regardless of any other modifier.
- `Shift+1` is `"!"`, `Shift+-` is `"_"`: digits and punctuation map through the shifted-character table, because `toUpperCase` on a digit is a no-op.
- A character that only exists with Shift (`"A"`, `"!"`) derives the Shift bit when the spec supplied no modifier, so `key` and `shiftKey` agree instead of claiming a shifted character with `shiftKey: false`.
- Text follows the modifiers held when each key event fires, as Playwright does. Shift changes the key and its text (`a` becomes `A`, `1` becomes `!`). Control, Alt or Meta held, with or without Shift, drops the text of a single-character key and keeps the key. So `Ctrl+a` sends key `a` with no text, and so does `press a` after `keydown Control`, because the held Control sets the modifier bit on that event. `keydown Shift` then `press a` sends key `A` with text `A`. The spec's own modifiers and modifiers held by an earlier `keydown` follow the same rule (`applyHeldModifiers` in `src/utils/keyMap.ts`).
- Named keys keep their text: **`Ctrl+Enter` still sends `"\r"`** on both transports, matching Go's `keyParams`, where only single characters are `printable`.
- `Enter` is `key: "Enter"`, `code: "Enter"`, VK 13, `text: "\r"`; letters use `KeyX` with a shift-less VK; digits use `DigitN`; symbols map to their physical US-QWERTY code.

## Three input paths

- **Extension trusted input (Chrome).** `src/background/cdpInput.ts` sends `Input.dispatchKeyEvent` through the shared debugger attach. It keeps one `HeldInput` per tab (`heldByTab`), so held modifiers persist across commands. `forgetHeldInput`, called from `src/background/index.ts` when a tab is removed, drops the tab's held keys and buttons. This is the only path that sends macOS `commands`.
- **Extension synthetic input (Firefox and the fallback).** `src/contentScript/commandExecutor.ts` dispatches `KeyboardEvent`s with the modifier flags set. It keeps one `held` per page. It sends no `commands`. On Firefox, synthetic events never trigger copy/paste or default browser actions.
- **htrcli `--cdp`.** `Press`, `KeyDown` and `KeyUp` in `htrcli/internal/cdp/input.go` call `Input.dispatchKeyEvent` directly. `Press` sends one keyDown and one keyUp, and `KeyDown`/`KeyUp` send one event each. The combined modifiers are one bitmask on that event. There are no modifier key events, no held state across CLI runs, and no `commands`. This file was not changed by the Playwright-model change.

## Held modifiers (extension)

The extension follows Playwright's `Keyboard` class. The planner is `HeldInput` in `src/utils/heldInput.ts`.

- `keyDown(spec)` holds each modifier in the spec that is not already held, in the order Shift, Control, Alt, Meta, each as its own keyDown. Then it sends the key's keyDown. A bare modifier spec (`"Shift"`) holds only that modifier.
- `keyUp(spec)` sends the key's keyUp, then releases the spec's modifiers that are still held, in reverse order.
- `press(spec)` sends keyDown and keyUp for the key. Then it releases, in reverse order, only the modifiers this press added. A modifier held by an earlier `keydown` stays held.
- Each event's `modifiers` bitmask is the set held when that event fires. A keyDown carries its own modifier. A modifier's keyUp is computed after that modifier is released, so the Control keyUp reports `ctrlKey: false`.
- For `press("Control+Shift+Alt+Meta+a")` the order is: keyDown Shift, Control, Alt, Meta; keyDown `A` (Shift is in the combo, so the key reads `"A"`); keyUp `A`; keyUp Meta, Alt, Control, Shift.
- The planned steps run on a copy of the tab's held state. The copy replaces `heldByTab` only after `runWithDebugger` has sent every step (`heldByTab.set` after the send in `dispatchCdpKeyDown`, `dispatchCdpKeyUp` and `dispatchCdpKey` in `src/background/cdpInput.ts`). A press or keydown that fails to attach therefore keeps the old held state.
- Known limit: held state lives in the extension, so it persists across extension-transport commands. A separate `--cdp` CLI run starts with nothing held.
- Browser-UI shortcuts (Cmd+T, Cmd+W, Ctrl+Tab) do not reach the browser through CDP.

## macOS editing commands

- `src/utils/macEditingCommands.ts` is copied from Playwright's `macEditingCommands.js` (Apache-2.0). It maps modifier names in the order Shift, Control, Alt, Meta, plus the physical key code, to Chromium editing commands. For example `Meta+KeyC` maps to `copy`.
- `HeldInput` attaches these commands to **keyDown events only**, drops entries starting with `insert`, and removes the trailing `:` (as Playwright does).
- `cdpInput.ts` sends `commands` only when `isMacPlatform()` is true (`navigator.platform` starts with `Mac`) and the list is non-empty. Chromium runs Cmd+C/V/X/A/Z only when the event carries them. Other platforms send no `commands`.
- Tests: `src/utils/heldInput.test.ts` — "attaches macOS editing commands to keyDown only" and "skips insert commands from the editing table".

## Descriptor table

Both implementations model the US QWERTY layout: named keys (`Enter`, `Tab`, `Escape`, `Backspace`, `Delete`, arrows, `Home`, `End`, `PageUp`/`PageDown`, `F1`–`F12`, bare modifiers), letters, digits, unshifted symbols, and shifted symbols (which share the base key's code and VK). `resolveKey` on its own only accepts named keys and single printable ASCII characters; combos go through `resolveKeySpec`.

## Keeping them in sync

- **Bundle rebuild rule.** The `--cdp` DOM bundle is built from `src/cdpBundle/index.ts`, which imports `src/contentScript/commandExecutor.ts`, and that file imports `src/utils/heldInput.ts` and `src/utils/mouseButtons.ts`. The output is committed as `htrcli/internal/cdp/bundle/htrcli-dom.js` (`//go:embed`). **Any change under `src/utils` or `src/contentScript` needs `bun run cdp-bundle:build`** before commit. Do not edit the bundle by hand. `bun run build` runs `cdp-bundle:build`, so a normal build refreshes it.
- `bun run cdp-bundle:check` rebuilds into a temp dir and byte-compares against the committed file. Run it whenever key handling, held state or mouse-button code changes. It covers only the embedded bundle, not `src/background/cdpInput.ts`, `src/background/index.ts` or the `--cdp` Go verbs.
- The mouse-button contract (`docs/concepts/mouse-button-contract.md`) links back to this rule.

## Tests

- `src/utils/keyMap.test.ts` — descriptor table, `+` handling, whitespace trimming, aliases, Shift+digit/symbol, named keys in combos, F1–F12, bare modifiers, unknown key/modifier rejection, and Shift derivation for `"A"`/`"!"`.
- `src/utils/heldInput.test.ts` — the four-modifier press order and reverse release; a `keyDown Shift` that stays held while a later press releases only its own modifiers; `keyUp` of a combo; the `Ctrl` alias held under its canonical name; macOS commands on keyDown only; skipping insert commands.
- `src/background/cdpInput.test.ts` — "pressKey Control+a holds Control around the key and inserts no text", "a held Control stops the text of a later pressKey, so Chrome runs the shortcut", "pressKey Enter dispatches keyDown with text '\r' then keyUp", "keyDown Shift stays held for a later pressKey on the same tab", "pressKey with four modifiers sets all four CDP modifier bits on the key", and "dispatches keyDown and keyUp with the expected CDP payloads".
- `src/contentScript/commandExecutor.test.ts` — "dispatches keyDown and keyUp with the resolved key payload" and "carries the modifier flags of a combo into the synthetic key events". Both now assert the planned sequence.
- `htrcli/internal/cdp/input_test.go` — `TestPressEnterKeyParams`, `TestPressCarriesKeyCodeAndSuppressesShortcutText`, `TestKeyDownAndKeyUpUseExactCDPPayloads`, `TestKeyParamsDerivesShiftForShiftedCharacters`, `TestParseKeyAcceptsModifierAliases`, `TestParseKeyAcceptsPlusKey`, `TestKeyInputRejectsInvalidSpecs`.

## Validation status

Batch gates passed: `bun test` (664 pass), `go test ./...`, `biome check`, the Chrome, Firefox and htrcli builds. **Not verified live in a browser.** The installed extension and the htrcli binary must be reloaded before a live check. The macOS editing commands in particular have only unit-level evidence.
