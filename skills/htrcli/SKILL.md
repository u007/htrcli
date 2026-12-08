---
name: htrcli
description: If the agent has a `browser_run` or `browser` tool, use those instead; this skill is for shells without browser tools (the TUI) and for recording, network mocking, contexts and raw commands. HTR NControl CLI (htrcli) usage guide. Prefers the extension transport (the user's already logged-in browser); `--cdp` is for fresh, isolated sessions only, never for login-gated sites. Read this before running any htrcli commands. Covers connecting to the HTR NControl server, listing and switching tabs, navigating pages, interacting with elements (click, fill, type, select, press, keydown/keyup, mousedown/mouseup/mousemove/drag with xy= viewport coordinates and @eN refs), extracting text and data (text/html/attr/value/find), taking screenshots, executing JavaScript in the page's main world, managing browser sessions, recording video, session recordings (start/stop/list/get/export/delete — works on Chrome and Firefox), network capture/mocking, console watching, dialog handling, and more. Includes a form-filling guide (pick/fill-form/--frame, datepickers, react-select, iframes, submit-and-verify) and the list of what works over --cdp. Use when the user asks to control a browser, interact with a website, fill a form, click something, drag, press keys, extract data, take a screenshot, or automate any browser task via HTR NControl.
allowed-tools: Bash(htrcli:*), Bash(go run ./cmd/htrcli:*), Bash(make htrcli-*)
---

# htrcli — HTR NControl CLI

## When to use this vs the browser tools

- If the agent has a `browser_run` tool (an ocode web or desktop session), prefer `browser_run` for multi-step page tasks, and the `browser` tool for single reads or actions.
- Use htrcli from the shell only when those tools are absent (for example the TUI), or for things they cannot do: recording, network mocking, contexts, raw `command`.
- On a remote (SSH) project the `browser` and `browser_run` tools already drive the client's local browser through this same daemon (reverse-forwarded to the host's port 3845), including dense pages via `browser_run`'s screenshot view. Shelling out to htrcli from the host costs one chat-model round trip per command; `browser_run` costs one for the whole task.

Go CLI for controlling browser tabs via the HTR NControl remote control API.
Supports **two transports** — extension (default) and direct CDP:

```
# Extension transport (default) — drives the browser through the extension
htrcli (Go) ──HTTP──► htrcli serve (:3845) ──Unix socket──► relay ──stdio──► Extension ──DOM──► Chrome / Firefox

# CDP transport (--cdp) — drives Chrome directly via DevTools Protocol, no extension needed
htrcli (Go) ──CDP──► Chrome DevTools Protocol (:9222)
```

The extension transport works with both Chrome and Firefox; CDP transport works
with Chrome only.

### Transport choice: extension first, `--cdp` only for a fresh session

**Default to the extension transport. Do not add `--cdp` unless the task needs a
fresh, throwaway browser session.**

- **Anything behind a login uses the extension.** The extension drives the user's
  own browser, so the cookies, SSO state and MFA-cleared profile are already
  loaded. Gmail, Slack, CRM, admin consoles, dashboards, any site that shows a
  "Sign in" page: extension transport, no flag.
- **Never use `--cdp` for logged-in browsing.** `htrcli browser start` creates a
  *separate* Chrome profile (`~/.htrcli/chrome-profile/`, or
  `~/.htrcli/contexts/<name>/` for a context), so a CDP command on a
  login-gated site lands on a sign-in wall, a consent screen or a CAPTCHA. The
  agent then has to handle credentials, which it must never do. A login wall on
  CDP is a sign the transport is wrong, not a step to work around.
- **Reach for `--cdp` only when you need a fresh session**: a clean profile with
  no history, cookies or extensions (`htrcli browser start`), headless or CI/cron
  automation, a page the extension cannot touch (`chrome://`, the Chrome Web
  Store console), a local `file://` fixture (the content script is injected into
  `http/https` only), or a scratch context that must not inherit the user's state.
- "Fresh session" is a **reason**, not a preference. If your reason is habit, or
  that the task mentioned CDP, use the extension.
- A CDP profile becomes authenticated only when a **human** signs in to that
  dedicated profile once (`htrcli browser start` visible, then reuse it
  headless). That is the bench/CI pattern. It is never a substitute for the
  user's own signed-in session, and the agent does not log in itself.

An agent host that drives htrcli through the daemon API (ocode's `browser`/`browser_run` tools on a remote host do this): see `docs/agent-host.md` in the htrcli repository and `docs/concepts/browser-agent-tools.md` here.

## Agent quick rules (read this first; skip the probing)

Everything you need is in this file. Do **not** run `htrcli --help`, `htrcli <cmd> --help`, `htrcli health`,
`strings`/`grep` on the binary, or read htrcli's source: the commands, flags and CDP limits are listed here and
each probe costs a round trip.

1. **Transport = extension unless you need a fresh session.** Plain `htrcli` (no flag) drives the user's
   logged-in browser. Add `--cdp` **only** for a deliberately fresh/isolated/headless session
   (`htrcli browser start`, CI/cron, `chrome://` pages, a `file://` fixture); once you choose it, put `--cdp`
   on **every** command. Never use `--cdp` for a site that needs login — its profile starts logged out, so
   the command hits a sign-in wall. A login wall on CDP means switch to the extension, not handle credentials.
   `health` is an extension-daemon command and says nothing about CDP; skip it.
2. **Tab.** If you are on CDP, `--cdp` without `--tab` drives the **first page target**, which may be someone
   else's tab, and `open` replaces its page. If more than one tab exists, run `htrcli --cdp tabs list` once
   and pass `--tab <id>` on every command. Never navigate a tab you did not open or were not given.
3. **Navigate by clicking, not by URL.** After entering the site, follow its links and buttons the way a user
   would: `find` the link/button, `click` it, then verify the page. Do not `open` a URL you constructed or guessed
   from the site's structure. Use `open` only for the entry URL you were given, or when no on-page path exists
   (and say so). Clicking runs the site's own navigation (SPA routing, referrer, state set along the way); a typed
   URL can 404 or skip steps the site expects.
4. **Look once, then act.** One `htrcli snapshot` (or one `eval` that lists
   `tag/type/name/id/label/required` of every `input,select,textarea,button`) tells you the whole form. Do not
   re-inspect between fields unless the page changed.
5. **Batch.** Do not issue one tool call per field. Put all steps for a form in **one bash script** (or use
   `fill-form` on `--cdp`, below), finish with a single read-back, and fix only what the read-back shows wrong.
6. **Scrolling is automatic.** An element that is rendered but below the fold is scrolled into view before
   `fill`/`click`/`check`/... act. "not visible" now means hidden/collapsed/zero-size (open its step, accordion or
   menu first), not "off screen".
7. **Pick the right verb for the widget** (table below), and **verify**: read values back, submit **once**, then
   confirm from the outcome (confirmation text/URL, or `network wait`, see below).
8. **Never** fill a field you were not given data for, solve a CAPTCHA, enter card details, or submit when told
   not to. Hidden/off-screen inputs (honeypots) stay empty.

### Over `--cdp`: what is and is not available

| Works | Not available over `--cdp` (use `eval` or the extension transport) |
|---|---|
| open, find/findAll, snapshot, text/value/attr/html, click/dblclick/rightclick, fill, type, select, check/uncheck, clear, press/keydown/keyup, mouse*, drag, upload, eval, screenshot (incl. `--annotate`), tabs list/get/new/close (Chrome only), **pick**, **fill-form** (CDP only), **--frame** (CDP only), console read/watch, network read/watch/wait, **emulate** (viewport, color-scheme, user-agent), **cdp** (raw DevTools method), **scroll**, **back/forward**, **printpdf**, **dialog handle** (foreground waiter, see Dialog handling) | dialog list (no buffer survives between `--cdp` commands), fetch, network mock/block/unmock, trace export, **`do`** (needs one page round trip; steps cannot be split across CDP calls) |

### Filling forms: verb per widget

| Widget | Use |
|---|---|
| text, email, tel, password, textarea, `type=time` (`18:30`), `type=number` | `fill "<sel>" "<value>"` |
| native `<select>` | `select "<sel>" "<option value>"` takes the option **value**, not its label; a value no option carries fails with the option list and changes nothing. To choose by visible label, use `pick "<sel>" "<option text or value>"` (works on both transports, and verifies). |
| custom dropdown / react-select / autocomplete (role=combobox) | `pick "<sel>" "<full option text>"` (both transports) opens, types, waits for the options, clicks the best match and verifies. Only if `pick` fails: `click` the input, `type` the query, `click` the option (`text=<option>`, or a `[role=option]` selector), then read the widget back. Never `fill` the tiny input. |
| checkbox / radio | `check "<sel>"` / `uncheck "<sel>"` (idempotent; `click` toggles). Target by `input[value=x]` or `label=...`, not position. |
| contenteditable (rich text: Gmail reply box, Docs body) | `type "<sel>" "<value>"` — **appends** at the caret end; it never wipes the quoted text or the signature. `fill` **replaces** the whole content (correct for a spreadsheet cell, wrong for a reply box). |
| JS datepicker text input | `type "<sel>" "03/14/2026"` (per-key events; `fill` leaves the widget's own state empty and it reverts), in the widget's format; then click elsewhere and read the value back |
| calendar popup (grid of day buttons) | click the trigger, click next/prev until the month label matches, click the day |
| range / colour input | `eval` set `.value` and dispatch `input`+`change` events (bubbles), then read back |
| file input | `upload "<sel>" /abs/path` (never click it; it opens a native dialog). Only upload files you were told to. |
| form inside an `<iframe>` (same origin) | on `--cdp`, add `--frame "<iframe css>"` to find/fill/type/check/select/click/pick/value/text/...; the extension CLI has no `--frame` flag (the raw route supports `options.frame`), so `open` the frame's `src` instead. Cross-origin frames: `open` their `src`. |

**`fill-form`: many fields, one call, with read-back (`--cdp` only).**

`fill-form` is implemented only over CDP today. On a logged-in form fill the
fields one by one with `fill`/`select`/`check`; do **not** switch to `--cdp` to
reach `fill-form`.

```bash
htrcli --cdp fill-form '{
  "#first_name": "Jordan",
  "#email": "jordan@example.com",
  "#plan": "Pro",
  "input[value=pro]": true,
  "#terms": true,
  "#resume": "/abs/path/resume.pdf"
}'            # or: --file fields.json ; --frame "iframe#contact" (CDP only) for an iframe form
```

Values: string/number as written (text, date, time), option text/value for `<select>`, `true`/`false` for
checkboxes (`true` only for radios), a path (or array) for file inputs, `null` skips. Comboboxes behave like `pick`.
Each selector must match exactly one element. All fields are attempted even after a failure, then a table
`Selector / Requested / Actual / Status` (`OK|MISMATCH|FAILED|SKIPPED`) is printed; the exit code is non-zero on
any `FAILED`/`MISMATCH`. Read-back is exact: `<select>`/combobox rows compare against what the fill verified
it set (never a substring of the request), and text rows are compared after the browser's own value
sanitization, so an empty or partial request cannot pass for a field the fill never touched.

**Submit and verify (do this once).** To confirm a submission, start the wait first, then click:

```bash
htrcli network wait --url "*/submit*" --timeout 10000 &
htrcli click "button[type=submit]"
wait
htrcli text "body"     # confirmation text; do not re-click Submit "to be sure"
```

A submit that does nothing is almost always a validation error: read the page for the message (or
`eval` over `:invalid` fields), fix the data (e.g. match the required `pattern`), then submit again. Do not
remove the validation attribute.

## Setup

### Build

```bash
cd /path/to/htrncontrol/htrcli
make build         # → bin/htrcli
make install       # go install (global)
```

Or from the repo root:

```bash
make htrcli-build   # builds htrcli
make htrcli-install # installs globally
```

### Configure connection

```bash
htrcli config set-server http://127.0.0.1:3845
htrcli config set-token <bearer-token>

# Or use environment variables
export HTRCLI_SERVER=http://127.0.0.1:3845
export HTRCLI_TOKEN=<bearer-token>

# Verify connection
htrcli health
```

Config file: `~/.htrcli/config.json`
Priority: flags > env vars (`HTRCLI_SERVER`, `HTRCLI_TOKEN`) > config file > defaults.

If no token is configured, htrcli will attempt to auto-read it from the server.

## Native Messaging Daemon

The daemon (`htrcli serve`) is the sole backend. It exposes the HTTP API on
:3845 and relays commands to the extension via native messaging. Supports
Chrome and Firefox connected simultaneously.

```bash
# 1. Register htrcli as the browser's native messaging host
htrcli install --browser chrome  --extension-id <chrome-extension-id>
htrcli install --browser firefox --extension-id htrncontrol@mercstudio.com

# 2. Reload the extension so it re-reads the host registration

# 3. Start the daemon (binds :3845 + Unix socket)
htrcli serve
#    Custom port / token:
HTR_PORT=48546 HTR_BEARER_TOKEN=secret htrcli serve
```

### Install flags

```bash
htrcli install --browser chrome  --extension-id <id>   # register Chrome
htrcli install --browser firefox --extension-id <id>   # register Firefox
htrcli install --browser chrome  --uninstall           # remove manifest
```

Chrome and Firefox may both be registered and connected at once —
`htrcli tabs list` shows tabs from both, and `--tab <id>` routes to whichever
browser owns that tab. Each browser numbers its own tabs, so the same ID can
exist in both: `tabs get` and `tabs close` then fail until you add
`--browser chrome|firefox`. Plain `--tab <id>` on other commands takes the
earliest-connected browser that owns the ID. With `--browser`, `--tab <id>` is
strict: the tab must belong to that browser, or the command fails.

### Tray icon

When you run `htrcli serve` on a desktop (macOS, Windows, Linux with a
display), a system-tray icon auto-attaches. It exposes live status and
maintenance actions (reinstall native host, open config folder, copy bearer
token, show recent log, restart, quit). On headless Linux servers (no
display, or SSH session), the tray is silently skipped. See
`htrcli/docs/tray.md` for the full menu and `--no-tray` opt-out.

### CDP transport (direct Chrome DevTools Protocol)

By default `htrcli` drives the browser through the extension. With `--cdp`
(or `htrcli config set-transport cdp`) it instead talks **directly to Chrome
over CDP** — no extension and no server required.

**Use CDP for a fresh session only — never for logged-in browsing.** It is a
separate browser with its own profile, so it starts logged out; a login-gated
site there is a dead end (see "Transport choice" above). Legitimate reasons:

- **A fresh, isolated session** — no cookies, no history, no user state. This is
  the main reason: a clean profile per task, or a scratch context.
- **Browser-restricted pages** the extension can't reach (e.g. Chrome Web Store dev console, `chrome://` URLs).
- **Headless / background automation** — run Chrome with no window and drive it from a cron job or CI.
- **Local `file://` fixtures** — the extension's content script only matches `http/https`.

`--cdp` is only supported by commands that explicitly implement CDP;
unsupported commands fail with `errUnsupportedCDP(...)`. Commands that support
CDP use it directly.

```bash
# Start a dedicated Chrome controlled by htrcli
htrcli browser start                 # visible window
htrcli browser start --headless      # no window
htrcli browser start --chrome-arg --no-sandbox   # extra Chrome flag for this start (repeatable)

htrcli browser status                # probe the debugging port
htrcli browser stop                  # kill the managed Chrome
htrcli browser hide                  # minimize the window
htrcli browser show                  # restore the window

# Commands that support CDP use it directly
htrcli --cdp open https://chrome.google.com
htrcli --cdp screenshot out.png
htrcli --cdp eval "document.title"
```

**Tab-ID namespaces:**

| Transport | `--tab` value | Example |
|---|---|---|
| extension (`ext`, default) | numeric tab ID from `htrcli tabs list` (per browser; see below) | `--tab 43` |
| CDP (`cdp`) | 32-char hex CDP target ID | `--tab 8E17C9D2...` |

**Configuration:**

```bash
htrcli config set-transport cdp        # make --cdp the default
htrcli config set-cdp-port 9222        # debugging port (default 9222)
htrcli config set-chrome-path /path/to/chrome   # if not auto-detected
htrcli config set-chrome-args -- --no-sandbox   # extra flags for every htrcli-launched Chrome (no args clears)
```

Extra Chrome flags are also settable per start with `--chrome-arg` (repeatable). `HTRCLI_CHROME_ARGS` replaces the config list and is whitespace-split. `--remote-debugging-port`, `--remote-debugging-address` and `--user-data-dir` are rejected. Containers without user namespaces need `--no-sandbox --disable-dev-shm-usage`. Chrome's output goes to `chrome-stderr.log` in its profile directory (`~/.htrcli/chrome-profile/`, or `~/.htrcli/contexts/<name>/` for a context), and a failed start quotes its tail in the error.

**Emulation (`--cdp` only):**

```bash
htrcli --cdp emulate viewport 390x844 --scale 3 --mobile   # viewport, device scale, mobile + touch
htrcli --cdp emulate color-scheme dark                     # light | dark | none
htrcli --cdp emulate user-agent "<string>"                 # empty string removes it
htrcli --cdp emulate show                                  # stored emulation for this port
htrcli --cdp emulate reset                                 # remove it all for this port
```

Settings persist in `~/.htrcli/emulation.json` per CDP port and re-apply at
the start of every `--cdp` page command, because CDP emulation ends with each
session. Browser-level commands (`tabs new`, `tabs close`, `browser hide`,
`browser show`) skip it. Each set command prints the values the page reports back. Emulation is
per port, not per tab. A tab opened by `tabs new` is emulated from its first
htrcli command. A value the browser rejects is not saved. The command fails, and later
commands keep the setting stored before it. A stored entry that cannot be applied
fails only its own port; clear it with `HTRCLI_CDP_PORT=<port> htrcli --cdp emulate reset`.

## Global flags

```bash
--server <url>      # Server URL (overrides config)
--token <token>     # Bearer token (overrides config)
--json              # Raw JSON output (for piping)
--tab <id>          # Target specific tab
--timeout <ms>      # Command timeout (default: 30000)
--transport <type>  # Transport: ext (extension, default) or cdp
--cdp               # Shorthand for --transport cdp
--context <name>    # Named browser context (isolated profile)
--frame <css>       # (--cdp) run the command inside a same-origin <iframe>
```

## The core loop

```bash
htrcli open <url>              # 1. Enter the site at the URL you were given (waits for page load)
htrcli find "input[name=q]"    # 2. Locate the element you want to act on
htrcli click "input[name=q]"   # 3. Act on it (auto-waits for actionability)
htrcli find "input[name=q]"    # 4. Re-inspect after any page change
```

`open`, `back`, `forward`, and `reload` block until the destination page
finishes loading (up to 25s). Clicks that *trigger* a navigation also block
for the destination page to finish loading.

`reload` works over BOTH transports. Over `--cdp` it issues `Page.reload` and
waits for `Page.loadEventFired` — it is NOT a re-navigate of the same URL,
because a repeat navigate can be served as a same-document navigation that
leaves the page's in-memory JS state alive. That distinction is what makes
"this survived a reload" mean "this was persisted".

Selectors (`"input[name=q]"`, `"#submit"`, `"role=button"`, `"text=Submit"`)
and **refs** (`@e3`, `@e7`) work directly in all interaction commands. All
interaction commands auto-wait for their target to become visible and enabled
(up to 5s by default, override with `--timeout`).

## Quickstart

```bash
# Take a screenshot of a page
htrcli open https://example.com
htrcli screenshot home.png
htrcli health

# Search, click a result, and capture it
htrcli open https://duckduckgo.com
htrcli find "input[name=q]"               # locate the search input
htrcli fill "input[name=q]" "browser automation"
htrcli press Enter
htrcli screenshot result.png

# Use a ref for repeated interaction
htrcli find "input[name=q]" --ref         # mints a ref like @e3
htrcli fill @e3 "new search term"
htrcli press Enter
```

## Page info

```bash
htrcli page                    # URL, title, readyState, dimensions, scroll position
htrcli page --json             # machine-readable output
```

Example output:
```
URL:      https://example.com/login
Title:    Example - Login
Domain:   example.com
Ready:    complete
Viewport: 1280x720
Document: 1280x2400
Scroll:   0, 350
```

## Interacting

### Selectors and refs

Every interaction command accepts CSS selectors, semantic shortcuts, refs, or viewport coordinates:

```bash
htrcli click "#submit"                   # CSS selector
htrcli click "role=button"               # by ARIA role
htrcli click "text=Submit"               # by visible text
htrcli click "label=Email"               # by associated label
htrcli click "name=email"                # by name attribute
htrcli click "placeholder=Search"        # by placeholder
htrcli click "xpath=//button[1]"         # by XPath
htrcli click "id=login"                  # by ID
htrcli click "xy=100,200"                # viewport CSS pixels (no element lookup)

# Refs — persistent handles minted by `--ref` on find/findAll
htrcli find "#my-form" --ref             # mint @e3
htrcli click @e3                         # use the ref
htrcli fill @e3 "value"                  # fills the form
htrcli click @e3                         # refs also work for mousedown/drag on CDP
```

`find --ref` saves the ref to `~/.htrcli/refs.json`. Refs survive the CLI
invocation but not page navigation (the element goes stale). Use `findAll`
with `--ref` to mint refs for every match.

`text=` matches a substring and resolves the **innermost** element that carries
it, so `click "text=Move"` clicks the menu item and not the `<html>`/`<body>`/
list wrapper that also "contains" the text (a wrapper's box is the page, which
would click its centre and dismiss the menu the item lives in). Text split
across children (`Mo<span>ve</span>`) still resolves to the container, because
no single descendant matches on its own. The match is a substring, so `Move`
also matches `Move to bin`; when a label is ambiguous, reach for a CSS
selector, `role=`, or `xpath=` instead — there is no exact-text prefix.

### Interaction commands

```bash
htrcli click "#submit"                   # Click element
htrcli dblclick ".row:first-child"       # Double-click
htrcli rightclick "tr[data-id=7]"        # Right-click (opens the context menu)
htrcli fill  "input[name=email]" "user@test.com"   # Clear and fill
htrcli type  "input[name=email]" " more text"      # Append, doesn't clear
htrcli hover ".menu-trigger"
htrcli hover "xy=676,514"                # Hover a viewport point (reveals hover-only controls)
htrcli select "select#country" "us"
htrcli check   "#terms"                  # Check a checkbox
htrcli uncheck "#newsletter"             # Uncheck a checkbox
htrcli clear   "input[name=email]"       # Clear an input
htrcli press   Enter                     # Press a key (keyDown + keyUp)
htrcli scroll  down 300                  # Scroll direction + pixels
htrcli do '[{"action":"click","selector":"#open"},{"action":"click","selector":"text=Move"}]'  # Several steps, one round trip

# Low-level keyboard primitives (held modifiers persist across commands on the extension transport)
htrcli keydown Shift                     # Key down only (hold)
htrcli keyup   Shift                     # Key up to release
htrcli press   "Control+a"               # Modifier combo (see key names below)

# Low-level mouse primitives (selector, @eN ref, or xy= coordinates)
htrcli click   "#link" --button middle   # Middle click (left is the default)
htrcli mousedown "#handle"               # Press mouse button down
htrcli mousedown "xy=100,200"            # At viewport coordinates
htrcli mousedown "#page" --button back   # Side button: back or forward
htrcli mouseup   "#dropzone"             # Release mouse button
htrcli mousemove "xy=150,300"            # Move mouse; carries the button a mousedown is holding

# Drag (pointer/mouse events only — not native HTML5 DnD)
htrcli drag "#handle" "#dropzone"                         # Selector → selector
htrcli drag "xy=100,200" "xy=300,400"                      # Coords → coords
htrcli drag "#handle" "xy=500,300" --steps 10 --delay 20  # Mixed + tuning
htrcli drag "#handle" "#dropzone" --button middle         # Drag with the middle button (works on --cdp too)
htrcli drag @e1 @e2                                         # Ref → ref (CDP resolves via backendNodeId)

Both endpoints are resolved in one page-side pass, so scrolling for one cannot move the
other; if source and destination cannot both be visible in the viewport at once, `drag`
errors instead of dispatching at stale coordinates.
```

Supported key names: Enter, Tab, Escape, Backspace, Delete, ArrowUp, ArrowDown,
ArrowLeft, ArrowRight, Home, End, PageUp, PageDown, plus any single printable
ASCII character (`a`, `7`, ` `, `@`).

Modifier combos work: `Control`/`Ctrl`, `Alt`/`Option`, `Shift`, `Meta`/`Cmd`/
`Command`, joined with `+` and combinable (`Meta+Shift+z`). On Chrome the events
are trusted CDP input carrying the modifier bitmask, and `Shift+a` inserts `A`.
On Firefox the synthetic path dispatches only keydown/keyup: a page sees the
modifier flags, but untrusted events insert no characters, so use `type` to
enter text.

```bash
htrcli press "Control+a"          # select all
htrcli press "Control+c"          # copy
htrcli press "Shift+Tab"          # focus backwards
htrcli press "Meta+ArrowLeft"     # line start (macOS)
htrcli press "Shift+a"            # Chrome/CDP: types "A"; Firefox: key events only
htrcli press "F5"                 # F1–F12 resolve
```

On Chrome, a `Control`/`Alt`/`Meta` combination inserts **no** text (the browser
produces no character for it); `Shift` alone still does. A bare modifier resolves too.
On the extension transport a held modifier **stays held** until its `keyup`, as in
Playwright. A later `press` carries it, so `Shift` makes the key `A`, and a held `Control`
makes the key `a` type nothing:

```bash
htrcli keydown Shift              # Shift held
htrcli press "a"                  # sends "A" (Shift is still held)
htrcli keyup Shift                # Shift released
htrcli keydown Meta               # Cmd held (macOS)
htrcli press "c"                  # Cmd+C: copies on macOS; no "c" is typed
htrcli keyup Meta
```

`--cdp` does not keep held keys between CLI runs. Each `htrcli` process starts with nothing
held, so use one combo form (`press "Shift+a"`) there.

On macOS Chrome, Cmd+C, Cmd+V, Cmd+X, Cmd+A and Cmd+Z act as editing shortcuts, as they
do in Playwright. Browser UI shortcuts (Cmd+T, Cmd+W, Ctrl+Tab) do not reach the browser
through CDP. Use `tabs new` and `tabs close` for tabs.

Mouse buttons for `click`, `dblclick`, `mousedown` and `mouseup`: `--button left|middle|right|back|forward`
(default `left`). A non-left click fires `auxclick`, not `click`. `--cdp` accepts all five on `click` and `dblclick`,
and `left` only on `mousedown` and `mouseup`, because each `--cdp` run starts with nothing held.

`fill` cannot set an **empty** value: the empty string is dropped from the
command payload, so `fill "#q" ""` fails with `requires a "value"`. To empty a
field, use `clear` — it also dispatches `input`/`change`, so a live filter or
validation re-runs.

### Compound actions (`do`)

A menu opened by one command is dismissed before the next command arrives, and a
focused field loses focus. So "open this, then click that" cannot be done with two
invocations — send the whole list as one page round trip instead:

```bash
htrcli do '[{"action":"rightclick","selector":"tr[data-id=7]"},{"action":"click","selector":"text=Move","waitMs":300}]'
htrcli do '[{"action":"click","selector":"#open"},{"action":"fill","selector":"#to","value":"a@b.c"},{"action":"pressKey","value":"Enter"}]'
```

Steps take `action` (required), `selector` (same prefixes as the single verbs,
including `xy=` and `@eN`), `value`, `options` (e.g. `{"timeout":2000}`), `waitMs`
(delay before) and `delayMs` (delay after). Each step keeps the normal
actionable-wait, so a menu that opens in 300 ms is still clicked correctly; use
`waitMs` only when there is nothing to wait on.

The first failing step aborts the run and names itself —
`sequence step 2 (click) failed: ...` — so a partial run is never silent. Steps do
not nest, and `--cdp` is refused: the value of the feature is one round trip,
which per-command CDP calls cannot give. Count it as **one** command in a benchmark
however many steps it carries.

### Viewport coordinates (`xy=`)

Any selector argument can be `xy=X,Y` — viewport CSS pixels (same units as CDP `Input.dispatchMouseEvent`):

```bash
htrcli mousedown "xy=100,200"
htrcli mousemove "xy=300,400"
htrcli drag "xy=100,200" "xy=300,400"
```

`xy=` bypasses selector lookup and actionable-wait, but the transport still needs a target element to route the event:

- **CDP transport** — coordinates are sent directly to `Input.dispatchMouseEvent`.
- **Extension transport (Firefox)** — synthetic events are hit-tested with `document.elementFromPoint(x, y)` and dispatched on the element under the point. If no element is hit, the command fails explicitly. See `docs/gotchas/firefox-coordinate-input-requires-hit-testing.md`.

Coordinates are always **viewport-relative**, not document-relative. Scroll position matters.

### Low-level mouse primitives

`mousedown` / `mouseup` / `mousemove` are single-event primitives built on the same trusted/synthetic path as `click`/`press`:

- They accept any selector form: CSS, `role=`, `text=`, `label=`, `name=`, `placeholder=`, `xpath=`, `id=`, `@eN` ref, or `xy=X,Y`.
- Element targets auto-wait for actionability (visible + enabled, up to 5 s) and scroll into view before the event — same as `click`. `xy=` targets skip the wait.
- On Chrome/CDP they dispatch **trusted** `Input.dispatchMouseEvent` (`mousePressed` / `mouseReleased` / `mouseMoved`); on Firefox/extension they dispatch synthetic pointer + mouse events with hit-testing.

Use `mousemove` to position the cursor without pressing a button; pair `mousedown` → … → `mouseup` to hold and release manually (a release over the same element, or a child of it, also fires `click`, or `auxclick` for other buttons, as a browser does; do not add a separate `click` after it), or use `drag` for an interpolated sequence. While `mousedown --button middle` holds a button, `mousemove` reports that button and keeps it held, as Playwright does; after `mouseup` it reports none.

### Drag

`htrcli drag <source> <target> [--steps 5] [--delay 0] [--button left|middle|right|back|forward]` dispatches an interpolated drag: `mousePressed` at source → N `mouseMoved` steps → `mouseReleased` at target. `--button` names the button pressed for the drag (default `left`). Other buttons already held by `mousedown` stay held. `--cdp` accepts all five buttons.

- Both endpoints accept any selector form (CSS, `@eN`, or `xy=X,Y`) and can be mixed (`"#handle"` → `"xy=500,300"`). On CDP, `@eN` refs are looked up in the command layer via the persistent `RefStore` (`~/.htrcli/refs.json`) → `backendNodeId`, then handed to the page-side drag resolver as a live element handle (`DOM.resolveNode` + `Runtime.callFunctionOn`), so a ref is scrolled into view and re-read in the same pass as a selector endpoint — never a pixel captured before the other endpoint's scroll. Stale refs fail explicitly. See `docs/gotchas/cdp-drag-element-ref-coordinate-resolution.md`.
- **Bounds**: `--steps` is clamped to `1..100` (default `5`; values `<1` become `5`); `--delay` is clamped to `0..2000` ms (default `0`). See `docs/gotchas/drag-input-bounds.md`.
- On the extension transport, Firefox drag dispatches pointer/mouse events with `elementFromPoint` hit-testing at source, intermediate steps, and destination — not on `document.body`.
- **Known limitation — native HTML5 DnD is NOT synthesized**: `drag` dispatches `pointerdown`/`mousedown` → `pointermove`/`mousemove` → `pointerup`/`mouseup` only. It does **not** fire `dragstart`/`dragover`/`drop` with `DataTransfer`. Most custom sortables/sliders listen to pointer/mouse events and work; native `draggable=true` drop zones and file-drop handlers require `eval` with a manual `DataTransfer`. See `TODO.md` and `src/contentScript/commandExecutor.ts:handleDrag`.

### Low-level keyboard primitives

```bash
htrcli press Enter          # composite: keyDown + keyUp
htrcli keydown Shift        # hold
htrcli keydown "Ctrl+a"
htrcli keyup Shift          # release
```

- `press` is the composite trusted key press (dispatches `keyDown` then `keyUp`).
- `keydown` / `keyup` keep held modifiers **per tab** on the extension transport (the background worker, as Playwright keeps them per page). `--cdp` starts each run with nothing held. Empty key specs fail explicitly. See `docs/gotchas/drag-input-bounds.md` and `htrcli/README.md`.
- Key events target the focused element when no selector is supplied; with a selector they auto-wait and focus that element first. On Chrome/CDP they use `Input.dispatchKeyEvent` with virtual-key/code mapping; on Firefox/extension they dispatch synthetic `KeyboardEvent`s.

### Actionable-wait behavior

Every element-targeted interaction command (`click`, `fill`, `type`, `clear`, `select`, `check`,
`uncheck`, `press`, `hover`, `keydown`, `keyup`, `mousedown`, `mouseup`, `mousemove`, `drag`) **auto-waits** for its target to exist, be visible,
and (where relevant) be enabled before acting. Default budget: 5 s; tune per
command with `--timeout <ms>` (capped at 20 s). If the element never becomes
actionable the command fails with a descriptive error naming the unmet condition
(`not found` / `not visible` / `disabled`). `xy=` coordinate targets skip the wait (no element lookup), but on Firefox/extension the command still fails explicitly when `elementFromPoint` hits nothing.

Read-only inspection commands (`find`, `text`, `value`, `attr`, `html`) keep
instant, probing semantics and do **not** wait.

On the CDP transport, `click`, `dblclick`, `rightclick`, `press`, `keydown`/`keyup`, `mousedown`/`mouseup`/`mousemove`/`drag`, and `type`/`fill` are dispatched as
**trusted** input via the Chrome DevTools Protocol (`Input.dispatchMouseEvent` / `Input.dispatchKeyEvent`), so the page's default
actions fire as if a real user interacted: pressing `Enter` in a field submits
the form, clicks pass `event.isTrusted` checks, and focus/selection behave natively. On the extension transport
and Firefox (no `chrome.debugger`), the same commands use synthetic events with pointer-event
support — they drive most automation but do not count as trusted. `drag` pointer/mouse dispatch follows the same split (trusted on CDP, synthetic with hit-testing on Firefox). `drag` never synthesizes native HTML5 `dragstart`/`dragover`/`drop` + `DataTransfer` on either transport — use `eval` with `DataTransfer` for native DnD.

While connected via CDP, Chrome shows the **"HTR NControl is debugging this
browser" infobar**; this is expected.

## Waiting

Agents fail more often from bad waits than from bad selectors. The
auto-wait covers most cases (every interaction command waits up to 5s for
its target to become visible and enabled). For page transitions without a
clear target:

```bash
# Check current page state
htrcli page                              # URL, title, readyState
htrcli find ".success-message"           # poll for an element

# Block on an element via raw command
htrcli command '{"action":"wait","target":{"selector":".success-message"},"options":{"timeout":10000}}'

# Wait for a network request to complete
htrcli network wait --since 0 --url "*/api/users*" --status 200 --timeout 10000
```

For URL/readyState polling:

```bash
htrcli page | grep Ready                 # should show "complete"
htrcli eval 'document.readyState'        # "loading" | "interactive" | "complete"
```

### `wait` — block until something appears (or is gone)

```bash
htrcli wait --selector "#thread-list" --timeout 10000
htrcli wait --text "Message forwarded" --timeout 5000
htrcli wait --url "/sent" --timeout 5000
```

`wait` polls internally and fails loudly on timeout; it never falls back to
success. Use `--gone` (with `--selector`) to block until **no element
matches** — the way to prove an archive/delete/move actually removed the row:

```bash
htrcli click ".row[data-idx='3'] .archive"
htrcli wait --selector ".row[data-idx='3']" --gone --timeout 5000
```

"Gone" means absent from the DOM, not hidden: a `display:none` element still
matches and the wait times out. `--gone` cannot be combined with `--text` or
`--url`.

Over `--cdp`, `--selector` also accepts a persistent `@eN` ref, and `--gone`
works with one: `wait --selector "@e1" --cdp` resolves the ref through the
persistent ref store (`~/.htrcli/refs.json` → `backendNodeId`) before polling,
so a ref minted by an earlier `find … --ref` is usable here. `--selector` is the
flag form (`--selector "@e1"`), not a positional argument. An unknown ref fails
immediately as a stale ref instead of polling.

A ref is scoped to the tab that minted it: `wait --selector "@e1"` against a
different tab is a hard error naming both targets, never a pass or a timeout.
Re-run `find … --ref` after switching tabs.

A selector that never matched also satisfies `--gone` immediately, so on a row
that might not exist yet, `wait --selector` for its presence first — otherwise
a typo passes vacuously.

## Retrying flaky commands

Some pages are slow or intermittently fail (a click races a re-render, a list
is still loading). `retry` runs another htrcli subcommand and re-runs it with
exponential backoff on a non-zero exit. It is **opt-in** — normal commands
never retry — and every failed attempt is printed to stderr, so a failure is
never silent. The command exits non-zero when all attempts fail.

```bash
htrcli retry --times 3 --delay 500 -- wait --selector ".results-table" --timeout 8000
htrcli retry --times 5 --delay 250 --max-delay 5000 -- extract table "table"
htrcli retry --times 3 -- --transport cdp wait --selector ".results-table"   # transport AFTER `--`
```

- `--times N` — retries after the first attempt (default 3; total attempts = N+1)
- `--delay MS` — initial backoff (default 500ms; doubles each attempt)
- `--max-delay MS` — cap on the backoff (default 10000ms)

**Put a transport selector AFTER the `--`.** `htrcli --transport cdp retry -- …` also works (the parent forwards the flags it was given), but the after-`--` form is the one that always has.

**`retry` re-runs the WHOLE subcommand**, so it must not wrap a non-idempotent
action: a `click` on submit, `fill-form`, `tabs new`/`tabs close`, or a send can
fire twice. Retry only reads and waits (`wait`, `text`, `find`, `collect`,
`extract`, `page`). Use it for genuinely transient failures only; if a selector
is wrong, retrying just delays the error — fix the selector instead.

## Benchmarking

`htrcli bench run <scenario-file>` runs a JSON scenario file and writes a
report. It is how the office-task benchmark
(`benchmark.md`) is executed.

```bash
htrcli bench run docs/benchmarks/scenarios/b01-gmail-find-emails.json --transport cdp
htrcli bench run scenario.json --out /tmp/report.json
```

A scenario is a list of steps, each a raw htrcli argv plus its expectations:

```json
{
  "scenarios": [
    {
      "id": "B01",
      "requires_auth": true,
      "steps": [
        {"argv": ["open", "https://mail.google.com/"],
         "expect": {"exit": 0},
         "retry": 2}
      ]
    }
  ]
}
```

- `expect` may assert `exit` (default 0), `stdoutContains`,
  `stdoutNotContains` and `jsonPath` (`{"path": "rows.0.Name",
  "equals": "Alice"}`).
- `retry: N` reuses the `retry` subcommand, so the backoff policy lives in
  one place.
- `optional: true` downgrades a failing step to PARTIAL.
- `requires_auth: true` is reported as NOT_RUN, never as PASS.
- `requires_network: true` is NOT_RUN unless the run passed `--allow-network`
  (`"requires_network": true`). Offline is the default.
- `usage` is DRIVER-SUPPLIED token accounting; htrcli never measures it:
  `"usage": {"model": "x", "tokens_in": 1200, "tokens_out": 340}`. Absent,
  the report prints `—`, never `0`.
- `deadline_seconds` bounds the whole scenario (`"deadline_seconds": 30`). A
  step may override it with its own `deadline_seconds`; an overrun is killed
  and reported as TIMEOUT.
- `attempts` caps a step's total attempts (`"attempts": 3`). It is optional:
  absent means no declared cap; a step with no `retry` still runs once. When
  declared, a step's `retry` may not exceed `attempts-1` (`retry: 2` needs
  `attempts: 3`); the file is rejected otherwise.
- `context` injects `--context <name>` into every step (`"context": "work"`)
  — the way a scenario reuses a named persistent profile.
- `rubric` lists weighted grading criteria
  (`{"id": "accuracy", "weight": 2, "criterion": "the list is correct"}`)
  and requires `--judge-cmd`; a rubric without a judge is rejected at load
  time.
- `${VAR}` in an argv expands from the environment.

`capture` carries a value from one step into a later one — the only way to
benchmark a task that aggregates (read a figure on page A, use it on page C):

```json
{"argv": ["extract", "list", "#metrics .metric", "--fields", "metric:.name,q4:.q4"],
 "capture": {"revenue": "items.0.q4"}},
{"argv": ["fill", "#summary", "Revenue closed at ${revenue}."]}
```

- The path is the same dotted form as `jsonPath`, read from the step's stdout.
- A capture is taken only from a step whose expectations PASSED, lives for one
  scenario, is never re-scanned (a value containing `${...}` stays literal), and
  a path that does not resolve FAILS the step — it never becomes an empty string.
- Captures win over environment variables of the same name.
- `${VAR}` also expands inside `stdoutContains`, `stdoutNotContains` and
  `jsonPath.equals`, so an expectation can reference a fixture URL without
  hard-coding the machine's path. Captures expand there too, which is how a
  scenario asserts "the record opened on the id I just captured"; a capture
  shadows an env var of the same name in both places.
- A reference must look like a shell variable: `${name}` or `$name`, where the
  name starts with a letter or underscore. **Every other `$` is literal**, so
  currency and prices are safe (`"$4,760.50"` stays as written). This used to
  go through `os.Expand`, which read the `$4` in `$4,760.50` as a variable named
  `4` and rewrote it to `${4},760.50` — silently changing the expected value as
  soon as any capture existed. An unknown name keeps its ORIGINAL form (`${x}`
  stays `${x}`, `$x` stays `$x`), so a typo fails as an obvious mismatch.

`jsonPath` reads the step's raw stdout, so the envelope decides the path:
`--json text|attr|value` wraps the result as `{"data": ...}` (path `data`),
but an EMPTY attribute value is dropped entirely (`data` is `omitempty`), so
the path is missing rather than `""` — assert an empty/absent state by
visibility (`wait --selector "<sel>.visible" --gone`) instead, and pair it with
a positive `wait` on the same selector so it is proven able to match,
`--json extract` nests it (`data.items.0.body`), while a bare `extract` prints
the payload itself (`items.0.body`, `count`). The office scenarios use the bare
form for `extract`.

A **live counter is not a validator**. If a page shows "12 / 280" and also
refuses over-limit submits, those are usually two separate comparisons, so
asserting the counter's text proves nothing about the submit path. Prove the
boundary with a real submit at the limit and one over it.

Assert after a **re-render**, not just after the click: an app that rebuilds
its list (mail, messaging, tables) will happily pass an immediate
`aria-pressed`/text check even when the state was only written to the DOM. Do
the next action — send a message, switch channel, re-filter — then re-assert.
A mutation that writes only the DOM and skips the model passes every other
check and fails exactly this one.

### Two composers on one page (message threads)

A thread panel adds a second `contenteditable` next to the channel composer.
`fill` targets by selector, so the risk is not "which input" but **which write
target**: both send on Enter and both look identical. Prove the destination, not
the keystroke:

```bash
htrcli click "#messages .message[data-message-id='m2'] .reply"   # open m2's thread
htrcli fill "#thread-input" "Numbers reconcile — approving"      # the THREAD input
htrcli press Enter
htrcli extract list "#messages .message" --fields body:.body     # channel unchanged
htrcli --json attr "#messages .message[data-message-id='m2']" data-reply-count
```

- Give the parents **different** pre-existing counts (m1=0, m2=2). A reply that
  lands on the wrong parent is then a numeric mismatch, not "some count changed".
- Assert the reply text is ABSENT from the channel (`stdoutNotContains`), not
  only that it appears in the thread — an optimistic thread render can hide a
  channel-level commit.
- Switch channel and back, then re-read the count: that is the only check that
  separates model state from a DOM append.

### Verdicts

PASS / PARTIAL / FAIL / NOT_RUN / TIMEOUT / EXCLUDED. NOT_RUN, TIMEOUT and
EXCLUDED are never counted as PASS: NOT_RUN means the scenario was skipped
(auth or network), TIMEOUT means a required step overran its deadline, and
EXCLUDED means `--exclusions` skipped it and ran no step. PARTIAL is a pass
with failed optional steps. A judge error FAILS the scenario — it is never
reported as a zero score.

The report holds the per-step exit code, attempts, wall time and output, plus
the per-scenario `commands`/`wall_ms`/`retries`/`failure_mode` metrics.

### `bench run` flags

| flag | meaning | default |
|---|---|---|
| `--allow-network` | run scenarios marked `requires_network`; offline is the default | off |
| `--judge-cmd ARG` | judge argv; repeat once per argument (`--judge-cmd /path/judge --judge-cmd --flag`), never a shell string | — |
| `--judge-pass-score N` | minimum weighted judge score (0..100) for a judged PASS | 60 |
| `--judge-timeout SEC` | judge deadline; an overrun is a judge error that FAILS the scenario | 120 |
| `--evidence-dir DIR` | one artifact per step at `<dir>/<scenario-id>/<NNN>-step.json` with untruncated stdout/stderr; screenshots are NOT captured | — |
| `--exclusions FILE` | JSON file `{"excluded":[{"id","reason"}]}`; an unknown id is an error | — |
| `--out FILE` | report path | `docs/benchmarks/results/<timestamp>.json` |

### Judge contract

With `--judge-cmd`, the runner sends the judge this document on **stdin**:

```json
{"scenario": {"id": "B01", "goal": "...", "app": "..."},
 "rubric": [{"id": "accuracy", "weight": 2, "criterion": "..."}],
 "evidence": {"steps": [...],
   "summary": {"commands": 4, "retries": 0, "wall_ms": 1200,
               "steps": 3, "passed": 3, "failed": 0}}}
```

The judge must print on **stdout**:

```json
{"scores": [{"id": "accuracy", "score": 0.5, "reason": "..."}]}
```

`score` is 0..1. Every rubric id must appear exactly once; an unknown, missing
or duplicate id, a score outside 0..1, a bad exit, unparsable output or a judge
timeout is a judge error that FAILS the scenario. The runner computes the
weighted total `sum(weight*score)/sum(weight)` and reports it 0..100.

### Make targets

These need a real Chrome on the `--cdp` port; the fixtures are offline:

```bash
make bench-cart         # cart: add products, set a quantity, apply a coupon, stop at summary
make bench-retrieval    # the same question on three pages, one contradicts the others
make bench-compare      # the same three fields out of a table and out of a list
make bench-challenge    # detect a bot check and report it; extract nothing behind it
make bench-slack        # needs an authenticated session → reports NOT_RUN offline
make bench-judge        # rubric-scored run; needs JUDGE_URL/JUDGE_MODEL/JUDGE_AUTH
```

## Screenshots

### Viewport (default)

```bash
htrcli screenshot                        # save to temp file, print path
htrcli screenshot page.png               # save to specific path
```

### Full page

```bash
htrcli screenshot --full-page            # entire scrollable page
htrcli screenshot --full-page full-page.png
```

### Annotated (with numbered element labels)

```bash
htrcli screenshot --annotate "#form,#submit"   # viewport with numbered overlays on selectors
htrcli screenshot --full-page --annotate "#nav,.content"   # full page + annotations
```

`--annotate` takes a comma-separated list of selectors to draw numbered
overlay boxes on before capture. Over `--cdp` a selector that matches nothing fails the command, and the overlay is removed after the capture.

### Format options

```bash
htrcli screenshot --format jpeg --quality 80   # JPEG instead of PNG
htrcli screenshot --selector "#login-form"     # capture specific element
```

### JSON output (for piping)

```bash
htrcli screenshot --json                 # returns base64 image data
htrcli screenshot --json | jq -r '.data.screenshot' | base64 -d > img.png
```

## Element inspection

```bash
htrcli find <selector>              # Element info (tag, text, selector, xpath, visibility, bounding box)
htrcli findAll <selector>           # All matching elements (viewport only!)
htrcli collect <selector>            # Every match in a VIRTUALIZED list (scrolls + accumulates)
htrcli collect <selector> --max-items 100        # Stop after N rows
htrcli collect <selector> --max-steps 200        # Scroll-step ceiling (default 200)
htrcli collect <selector> --step-delay 120       # ms between scroll steps (default 120)
htrcli collect <selector> --ref      # Mint refs for every collected row, at harvest time
htrcli collect <selector> --visible  # Drop rows that are not rendered (SPA kept the old view)
htrcli extract table <selector>     # HTML table -> {columns, rows}
htrcli extract list <selector>       # List of items -> {items}
htrcli extract list <selector> --fields "name:.name,age:.age"
htrcli extract list <selector> --fields "title:.title,due:@data-due"   # @attr = an attribute
htrcli extract table <selector> --normalize-numbers   # clean number text (opt-in)
htrcli extract list <selector> --normalize-numbers
# Zero matches is an ERROR (Element not found), deliberately: a typo'd selector
# must not read as "no data". To assert emptiness, use :empty instead:
#   htrcli wait --selector "#thread-replies:empty"
htrcli find <selector> --ref        # Mint a persistent ref (@eN) for later use
htrcli findAll <selector> --ref     # Mint refs for every match
htrcli text <selector>              # Text content
htrcli value <selector>             # Input value
htrcli attr <selector> <attr>       # Attribute value (e.g. href, src)
htrcli html <selector>              # innerHTML
htrcli snapshot                     # Accessibility snapshot tree with refs
```

`--normalize-numbers` is **opt-in and OFF by default**, so raw output stays
unchanged. It removes U+200D zero-width joiners, strips footnote markers
structurally (a footnote anchor or footnote-ish `<sup>` is recognised as an
element, so a literal `[2]` in prose is kept), and renders `<sup>` as `^N`
only when the digits are all numeric and follow `10`/`×10`/`x10`. So a
`1<sup>st</sup>` ordinal stays `1st`, and a footnote-ish `<sup>` wins over the
exponent rule. Examples:

```text
"299792458\u200d[2]"                ->  "299792458"
6.02214076×10<sup>23</sup>          ->  "6.02214076×10^23"
   (textContent flattens it to "6.02214076×1023")
```

**Virtualized lists:** `findAll` only sees the rows currently in the DOM. Long
lists (Gmail threads, Drive rows, chat messages, Sheets) recycle row elements,
so `findAll` returns a truncated slice. Use `collect`, which finds the list's
scroll container, scrolls it step by step and accumulates every row it sees:

```bash
htrcli collect "tr.zA" --json    # every Gmail row
```

It reports `steps`, `truncated`, `truncatedBy`, `scrolled` and `keyStrategy`:

| `keyStrategy` | meaning | risk |
|---|---|---|
| `key` | rows carry `data-id` / `data-item-id` / `data-msg-id` | none — reliable |
| `text` | rows have no id; de-duplicated by text | rows with identical text may be merged |
| `index` | rows have neither id nor text | node-identity de-duplication — may duplicate or drop rows |

`truncatedBy` says what stopped collection early: `maxItems` (the `--max-items`
cap) or `maxSteps` (the step limit, raise `--max-steps`). It is `null` when the
list was read to its end. The caveats are printed as warnings on stderr in the
default output, so check them before trusting a row count.

Add `--visible` when the list sits on a page that keeps old rows mounted (Gmail
does: 87 `tr.zA` matches for 37 conversations). Hidden rows are dropped at
harvest time and are NOT marked as seen, so a row that a later scroll renders is
still collected — the filter cannot silently lose a row:

```bash
htrcli collect "tr.zA" --visible --json
```

A host without `Element.checkVisibility` (Chrome <105, Firefox <125) makes
`--visible` fail rather than return hidden rows, so a real browser is required.

## Tab management

```bash
htrcli tabs list                           # list all connected tabs (Chrome and Firefox)
htrcli tabs list --browser chrome          # Chrome tabs, then a read-only Firefox table
htrcli tabs list --browser firefox         # only Firefox tabs (chrome|firefox)
htrcli tabs get 123                        # get info for a tab
htrcli tabs get 123 --browser chrome       # same, when the ID also exists in another browser
htrcli tabs new https://example.com        # open a URL in a new tab (not activated); prints its ID
htrcli tabs new https://example.com --browser firefox
htrcli tabs close 123 --browser chrome     # close a tab

# Target a specific tab for commands
htrcli --tab 123 find "input[name=q]"
htrcli --tab 123 click "input[name=q]"
```

`--browser` on the `tabs` subcommands is a strict filter: it never falls back
to the other browser, and it is separate from the global `--browser` hint used
by tab-less commands. Pass it after `tabs`, e.g. `htrcli tabs list --browser
firefox`. The one display exception is `tabs list --browser chrome`: after the
Chrome table it prints a separate "Other tabs open in Firefox:" table for the
Firefox tabs the filter hides. `--json` stays strictly filtered.

- `tabs new <url>` opens the tab from the extension's background worker, so no
  connected page is needed. With `--browser`, only that browser answers and the
  command fails if it is not connected; without it, the earliest-connected
  browser answers. The output names the browser, e.g. `Opened tab 7 (chrome)`,
  and `--json` carries it as `browser`. Pass the ID to `--tab`.
- `tabs close <id>` runs in the owning browser's background worker, so it no
  longer needs another tab in that browser. It still resolves the ID against the
  connected http(s) tabs, so a tab must be connected before it can be closed.
- Over `--cdp`, `tabs list`, `tabs get`, `tabs new`, and `tabs close` work on
  Chrome. `--browser firefox` is rejected because CDP only drives Chrome.

## Navigation

```bash
htrcli open https://example.com          # entry point only; within the site, click links instead (quick rule 3)
htrcli back [steps]                      # browser back — 1 step, or N steps (e.g. back 3)
htrcli forward [steps]                   # browser forward — 1 step, or N steps
htrcli reload                            # reload page
```

All navigation commands block until the new page reaches
`document.readyState === "complete"` (up to 25 s). `back` and `forward` fail with an explicit "No previous/forward page in this tab's history" error when history runs out; `back 3` / `forward 2` loop single-step navigations sequentially and report partial progress (e.g. `back 2/3: No previous page … (went back 1 step(s) before error)`). See `htrcli/README.md` for the full navigation contract.

## JavaScript execution

```bash
htrcli eval "document.title"             # run JS and return result
htrcli eval "document.querySelectorAll('a').length"
htrcli eval "window.scrollTo(0, 0)"
```

`eval` supports single expressions, multi-statement scripts with an explicit
`return`, and `async/await`:

```bash
htrcli eval "const n = 2; return n * 2;"
htrcli eval "return await fetch('/api').then(r => r.json());"
```

`eval` runs in the **page's main world** on both extension and CDP transports,
so it can see page-context JavaScript globals, React state, and closures.
On Firefox (`chrome.debugger` unavailable) `eval` returns an explicit error.

## Fetching and downloading (no popup)

### Fetch a URL (with cookies)

```bash
htrcli fetch <url>                       # POST by default
htrcli fetch <url> --method GET          # explicit GET
htrcli fetch <url> --method POST --body '{"key":"value"}'  # POST with JSON body
htrcli fetch <url> --json                # raw JSON output
```

`fetch` runs through the extension background script, so it:
- Sends session cookies (`credentials: "include"`)
- Bypasses page CSP
- Returns JSON data directly to the CLI (no download dialog)

### Print page to PDF (no save-as prompt)

```bash
htrcli printpdf output.pdf               # save current page as PDF
```

Generates a PDF without a save-as dialog, with backgrounds. Works on both transports.

### Upload files (no file picker)

```bash
htrcli upload "input[type=file]" /path/to/file.pdf          # selector
htrcli upload @e3 /path/to/photo.jpg,/path/to/doc.pdf       # @eN ref is CDP only
```

Sets files on a file input without triggering an OS file-picker dialog.
Works on both extension and CDP transports. On the **extension transport**
Chrome uses `chrome.debugger` (`DOM.setFileInputFiles`); **Firefox** (no
`chrome.debugger`) gets the file bytes embedded as base64 and the content
script assigns them via `File` + `DataTransfer` — no browser difference from
the caller's perspective. `@eN` refs are CDP-only.

## Console events

The daemon buffers page console output. Read or watch it with cursor-based
polling:

```bash
htrcli console read --since 0                  # read all buffered entries
htrcli console watch --since 100 --timeout 10000   # stream new entries
```

`console read` warns when the buffer evicted older entries.

## Network capture and mocking

The daemon captures page network activity into the same cursor-based buffer:

```bash
# Read buffered network entries
htrcli network read --since 0

# Stream new entries
htrcli network watch --since 100 --timeout 15000

# Block until a matching request completes
htrcli network wait --since 0 --url "*/api/users*" --status 200 --timeout 10000
```

`network wait` accepts a glob `--url` pattern (`path.Match` semantics, `*`
spans any character including `/`) and an optional `--status` filter.

### Console and network over `--cdp`

There is no buffer over `--cdp` (each invocation is a fresh CDP session), and
`--since` is rejected:

- `console read` — messages + uncaught exceptions V8 still stores for the
  current document (cleared on navigation). `console watch` — new ones only.
- `network read` — completed requests from the page's Performance API: url,
  status, initiator type, duration. **No method (`—`) and no bodies.**
- `network watch` / `network wait` — only requests that complete **after** the
  command attached (method, status, url). To confirm a submission, start the
  wait first, then click:

```bash
htrcli --cdp network wait --url "*/api/submit*" --status 200 --timeout 10000 &
htrcli --cdp click "#submit"
wait
# Missed it? `htrcli --cdp network read` still shows its status.
```

### Mocking and blocking

```bash
# Mock a GET /api/user response
htrcli network mock --url-pattern "*/api/user" --method GET --status 200 --body-file ./mock.json

# Block (fail) matching requests
htrcli network block --url-pattern "*/api/analytics*"

# Remove a rule
htrcli network unmock --url-pattern "*/api/user"

# Remove all rules
htrcli network unmock --all
```

`network mock` flags: `--url-pattern` (required), `--method`, `--status`
(default 200), `--body-file` (file path for response body).

## Dialog handling

The daemon can auto-handle JavaScript dialogs (alert/confirm/prompt) and
record their results:

```bash
# Accept the next dialog (default)
htrcli dialog handle --action accept

# Dismiss the next dialog
htrcli dialog handle --action dismiss

# Respond with text to a prompt
htrcli dialog handle --action respond --text "my answer"

# List handled dialogs since cursor 0
htrcli dialog list --since 0
```

Over `--cdp` there is no daemon to arm a policy in, so `dialog handle` is a
foreground waiter. It blocks until the next dialog opens or `--timeout` (ms,
default 10000) passes, answers it, prints what it was, and exits. Start it in
the background before the action that opens the dialog:

```bash
htrcli --cdp dialog handle --action accept --timeout 10000 &
htrcli --cdp click "#delete"      # opens confirm(); the waiter accepts it
wait
```

`--timeout` has no effect on the extension transport, which only arms the policy. `dialog list` is not
available over `--cdp`: each `--cdp` command is a new session, so no dialog
buffer survives between commands.

## Video recording (Chrome/CDP only)

Record the page to video via CDP screencast:

```bash
htrcli --cdp record start             # start recording (needs Chrome + CDP)
htrcli --cdp record stop              # stop and encode to MP4
```

Requires ffmpeg ≥ 6 on PATH.

## Session recordings (Chrome AND Firefox)

A **session recording** is a step-by-step log of what happened in the browser
— clicks, inputs, navigations — with a screenshot per step, plus your
annotations. It lives in the extension's IndexedDB.

This is **not** the same as `htrcli record` above. Use this section for
"what did the user do" (reproducible step lists, bug reports, test authoring);
use `htrcli record` for page **video**/MP4.

Unlike video, session recordings need no CDP and no ffmpeg, so they work on
**both Chrome and Firefox**. They are handled by the extension's background
service worker, so there is no `--tab` — they always apply to the whole
browser profile.

```bash
# Record a flow from the CLI
htrcli recordings start --title "Checkout flow"
htrcli click @e1
htrcli fill @e2 "hello"
htrcli recordings stop

htrcli recordings status                  # is anything recording?
htrcli recordings list                    # newest first, paginated
htrcli recordings list --limit 20 --offset 20
htrcli recordings get <id>                # steps + annotations (NO screenshots)
htrcli recordings get <id> --with-screenshots   # include base64 screenshots
htrcli recordings delete <id>
```

`export` always includes screenshots, and picks its format from the output
file's extension:

```bash
htrcli recordings export <id> out.json    # raw payload, base64 screenshots inline
htrcli recordings export <id> out.zip     # bundle: recording.json + README.md + screenshots/ + audio/
htrcli recordings export <id> out.md      # human-readable timeline
```

The `.zip` layout is identical to the side panel's "Export ZIP", so bundles are
interchangeable:

```
recording.json      manifest — screenshots/audio referenced by PATH, never base64
README.md           the timeline
screenshots/step_1.png, screenshots/annotation_1.png
audio/step_1.webm,      audio/annotation_1.webm
```

Prefer `.zip` when you want the actual screenshot files on disk. An
unrecognised extension falls back to JSON.

### Starting a recording manually

The same recorder can be driven from the extension UI, which is the fastest
way to hand-capture a flow:

- **Toolbar popup** — click the HTR NControl icon: optional title, an
  "Record audio" checkbox, Start/Stop, and a list of recent recordings.
- **Side panel** — the full session view (live step list, annotations, export).

A recording started from the popup, the side panel, or the CLI is
indistinguishable afterwards: all three write to the same IndexedDB store and
sync the open side panel. So you can start from the UI and finish with
`htrcli recordings stop`, or vice versa.

### Notes

- **Screenshots are stripped by default** in `get`. Every step carries a
  full-page PNG data URL, so a session with a few dozen steps runs into the
  tens of megabytes. `get` reports `mediaStripped: true` when it did so. Use
  `--with-screenshots`, or `recordings export` (which always includes them),
  when you actually need images.
- **There is a hard 64 MiB ceiling on screenshots.** The whole hydrated
  session has to fit in ONE native-messaging frame, and both ends cap it at
  64 MiB (`htrcli.MaxMessageSize`). Base64 inflates PNGs by ~4/3, so ~48 MiB
  of raw screenshot data is already over the line. An over-cap frame is
  treated as a protocol error and **tears down the connection** — the
  extension then loses remote control until it reconnects, so every later
  command fails. `get --with-screenshots` and `export` therefore pre-check the
  step count from `list` and refuse up front (over ~120 steps) with an
  actionable message rather than risking the connection. If you hit it, use
  `get` without screenshots, or record the flow in shorter sessions.
- **`list` is sorted newest-first and paginated.** `total` is the count
  *before* the window, so paging is deterministic.
- **`--audio` is off by default** so a remote caller can never silently open
  the microphone.
- `recordingStart` refuses to clobber an in-flight session (it would discard
  in-memory steps) — `recordings stop` first. The same refusal applies from
  the popup and side panel, since they all go through the one `startRecording`.
- `recordingDelete` refuses to delete the session that is currently
  recording: it is not in the store yet, so deleting it would report success
  and then have the session reappear on the next `stop`.
- `--cdp` is rejected with a clear error: these live in the extension.
- `--browser chrome|firefox` names the browser profile you want. It is a
  **hint, not a selector**: the daemon prefers a relay that announced that
  browser and otherwise falls back to the earliest-connected relay, so a hint
  naming a profile that is not running still returns an answer rather than an
  error. `recordings list` prints `Answered by: <browser>` so you can always
  see which profile actually served the request. Omit the flag for plain
  first-connected-wins.
- No open page is required. These commands use the tab-less route
  `POST /api/background/command`, which selects a browser **connection** rather
  than a tab, so recording works from a `chrome://` page, a settings page, or a
  browser on the new-tab screen. The only requirement is a connected extension
  relay, else you get `404 no browser connected`.
- Sensitive input values are masked by the extension before storage; steps
  carry `isSensitive: true` so you know the value was redacted.

## Trace export

Export a debug trace bundle (console logs + network entries + screenshot +
page info) as a zip:

```bash
htrcli trace export             # bundle everything into a timestamped zip
```

## Browser contexts

Manage isolated browser contexts (separate cookie jars, storage). A context is a
**fresh CDP-managed profile** (`~/.htrcli/contexts/<name>`) on its own port — it
starts empty, so it is the isolation/fresh-session tool, not a way to reach a
site the user is already signed into. For a logged-in site, use the extension.

```bash
htrcli context list             # list named contexts
```

Use with the `--context` global flag:

```bash
htrcli --context work open https://example.com
htrcli --context personal open https://other.com
```

## Publishing to AMO

```bash
htrcli publish --build                     # build + sign + submit (public)
htrcli publish --channel unlisted          # self-distributed
htrcli publish --dry-run --source-dir firefox/build  # dry-run
# Submit source code as the AMO source submission (2nd upload). AMO requires
# human-readable source when the built add-on is bundled/minified:
htrcli publish --upload-source-code htrncontrol-src-0.4.6.zip
```

Channels: `listed` (default, public on addons.mozilla.org), `unlisted`
(self-distributed).

AMO API credentials (key + secret) resolved from:
1. `--api-key` / `--api-secret` flags
2. Environment: `AMO_API_KEY` / `AMO_API_SECRET` (or `HTRCLI_AMO_API_KEY` / `HTRCLI_AMO_API_SECRET`)
3. Config: `htrcli config set-amo-api-key <key>` / `htrcli config set-amo-api-secret <secret>`

## Raw commands

For advanced use, send raw JSON commands:

```bash
htrcli command '{"action":"click","target":{"selector":"#btn"}}'
htrcli command '{"action":"fill","target":{"name":"email"},"value":"test@example.com"}'
htrcli command '{"action":"findAll","target":{"selector":"a"}}'
htrcli command '{"action":"wait","target":{"selector":".loaded"},"options":{"timeout":5000}}'
```

`command` sends htrcli's extension action JSON and is not available over `--cdp`. Over `--cdp`, use `cdp <Domain.method> [params-json]` to send one raw DevTools Protocol method, for example `htrcli --cdp cdp Page.getLayoutMetrics`. Each `cdp` call opens its own session, so session-scoped state such as `Emulation.*` lasts only for that call. Use `emulate` for persistent emulation.

## Office apps: Gmail, Calendar, Docs, Sheets, Tasks

These recipes were verified against the local fixtures in
`docs/benchmarks/fixtures/` (same DOM shapes as the real apps, no real data).
**Run them against a test account only** — a send, an invite, a share or a
cell edit is a real write.

Every app here is behind a login, so **run these recipes on the extension
transport: no `--cdp`.** The extension uses the user's signed-in browser; a CDP
profile would only show a sign-in page. The one exception is opening a local
fixture: `file://` pages have no content script, so that single `open` needs
`--cdp`.

Run the fixtures yourself:

```bash
make bench-smoke                              # the harness smoke scenario
htrcli --cdp open "file://$PWD/docs/benchmarks/fixtures/gmail.html"   # file:// needs CDP
```

### Gmail — find emails (B01)

Gmail's SPA leaves the PREVIOUS view's rows in the DOM: after an `is:unread` search a plain `tr.zA` matched **87 rows for 37
conversations** (37 visible, 50 hidden — 36 of the hidden ones read). Pass
`--visible` so hidden rows are dropped; no CSS selector can do it.

```bash
htrcli open "https://mail.google.com/mail/u/0/#search/is%3Aunread"
htrcli wait --selector "div[role='main']" --timeout 15000
htrcli extract list "tr.zA" --visible \
  --fields "sender:span.yP||span.zF,subject:span.bog||span.bqe,date:@td.xW span@title"
```

Selectors verified against a live inbox (2026-10-27) — the class names differ
by row state, which is why the fields use `||` alternatives:

| Field | Forms |
|---|---|
| sender | `span.yP` (carries `email`), `span.zF` (name only) |
| sender address | `@span.yP@email` |
| subject | `span.bog` (read), `span.bqe` (unread) |
| snippet | `span.y2` |
| date | `@td.xW span@title` (full), `span.bq3` (short) |

- `--visible` drops items that `checkVisibility` reports as hidden (Chrome 105+,
  Firefox 125+). It is **opt-in** because older hosts lack that API. A host
  without it makes `--visible` fail with an error instead of returning hidden
  rows as if the list had been filtered.
- `A||B` = alternatives, first NON-EMPTY value wins. `||` is used rather than
  `|` because `|` is live CSS (`[lang|=en]`); a `||` inside a quoted attribute
  value is not a separator.
- `@<css>@<attr>` asks for a DESCENDANT's attribute
  (`date:@td.xW span@title`). The dot in the help's `@.link@href` example is the
  CSS class marker, not syntax.
- `collect` accepts `--visible` too: an SPA keeps its previous view in the
  DOM, so a collection can accumulate rows the user cannot see (Gmail: 87
  matches for 37 conversations). A row hidden on one pass is NOT marked as
  seen, so it is still collected if a later scroll renders it. With `--ref` it
  also stops you minting refs to rows that cannot be clicked.

`extract list` returns `{"count": N, "items": [{sender, subject, date}]}`.
A selector that names the ROWS (`.row`, `tr`) returns one item per match; a
selector that names the CONTAINER (`ul#items`) returns the container's
children. Both are supported — do not pick the first match and assume the
rest.

`collect` prints a warning when it de-duplicates by text (`keyStrategy`), which
means identical-looking rows may have been merged. Prefer a stable field
(`data-id`, a link href) when the list has one.

### Gmail — reply (B02)

The reply box is a **contenteditable** that already holds the quoted thread
and your signature.

- `type` **appends** (it places the caret at the end). It never wipes the
  signature or the quoted text.
- `fill` **replaces** the whole content — never use it on a reply box.

```bash
htrcli click "div[role='textbox']"          # focus the reply box
htrcli type "div[role='textbox']" "Thanks — see the attached."
htrcli text "div[role='textbox']"           # READ BACK before sending
```

Always read the box back before sending. If the text does not contain your
body **and** the signature, stop and fix it — do not send.

### Mail actions — forward, label, archive (B08)

Three actions that each verify differently.

**Forward.** Open the forward compose, address it with `fill`, type the note
with `type` (the quoted original is contenteditable, so `type` appends), then
send and confirm the toast:

```bash
htrcli click ".row[data-idx='1'] .forward"
htrcli wait --selector "#forward-panel:not([hidden])" --timeout 5000
htrcli fill "#forward-to" "dave@example.com"
htrcli type "#forward-body" "Numbers look good."
htrcli click "#forward-send"
htrcli wait --text "Message forwarded" --timeout 5000
htrcli --json attr "#sent-log li" "data-to"   # dave@example.com
```

**Label.** Gmail's label menu is a custom popup, not a native `<select>`, so
there is nothing for `select` to set. Tick the checkbox, then apply:

```bash
htrcli click ".row[data-idx='2'] .label"
htrcli wait --selector "#label-menu:not([hidden])" --timeout 5000
htrcli check "[aria-label='Finance']"
htrcli click "#label-apply"
htrcli --json attr ".row[data-idx='2']" "data-labels"   # Finance
```

**Archive.** Click archive, then prove the row is gone. `wait --gone` is the
only way to assert absence:

```bash
htrcli click ".row[data-idx='3'] .archive"
htrcli wait --selector ".row[data-idx='3']" --gone --timeout 5000
htrcli --json attr "#archive-count" "data-count"   # 1
```

A hidden row still matches, so if the app only hides the row the `--gone`
wait times out — that is the signal that the action did not really remove it.

### Calendar — create an event (B03)

Date and time fields are **JS datepickers**: `fill` sets the text but leaves
the widget's own state empty and it reverts. Use `type` and read back.

Guest autocomplete is a combobox. `pick` does the whole job in one step on
either transport. If it fails, fall back to clicking the input, typing the name,
clicking the option that survives the filter, and reading the widget back. Never
`fill` the small input.

```bash
htrcli fill "#title" "Team sync"
htrcli type "#date" "10/22/2026"              # widget's own format
htrcli type "#time" "09:30"
htrcli value "#date"                          # read back
htrcli click "#guest-input"                  # combobox: open it first
htrcli type "#guest-input" "Dana"            # filter the option list
htrcli click "text=Dana Example"             # the filtered option
htrcli value "#guest-input"                   # read back
```

The day picker is a grid of buttons: click the trigger, click next/prev until
the month label matches, then click the day. There is no `pick` for a date
grid.

**Native `<input type="date">` is the opposite case** and is common on real
HR/booking/expense portals: `fill` works, because the value is assigned through
the native setter and the browser normalizes it to `YYYY-MM-DD`. Two traps:
a string in any other format is silently discarded (`value` becomes `""`, no
error, no event worth trusting), and the displayed text follows the browser's
locale, so assert `--json value` (the normalized ISO string), never the
visible date. Read it back after filling:

```bash
htrcli fill "#start-date" "2026-04-06"
htrcli --json value "#start-date"    # "2026-04-06" — or "" if it was rejected
```

`<input type="datetime-local">` behaves the same way with the
`YYYY-MM-DDTHH:mm` format (`fill "#schedule-at" "2026-04-06T14:30"` →
`value` reads back `2026-04-06T14:30`). Its `min` attribute does NOT block a
programmatic fill — only the page's own check will refuse an out-of-range
time, so assert the page's error, not `:invalid` styling.

### Multi-step forms and surveys (wizards)

A survey or checkout wizard is several steps over one model. **There is no
`checked` readback verb**, so assert a radio or checkbox through a selector that
encodes the state, and read a `<select>` back with `--json value`:

```bash
htrcli check "#role-remote"                          # radio: same verb as a checkbox
htrcli wait --selector "#role-remote:checked"        # state, not presence
htrcli wait --selector "body[data-submitted='1']"    # any attribute the app exposes
htrcli select "#q-team" "51-200"                     # native select: option VALUE
htrcli --json value "#q-team"                        # "51-200"
```

Two traps, both of which make a passing test lie:

- **A hidden step keeps its DOM values.** If the wizard hides step 1 rather than
  re-rendering it, the radio is still checked after you navigate back, so
  `:checked` proves nothing about whether the app restored its state. Read the
  value from the summary/review surface the app builds from its model, after a
  Back/Next round trip made with the app's own buttons:
  `htrcli click "#back-3"`, `htrcli click "#next-2"`, then
  `htrcli --json text "#review tr[data-answer=tooling] .v"`. A value there can
  only come from the model. To check that a `:checked` restore assertion is
  meaningful, break the restore on a scratch copy of the page and confirm the
  assertion fails.
- **A multi-select must accumulate.** Ticking two boxes and asserting the field
  shows only one is a real failure; assert the full joined value, not a
  substring, or a last-write-wins bug reads as correct.

Validate at the exact boundary the page claims (a "10 characters minimum" needs
9 refused **and** 10 accepted), and prove a submission is refused twice by
clicking Submit again and re-reading the record count.

### Docs — edit and share (B05)

The editing surface is a contenteditable, not an `<input>`: `fill` is not the
verb. Type into the surface, and use `press` for formatting (headings, lists).

```bash
htrcli click "#doc-surface"                   # focus the document body
htrcli type "#doc-surface" "New paragraph."
htrcli press "Enter"
htrcli text "#doc-surface"                    # read back
```

Share opens a dialog: fill the people field, then confirm the dialog reports
the new permission. `pick` is the verb for a share-to combobox on either
transport; if it fails, click the field, type the address, and click the matching option.

### Sheets — data entry and formulas (B06)

Cells are contenteditable. `fill` replaces a cell's content (correct for a
cell); `type` appends (wrong for a cell).

```bash
htrcli click '[data-col="A"][data-row="1"]'
htrcli fill '[data-col="A"][data-row="1"]' "Widget"
htrcli fill '[data-col="B"][data-row="1"]' "12"
htrcli text '[data-col="A"][data-row="1"]'   # read back
```

Cell navigation is keyboard-driven: `press "Tab"` moves right, `press "Enter"`
moves down. Read the grid back as a table when you need the values:

```bash
htrcli extract table "#grid"
```

`extract table` never drops a data row: only a `<thead>` row or an all-`<th>`
first row is treated as a header row. A grid made of `<td>` cells — like this
Sheets fixture — has no implied header, so every row comes back as data and
columns are named `col1`, `col2`, … from the widest row. (Previously a
`<td>`-only first row was silently consumed as column headers, losing its
values; benchmark scenario S06 now guards this.)

A formula cell is typed like any other cell (`=SUM(A1:A9)`); the computed
value is what the grid shows after the sheet recalculates — read it back
before trusting it.

### Tasks — todo lists and reminders (B04)

Google Tasks has **two ways** to add a task, and they need different verbs.

**Quick-add**: one field. The whole task, including its date, is typed into
it and committed with `Enter`.

```bash
htrcli type "#quick-add" "Send the report 10/22/2026 5pm"
htrcli press "Enter"          # commit — the field is not submitted by typing
```

**Full form**: a details panel, and the date is chosen from a **popover grid
of day buttons** — there is no date field to type into. Click the trigger,
then click the day.

```bash
htrcli click "#show-details"   # reveal the panel
htrcli fill "#task-title" "Book the room"
htrcli click "#date-trigger"   # open the date popover
htrcli click "#day-grid button[data-day='2026-10-23']"
htrcli attr "#date-trigger" "data-due"   # read the chosen date back
htrcli click "#save"
```

**The checkbox is an ARIA checkbox**, not an `<input type=checkbox>`: it is a
`<div role="checkbox" aria-checked="false">`. `check` / `uncheck` drive
`aria-checked` and dispatch a click so the app's own handler runs. They are
idempotent — the state ends up as asked either way.

```bash
htrcli check   "#task-list [role=checkbox]"
htrcli uncheck "#task-list [role=checkbox]"
htrcli attr    "#task-list [role=checkbox]" "aria-checked"   # read back
```

A task's state usually lives in **attributes**, not in text, so `extract list`
must be told to read attributes:

```bash
# "@data-due"      the item's OWN attribute
# "@.link@href"    a DESCENDANT's attribute (selector@attribute)
# "[data-due]"     an attribute value — a descendant match, else the item itself
# ".title"         a descendant's TEXT
htrcli extract list "#task-list .task" \
  --fields "title:.title,due:@data-due"
```

A pure attribute selector (`[data-due]`) returns the attribute's **value**,
not the matched element's text. A plain selector (`.title`) returns the
descendant's text; a descendant wins over the item itself.

### Booking (B07)

Date pickers, seat maps and payment. Fill the search form, read the available
slots back, pick one, and **stop before any card entry** — a benchmark run
must never enter payment details. Book a clearly-labelled test slot and
cancel it after capturing the confirmation number.

### Expense report — line items + receipt upload (B09)

Two things make an expense form different from a plain form: the line items
are added dynamically, and the receipt is a file.

**Line items.** Adding a row re-renders the table, so wait for the NEW row's
field before filling it. Give each row a stable field (`#amount-1`,
`#amount-2`) and read the running total back — that is the real check that
every row landed.

```bash
htrcli fill "#date-1" "10/22/2026"
htrcli select "#category-1" "travel"     # option VALUE, not the label
htrcli fill "#amount-1" "125.50"
htrcli text "#total-display"             # 125.50

htrcli click "#add-line"
htrcli wait --selector "#date-2" --timeout 5000
htrcli fill "#date-2" "10/23/2026"
htrcli select "#category-2" "meals"
htrcli fill "#amount-2" "42.75"
htrcli text "#total-display"             # 168.25
```

**Receipt.** `upload` sets the files on a real `<input type=file>` without an
OS picker. It takes a **path on disk**, so pass an absolute path (or a
`${VAR}` the scenario runner expands). Read the filename back to prove the
file was attached — a file input that was never set looks identical to one
that was.

```bash
htrcli upload "#receipt" "/abs/path/receipt.txt"
htrcli text "#receipt-name"              # receipt.txt
htrcli text "#receipt-size"              # 62
```

Then submit and capture the reference:

```bash
htrcli click "#submit"
htrcli --json attr "#confirm" "data-ref" # EXR-700001
htrcli --json attr "#confirm" "data-total"  # 168.25
```

`upload` **replaces** any existing selection. To attach several files, pass a
comma-separated list: `upload "#receipt" "a.pdf,b.pdf"`. It works over both
transports; the Chrome/CDP path uses `DOM.setFileInputFiles`, the extension
path sends the bytes.

### File management — upload, move, share (B10)

Cloud drives (Drive/OneDrive/Dropbox) combine three actions that each need a
different verb: upload, move, share.

**Move with a click, not a drag.** Most drives implement "move to folder" as
native HTML5 drag-and-drop, which is **not synthesized** and will silently do
nothing. Look for the click-based path instead — usually a per-file "Move to"
menu or a folder `<select>`. Prefer that:

```bash
htrcli select "tr[data-name='report.txt'] select.folder" "projects"
htrcli attr  "tr[data-name='report.txt']" "data-folder"   # projects
```

**Share is usually a DOM dialog, not a native one.** Click the row's Share
button, wait for the dialog, read the link back with `value` (an `<input>`
link has no text content), choose the permission, then apply:

```bash
htrcli click "tr[data-name='report.txt'] button.share"
htrcli wait --selector "#share-modal.visible" --timeout 5000
htrcli --json value "#share-link"          # https://files.example/s/ABC123
htrcli select "#share-permission" "edit"   # option VALUE, not the label
htrcli click "#share-done"
htrcli --json attr "tr[data-name='report.txt']" "data-permission"  # edit
```

Use `value` for the link, not `text` — reading `text` on an `<input>` returns
its label/hint, not what it contains. Only use `dialog handle` when the page
raises a **native** `alert`/`confirm`; a styled modal is ordinary DOM.

**Prove the rest of the page did not change.** A file manager is a shared
list, so assert an untouched row still has its original folder/permission —
that catches a selector that matched the wrong row.

## Common workflows

### Log in to a site

```bash
htrcli open https://example.com/login
htrcli find "input[name=email]"          # verify the form is there
htrcli fill "input[name=email]" "user@example.com"
htrcli fill "input[name=password]" "password123"
htrcli click "button[type=submit]"
htrcli page                               # verify URL changed to dashboard
```

### Fill a multi-step form

```bash
htrcli open https://example.com/apply
htrcli find "#personal-info"              # confirm step 1 is loaded

# Step 1: Personal info
htrcli fill "input[name=firstName]" "John"
htrcli fill "input[name=lastName]" "Doe"
htrcli fill "input[name=email]" "john@example.com"
htrcli click "button.next"

# Step 2: Address (page is fully loaded before the next fill runs)
htrcli find "#address"
htrcli fill "input[name=street]" "123 Main St"
htrcli fill "input[name=city]" "Springfield"
htrcli click "button.submit"
```

### Extract data from a page

```bash
htrcli open https://example.com/products
# Pull every product card's name + price
htrcli eval "JSON.stringify(Array.from(document.querySelectorAll('.product')).map(el => ({name: el.querySelector('.name')?.textContent, price: el.querySelector('.price')?.textContent})))"
```

### Take documentation screenshots

```bash
htrcli open https://example.com/dashboard
htrcli screenshot documentation.png       # viewport
htrcli screenshot --full-page full.png    # full page
htrcli screenshot --annotate "#header,#sidebar,#main"  # annotated
```

### Debug a failing page

```bash
htrcli page                              # check current URL, title, readyState
htrcli eval "document.querySelector('.error')?.textContent"  # check for errors
htrcli screenshot debug.png               # visual state
htrcli find "input[name=email]"           # verify the form is in the DOM
```

### Use refs for repeated interaction

```bash
htrcli find "#login-form" --ref          # mint @e3
htrcli find @e3                          # re-inspect
htrcli fill @e3 "admin"                  # use as a target
```

## Troubleshooting

### "No tabs connected"

The HTR NControl extension must be open and connected to the server (or CDP
transport must be active).

1. Open Chrome/Firefox with the extension installed
2. Click the extension icon or open the side panel
3. Ensure remote control is enabled
4. Check: `htrcli health` should show connected tabs > 0

### "403 Forbidden"

Token mismatch. Check the token matches what the server displayed on startup:

```bash
htrcli config show                        # show current config
htrcli health                             # test connection
```

### `browser start` says "Chrome (pid N) did not answer on port"

Usually a leftover from a Chrome that died without cleaning up (crash, reboot).
htrcli removes a stale `~/.htrcli/chrome-profile/SingletonLock` automatically
when its owner pid is dead **on this host** — a lock whose `<hostname>` belongs
to another machine (shared/synced profile dir) is left untouched — and kills
the unreachable Chrome it just spawned.
If it still fails, check nothing else holds the profile or the CDP port:

```bash
htrcli browser status
readlink ~/.htrcli/chrome-profile/SingletonLock   # hostname-<pid>; is that pid alive?
lsof -nP -iTCP:9333 -sTCP:LISTEN
```

If the port answers but `browser.json`'s recorded PID is stale, `browser start`
adopts the real listener PID (so `browser stop` can still kill it). If it cannot
identify the listener, it refuses to write a bogus PID and reports the error.

### Self-signed https (`net::ERR_CERT_AUTHORITY_INVALID`)

CDP Chrome uses its own profile with no trusted dev certs. Point htrcli at a
wrapper that adds `--ignore-certificate-errors`:

```bash
printf '#!/bin/sh\nexec "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --ignore-certificate-errors "$@"\n' > ~/.htrcli/chrome-ignore-certs.sh
chmod +x ~/.htrcli/chrome-ignore-certs.sh
htrcli config set-chrome-path ~/.htrcli/chrome-ignore-certs.sh
htrcli browser stop && htrcli browser start --headless
```

### "Connection refused"

Server not running. Start the daemon:

```bash
htrcli serve
```

### Element not found / not actionable

An error like `Element "..." was not found (waited 5000ms for it to become
actionable)` means the selector never resolved, was hidden, or was disabled.

1. Confirm the element is in the DOM: `htrcli find <selector>`
2. Take a screenshot: `htrcli screenshot debug.png`
3. If the element appears after a delay, the auto-wait should handle it;
   if you need longer than 5s, use `--timeout`
4. For lazy-loading content, try `htrcli scroll down` first

### Stale ref after page navigation

Refs (`@eN`) are tied to the DOM element at the time they were minted.
Page transitions invalidate them. Re-mint the ref with `find <selector> --ref`
after the page loads.

## Full reference

### Commands

| Command | Description |
|---------|-------------|
| `htrcli health` | Check server connection |
| `htrcli config set-server <url>` | Set server URL |
| `htrcli config set-token <token>` | Set bearer token |
| `htrcli config set-extension-id <id>` | Set extension ID (for tray reinstall) |
| `htrcli config set-transport <type>` | Set default transport (ext/cdp) |
| `htrcli config set-cdp-port <port>` | Set CDP debugging port |
| `htrcli config set-chrome-path <path>` | Set Chrome binary path |
| `htrcli config set-chrome-args [arg...]` | Set extra Chrome args for htrcli-launched Chrome (no args clears) |
| `htrcli config set-amo-api-key <key>` | Set AMO API key |
| `htrcli config set-amo-api-secret <secret>` | Set AMO API secret |
| `htrcli config show` | Show current config |
| `htrcli install` | Register as native messaging host |
| `htrcli serve` | Start native messaging daemon (:3845) |
| `htrcli tabs list [--browser chrome\|firefox]` | List connected tabs, optionally one browser (`--browser chrome` also appends a Firefox table) |
| `htrcli tabs get <id> [--browser chrome\|firefox]` | Get tab info |
| `htrcli tabs new <url> [--browser chrome\|firefox]` | Open a URL in a new tab; prints its ID and browser |
| `htrcli tabs close <id> [--browser chrome\|firefox]` | Close a tab |
| `htrcli open <url>` | Navigate to URL |
| `htrcli back [steps]` | Browser back — 1 step or N steps (`back 3` loops sequentially, reports partial progress) |
| `htrcli forward [steps]` | Browser forward — 1 step or N steps |
| `htrcli reload` | Reload page |
| `htrcli screenshot [path]` | Take screenshot (viewport, --full-page, --annotate) |
| `htrcli page` | Get page info |
| `htrcli click <sel>` | Click element |
| `htrcli dblclick <sel>` | Double-click element |
| `htrcli fill <sel> <val>` | Clear and fill input |
| `htrcli type <sel> <val>` | Append text to input |
| `htrcli hover <sel>` | Hover element |
| `htrcli press <key>` | Press key (keyDown + keyUp) |
| `htrcli keydown <key>` | Key down only (hold; `keyup` to release, stateless, `--cdp` supported) |
| `htrcli keyup <key>` | Key up only |
| `htrcli mousedown <sel>` | Press mouse button down (`<sel>` or `xy=X,Y` or `@eN`, `--cdp` supported) |
| `htrcli mouseup <sel>` | Release mouse button |
| `htrcli mousemove <sel>` | Move mouse to element/coords (no button) |
| `htrcli drag <src> <dst>` | Drag source → target (`xy=`/`@eN`/selector, `--steps 1..100` `--delay 0..2000ms`, `--button` (default left), pointer/mouse only, no native DnD) |
| `htrcli select <sel> <val>` | Select dropdown option |
| `htrcli check <sel>` | Check checkbox |
| `htrcli uncheck <sel>` | Uncheck checkbox |
| `htrcli scroll <dir> [px]` | Scroll page |
| `htrcli clear <sel>` | Clear input field |
| `htrcli find <sel>` | Find element info |
| `htrcli findAll <sel>` | Find all elements matching selector (viewport only) |
| `htrcli collect <sel>` | Collect every match in a virtualized list (scrolls) |
| `htrcli extract table\|list <sel>` | Extract structured data (table rows / list items); `--fields "name:sel,due:@attr"`; `--container` when the selector names a wrapper |
| `htrcli text <sel>` | Get text content |
| `htrcli value <sel>` | Get input value |
| `htrcli attr <sel> <attr>` | Get attribute |
| `htrcli html <sel>` | Get innerHTML |
| `htrcli snapshot` | Accessibility snapshot tree with refs |
| `htrcli eval <js>` | Execute JavaScript (page main world) |
| `htrcli command <json>` | Send raw JSON command |
| `htrcli --cdp cdp <Domain.method> [params-json]` | Send one raw DevTools Protocol method (--cdp only; stateless per call) |
| `htrcli fetch <url>` | Fetch URL via background (includes cookies) |
| `htrcli printpdf <path>` | Print page to PDF via the extension path (no save-as prompt) |
| `htrcli upload <sel> <file>` | Set files on a file input (no file picker) |
| `htrcli console read` | Read buffered console events |
| `htrcli console watch` | Stream console events until timeout |
| `htrcli network read` | Read buffered network requests |
| `htrcli network watch` | Stream network entries until timeout |
| `htrcli network wait` | Block until a matching request completes |
| `htrcli wait` | Block until a DOM condition holds (--selector/--text/--url) |
| `htrcli retry -- <cmd>` | Run a subcommand with exponential-backoff retries (opt-in, loud) |
| `htrcli bench run <file>` | Run a benchmark scenario file and write a JSON report |
| `htrcli network mock` | Mock responses for matching requests |
| `htrcli network block` | Block (fail) matching requests |
| `htrcli network unmock` | Remove mock/block rules |
| `htrcli dialog handle` | Arm dialog handling policy |
| `htrcli dialog list` | List handled dialogs |
| `htrcli browser start` | Launch CDP-controlled Chrome |
| `htrcli browser stop` | Kill managed Chrome |
| `htrcli browser status` | Probe CDP port |
| `htrcli browser hide` | Minimize CDP browser window |
| `htrcli browser show` | Restore CDP browser window |
| `htrcli context list` | List named browser contexts |
| `htrcli record start` | Start video recording (CDP only) |
| `htrcli record stop` | Stop recording and encode to MP4 |
| `htrcli recordings start` | Start a session recording (Chrome + Firefox) |
| `htrcli recordings stop` | Stop the current session recording |
| `htrcli recordings status` | Show whether a session recording is live |
| `htrcli recordings list` | List session recordings (newest first, paginated) |
| `htrcli recordings get <id>` | Print a session's steps + annotations as JSON |
| `htrcli recordings export <id> <file>` | Write a session (with screenshots) as JSON, ZIP bundle, or Markdown |
| `htrcli recordings delete <id>` | Delete a stored session recording |
| `htrcli trace export` | Export debug trace bundle (zip) |
| `htrcli publish` | Build + sign + submit to addons.mozilla.org |

### Global flags

| Flag | Description |
|------|-------------|
| `--server <url>` | Server URL (overrides config) |
| `--token <token>` | Bearer token (overrides config) |
| `--json` | Raw JSON output |
| `--tab <id>` | Target specific tab |
| `--timeout <ms>` | Command timeout (default: 30000) |
| `--transport <type>` | Transport: ext (default) or cdp |
| `--cdp` | Shorthand for --transport cdp |
| `--context <name>` | Named browser context |

### Environment variables

| Variable | Description |
|----------|-------------|
| `HTRCLI_SERVER` | Server URL |
| `HTRCLI_TOKEN` | Bearer token |
| `HTR_PORT` | Daemon port (default: 3845) |
| `HTR_BEARER_TOKEN` | Daemon bearer token |
| `AMO_API_KEY` / `HTRCLI_AMO_API_KEY` | AMO API key for publishing |
| `AMO_API_SECRET` / `HTRCLI_AMO_API_SECRET` | AMO API secret for publishing |
