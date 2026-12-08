---
type: Concept
title: Mouse-button contract — five button names, --cdp mousedown/mouseup left only
description: Mouse buttons for click, dblclick, mousedown, mouseup and drag accept left, middle, right, back, forward; mousemove reports held buttons; how each transport sends them; --cdp refuses non-left mousedown and mouseup.
resource: src/utils/mouseButtons.ts; src/utils/heldInput.ts; src/background/cdpInput.ts; src/contentScript/clickSequence.ts; src/contentScript/commandExecutor.ts; htrcli/internal/commands/interact.go
tags: [mouse, input, click, button, drag, cdp, extension, contract]
timestamp: 2026-12-07T04:42:59Z
status: active
---

# Mouse-button contract

The `click`, `dblclick`, `mousedown`, `mouseup` and `drag` actions take an optional button name. `mousemove` takes none, but it reports the buttons already held. This doc fixes which names are legal and what each transport sends for them. Keyboard input is in [key-spec contract](key-spec-contract.md).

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
- **Back and forward do not navigate through synthetic events.** Synthetic events fire `auxclick` for them, but they cannot trigger the browser's history navigation. History navigation is therefore trusted-input only. Chrome back and forward navigation was verified live on 2026-12-03 through the extension transport: `mousedown`/`mouseup --button back` navigated back in history, and `--button forward` navigated forward.

## Where the button is set

- **htrcli.** `--button left|middle|right|back|forward` on `click`, `dblclick`, `mousedown`, `mouseup` and `drag`, default `left`. `validateMouseButton` in `htrcli/internal/commands/interact.go` rejects an unknown value before anything is sent. Otherwise the value is sent as `options.button`.
- **Raw command.** The same `options.button` field on the `click`, `mousedown`, `mouseup` and `drag` actions.
- `mousemove` has no button option. It reports whatever is held (see below).
- `rightclick` always presses right. `click` and `dblclick` take the `button` option, and `dblclick` presses it with click count 2, as Playwright does.

## What each transport sends

- **Extension, Chrome trusted input.** `src/background/cdpInput.ts` reads `options.button` for `click`, `dblclick`, `mouseDown`, `mouseUp` and `drag`, defaulting to left. It sends `button` as the name and `buttons` as the held bitmask. Before any trusted event, `ensureTabActive` activates the tab only when it is inactive, and restores the window only when it is minimized, because Chrome drops trusted presses while the window is hidden. It leaves an unfocused but visible window alone, since a covered window still takes presses. The held buttons are kept per tab in `HeldInput`, so a `mouseDown middle` keeps the button down until a later `mouseUp`.
  - `mouseMove` (`dispatchCdpMouseMove`) sends `button` set to the last pressed button's name, or `none` when no button was pressed since the last release. `buttons` is the held mask and `modifiers` is the held modifier mask.
  - `drag` (`dispatchCdpDrag`) takes `options.button` and validates it with `resolveMouseButton`. It presses that button, moves and releases it. `buttons` includes any other held buttons. The drag then releases its own button from held state.
- **Extension, synthetic input (Firefox and fallback).** `src/contentScript/commandExecutor.ts` dispatches `pointerdown`, `mousedown`, `pointerup` and `mouseup` with `button` set to the DOM index and `buttons` set to the page's held bitmask. The held state is one `HeldInput` per page.
  - `dispatchMoveEvents` sends `pointermove` with `button` -1 and `mousemove` with `button` 0, matching a trusted Chrome move. Both carry the held mask in `buttons`, which is 0 when nothing is held. This applies to coordinate and element mousemove and to every drag step.
  - `handleDrag` takes the button, presses and releases it with `dispatchButtonEvents`, and validates it before waiting on the endpoints.
- **Synthetic clicks end with `click` for left and `auxclick` for other buttons, as browsers do.** `src/contentScript/clickSequence.ts` picks the name for a click. A `mousedown` then `mouseup` pair does the same in `releaseSynthetic` (`src/contentScript/commandExecutor.ts`), which fires the event at the nearest inclusive ancestor of the release element that contains the press element (the UI Events click target). A release on the pressed element, or on its child, therefore clicks the pressed element. A release on a sibling clicks their common parent. A press that left the document fires nothing. A middle click produces `mousedown`, `mouseup` and `auxclick`, with no `click`. Firefox resolved its report of a missing common-ancestor click as WORKSFORME in 2022 (bugzilla 1229143), so it follows the same rule; a live check on Firefox is still open in TODO.
- **htrcli `--cdp`.** `click`, `dblclick` and `drag` take all five names; `interact.go` passes `button` to `cdp.Click` or `cdp.Drag`, which map it to the buttons bit. `rightclick` forces right. `mousedown` and `mouseup` accept left only and fail with `errUnsupportedCDP` otherwise, because each `--cdp` run starts with nothing held, so a press cannot be carried to a later release. The `--cdp` mouse path is Go code in `htrcli/internal/cdp/`, not the extension.

## Tests

- `src/utils/mouseButtons.test.ts` — maps the five names to their DOM index and buttons bit; accepts back and forward; rejects `side` and prototype keys instead of clicking left.
- `src/utils/heldInput.test.ts` — "tracks pressed buttons as a bitmask until released"; "a press sets the last pressed button, and any release clears it"; "clone keeps the held buttons and the last pressed button".
- `src/background/cdpInput.test.ts` — "click with button middle presses the middle button with its buttons bit"; "click with button back presses the back button with its buttons bit"; "mouseDown middle keeps the button held until a later mouseUp"; "mouseMove reports the button last pressed and the buttons held, then none after release"; "drag presses and releases its own button and leaves other held buttons down"; "click with an unknown button rejects before any CDP event"; "dblclick with button middle presses the middle button twice, clickCount 2". `src/background/cdpInput.focus.test.ts` — `ensureTabActive` activates a hidden tab, leaves an unfocused window alone, and restores a minimized one.
- `src/contentScript/commandExecutor.test.ts` — "middle click dispatches auxclick with button 1 and no click"; "mouseDown then mouseUp on one element clicks for left and auxclicks for middle"; "mouseUp on a sibling clicks their common parent, not either sibling"; "mouseUp on a child of the pressed element clicks the pressed element"; "mouseMove reports the held middle button, and none once it is released"; "drag with button middle presses, moves and releases the middle button".
- `htrcli/internal/commands/mouse_button_test.go` — `TestRunMouseInteractSendsButtonOption`; `TestRunMouseInteractRejectsUnknownButtonBeforeSending` (the unknown name it sends is `side`); `TestRunMouseInteractCDPRejectsNonLeftButton`; `TestDragSendsButtonOption`; `TestDragRejectsUnknownButtonBeforeSending`. `htrcli/internal/cdp/mouse_buttons_test.go` — `TestClickMiddleSendsMiddleButtonBit`; `TestRightclickForcesRightEvenWhenButtonIsLeft`; `TestClickRejectsUnknownButtonBeforeDispatch`; `TestDragMiddleHoldsMiddleAndReleasesIt`; `TestDragRejectsUnknownButtonBeforeDispatch`.

## Known limits

- **`--cdp` mousedown and mouseup are left-only.** See "What each transport sends". Holding a non-left button across CLI runs needs the extension transport.
- **Window focus live-verified on Chrome 2026-12-08.** With the fixture window minimized, a trusted `click` landed (`mousedown`, `mouseup` and `click` all `isTrusted`) and the window came back un-minimized. Branch coverage is in `cdpInput.focus.test.ts`.
- **Firefox synthetic path has no auxclick or navigation for back and forward.** `mousedown`/`mouseup --button back|forward` report DOM button 3/4 and buttons bits 8/16, but fire no `auxclick` and do not navigate. Held-middle move, middle drag and middle click match Chrome (live-verified 2026-12-08 on the updated Firefox).
- **Native HTML5 drag-and-drop is not synthesized.** `drag` dispatches pointer and mouse events. It does not fire `dragstart`, `dragover` or `drop` with a `DataTransfer`. A page that only listens for those does not see the drag. Use `eval` with `DataTransfer` for that case.
- **Rebuild the bundle when this code changes.** `src/utils/mouseButtons.ts` is imported by `commandExecutor.ts`, which is in the `--cdp` DOM bundle. Run `bun run cdp-bundle:build` (or `bun run build`) and `bun run cdp-bundle:check`. The rule is stated in [key-spec contract](key-spec-contract.md#keeping-them-in-sync).
- **Chrome live check verified 2026-12-07 on the extension transport, after the extension reload.**
  - `mousemove` with middle held reports `button` 0 (trusted CDP move) and `buttons` 4. After `mouseup` it reports `buttons` 0.
  - `drag --button middle` logs mousedown `button` 1 `buttons` 4, moves with `buttons` 4, and mouseup `button` 1 `buttons` 0.
  - A left drag still logs mousedown `button` 0 `buttons` 1.
  - Firefox, live 2026-12-08 on the synthetic path: `mousemove` with middle held reports `buttons` 4 and 0 after `mouseup`; middle `drag` logs mousedown `button` 1 `buttons` 4, moves `buttons` 4, mouseup `button` 1 `buttons` 0; middle `click` logs mousedown, mouseup and `auxclick` with no `click`.
  - Not verified live: `--cdp` with non-left buttons (Go tests against a fake CDP only). History navigation with `back` and `forward` was verified live in Chrome on 2026-12-03 through the extension transport (not `--cdp`), but it needs trusted input, so the synthetic Firefox path cannot trigger it.
