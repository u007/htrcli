---
type: Concept
title: Mouse-button contract — five button names, --cdp left only
description: Mouse buttons for click, mousedown, mouseup and drag accept left, middle, right, back, forward; mousemove reports held buttons; how each transport sends them; --cdp is left-only.
resource: src/utils/mouseButtons.ts; src/utils/heldInput.ts; src/background/cdpInput.ts; src/contentScript/clickSequence.ts; src/contentScript/commandExecutor.ts; htrcli/internal/commands/interact.go
tags: [mouse, input, click, button, drag, cdp, extension, contract]
timestamp: 2026-12-03T06:19:41Z
status: active
---

# Mouse-button contract

The `click`, `mousedown`, `mouseup` and `drag` actions take an optional button name. `mousemove` takes none, but it reports the buttons already held. This doc fixes which names are legal and what each transport sends for them. Keyboard input is in [key-spec contract](key-spec-contract.md).

## Accepted names

Five names. `left`, `middle` and `right` are the set Playwright's `page.mouse` accepts. `back` and `forward` are the browser's side buttons, which Playwright does not expose. The table is `src/utils/mouseButtons.ts`.

| name | DOM `MouseEvent.button` | `buttons` bit |
|---|---|---|
| `left` | 0 | 1 |
| `middle` | 1 | 4 |
| `right` | 2 | 2 |
| `back` | 3 | 8 |
| `forward` | 4 | 16 |

The CDP `Input.dispatchMouseEvent` button names are the same strings. The DOM index and the `buttons` bit are different numbers. Middle is index 1 but bit 4, and right is index 2 but bit 2. Chrome's `Input.dispatchMouseEvent` and the DOM both use the bit order for `buttons`.

- **Unknown names are refused.** A name outside the table throws `unknown button "<name>" (use left, middle, right, back or forward)`. It never falls back to a left click.
- **Back and forward do not navigate through synthetic events.** Synthetic events fire `auxclick` for them, but they cannot trigger the browser's history navigation. History navigation is therefore trusted-input only. Not verified live.

## Where the button is set

- **htrcli.** `--button left|middle|right|back|forward` on `click`, `mousedown`, `mouseup` and `drag`, default `left`. `validateMouseButton` in `htrcli/internal/commands/interact.go` rejects an unknown value before anything is sent. Otherwise the value is sent as `options.button`.
- **Raw command.** The same `options.button` field on the `click`, `mousedown`, `mouseup` and `drag` actions.
- `mousemove` has no button option. It reports whatever is held (see below).
- `rightclick` and `dblclick` keep their fixed buttons (right, and left with click count 2), as Playwright does. A `button` option on them is ignored by the Chrome trusted path.

## What each transport sends

- **Extension, Chrome trusted input.** `src/background/cdpInput.ts` reads `options.button` for `click`, `mouseDown`, `mouseUp` and `drag`, defaulting to left. It sends `button` as the name and `buttons` as the held bitmask. The held buttons are kept per tab in `HeldInput`, so a `mouseDown middle` keeps the button down until a later `mouseUp`.
  - `mouseMove` (`dispatchCdpMouseMove`) sends `button` set to the last pressed button's name, or `none` when no button was pressed since the last release. `buttons` is the held mask and `modifiers` is the held modifier mask.
  - `drag` (`dispatchCdpDrag`) takes `options.button` and validates it with `resolveMouseButton`. It presses that button, moves and releases it. `buttons` includes any other held buttons. The drag then releases its own button from held state.
- **Extension, synthetic input (Firefox and fallback).** `src/contentScript/commandExecutor.ts` dispatches `pointerdown`, `mousedown`, `pointerup` and `mouseup` with `button` set to the DOM index and `buttons` set to the page's held bitmask. The held state is one `HeldInput` per page.
  - `dispatchMoveEvents` sends `button` as the DOM index of the last pressed button, or 0 when none was pressed, and `buttons` as the held mask. This applies to coordinate and element mousemove and to every drag step.
  - `handleDrag` takes the button, presses and releases it with `dispatchButtonEvents`, and validates it before waiting on the endpoints.
- **Non-left synthetic clicks end with `auxclick`, not `click`.** `src/contentScript/clickSequence.ts` picks `click` for left and `auxclick` for any other button, as browsers do. A middle click therefore produces `mousedown`, `mouseup` and `auxclick`, with no `click`.
- **htrcli `--cdp`.** Left only, for `click`, `mousedown`, `mouseup` and `drag`. Any other `--button` value fails with `errUnsupportedCDP` and sends nothing. Left still works. The `--cdp` mouse path is Go code in `htrcli/internal/cdp/`, not the extension.

## Tests

- `src/utils/mouseButtons.test.ts` — maps the five names to their DOM index and buttons bit; accepts back and forward; rejects `side` and prototype keys instead of clicking left.
- `src/utils/heldInput.test.ts` — "tracks pressed buttons as a bitmask until released"; "a press sets the last pressed button, and any release clears it"; "clone keeps the held buttons and the last pressed button".
- `src/background/cdpInput.test.ts` — "click with button middle presses the middle button with its buttons bit"; "click with button back presses the back button with its buttons bit"; "mouseDown middle keeps the button held until a later mouseUp"; "mouseMove reports the button last pressed and the buttons held, then none after release"; "drag presses and releases its own button and leaves other held buttons down"; "click with an unknown button rejects before any CDP event".
- `src/contentScript/commandExecutor.test.ts` — "middle click dispatches auxclick with button 1 and no click"; "mouseMove reports the held middle button, and none once it is released"; "drag with button middle presses, moves and releases the middle button".
- `htrcli/internal/commands/mouse_button_test.go` — `TestRunMouseInteractSendsButtonOption`; `TestRunMouseInteractRejectsUnknownButtonBeforeSending` (the unknown name it sends is `side`); `TestRunMouseInteractCDPRejectsNonLeftButton`; `TestDragSendsButtonOption`; `TestDragRejectsUnknownButtonBeforeSending`; `TestDragCDPRejectsNonLeftButton`.

## Known limits

- **`--cdp` is left-only.** See "What each transport sends". Going beyond left needs the extension transport.
- **Firefox is not live-tested for held-button move and drag.** The synthetic path is covered by `commandExecutor.test.ts` only.
- **Native HTML5 drag-and-drop is not synthesized.** `drag` dispatches pointer and mouse events. It does not fire `dragstart`, `dragover` or `drop` with a `DataTransfer`. A page that only listens for those does not see the drag. Use `eval` with `DataTransfer` for that case.
- **Rebuild the bundle when this code changes.** `src/utils/mouseButtons.ts` is imported by `commandExecutor.ts`, which is in the `--cdp` DOM bundle. Run `bun run cdp-bundle:build` (or `bun run build`) and `bun run cdp-bundle:check`. The rule is stated in [key-spec contract](key-spec-contract.md#keeping-them-in-sync).
- **Chrome live check is PENDING an extension reload, not verified.** The unit tests (`bun test`, 676 pass) and Go tests (`go test ./...`, pass) are the only evidence for held-button move and drag. A live Chrome probe ran against the old build, because the unpacked extension had not been reloaded. It showed the old behaviour: move with middle held reported `buttons` 0, and middle drag reported `button` 0 with `buttons` 1. That result says nothing about the new code. Reload the installed extension and the htrcli binary, then repeat the probe. History navigation with `back` and `forward` also has no live evidence.
