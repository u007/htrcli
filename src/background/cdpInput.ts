/**
 * Trusted (CDP) input dispatch for click / pressKey / type.
 *
 * On Chrome, `chrome.debugger` lets us synthesize *trusted* input events via
 * the CDP `Input` domain so default browser actions fire (Enter submits forms,
 * clicks pass `event.isTrusted`, focus/selection behave natively). The content
 * script's job is only *preparation* (`prepareClick` / `prepareKeys` internal
 * actions): wait for the element to be actionable, scroll it into view, focus
 * it, and report coordinates / focus state. This module does the rest.
 *
 * Attach/detach follows the existing convention in `handleDebuggerEval`:
 * attach, dispatch, detach in a finally-style path. If attach fails (DevTools
 * open on the tab, or another client attached) the command fails loudly — it
 * does NOT quietly fall back to synthetic events.
 *
 * The CDP `send` and content-script `prepare` steps are injectable so the
 * event-sequence construction can be unit-tested without a real debugger.
 */

import type { Command, CommandResult } from "../types/commands";
import { HeldInput, isMacPlatform, type KeyStep } from "../utils/heldInput";
import { resolveMouseButton } from "../utils/mouseButtons";
import { attachShared, detachShared } from "./debuggerManager";

/**
 * Held modifiers and mouse buttons per tab, so `keydown Shift` stays in effect
 * for a later command, as it does in Playwright.
 */
const heldByTab = new Map<number, HeldInput>();

function heldFor(tabId: number): HeldInput {
	let held = heldByTab.get(tabId);
	if (!held) {
		held = new HeldInput();
		heldByTab.set(tabId, held);
	}
	return held;
}

/** Drops a closed tab's held keys and buttons. */
export function forgetHeldInput(tabId: number): void {
	heldByTab.delete(tabId);
}

/** Actions dispatched as trusted CDP input on Chrome. */
export const CDP_INPUT_ACTIONS = new Set<Command["action"]>([
	"click",
	"dblclick",
	"rightclick",
	"pressKey",
	"keyDown",
	"keyUp",
	"mouseDown",
	"mouseUp",
	"mouseMove",
	"drag",
	"type",
]);

/** CDP `Input.*` sender. Mirrors the `CdpSend` used by `cdpEval`. */
export type CdpInputSender = (
	method: string,
	params: Record<string, unknown>,
) => Promise<unknown>;

/** Resolves the prepared payload reported by the content script. */
export type PrepareSender = (command: Command) => Promise<{
	x?: number;
	y?: number;
	focused?: boolean;
	/** Targetless prepareKeys only: whether the focused element accepts text. */
	editable?: boolean;
}>;

export interface CdpDispatchDeps {
	/** Injected CDP sender (test seam). When omitted, `chrome.debugger` is used. */
	send?: CdpInputSender;
	/** Injected prepare sender (test seam). When omitted, a real content-script
	 *  `EXECUTE_COMMAND` message is sent. */
	prepare?: PrepareSender;
}

/**
 * Thrown by the default prepare path when the content script isn't ready to
 * receive the `prepareClick`/`prepareKeys` message, so the caller can inject it
 * and retry.
 */
export class ContentScriptNotReadyError extends Error {
	constructor(message = "content script not ready") {
		super(message);
		this.name = "ContentScriptNotReadyError";
	}
}

// ─── Default (real) implementations ────────────────────────────────

function defaultSend(tabId: number): CdpInputSender {
	return (method, params) =>
		chrome.debugger.sendCommand({ tabId }, method, params);
}

async function defaultPrepare(
	tabId: number,
	command: Command,
): Promise<{ x?: number; y?: number; focused?: boolean; editable?: boolean }> {
	const result = await new Promise<CommandResult | null>((resolve) => {
		chrome.tabs.sendMessage(
			tabId,
			{ type: "EXECUTE_COMMAND", command },
			(response: CommandResult) => {
				if (chrome.runtime.lastError) {
					resolve(null);
					return;
				}
				resolve(response);
			},
		);
	});
	if (!result) {
		throw new ContentScriptNotReadyError(
			`content script not ready on tab ${tabId}`,
		);
	}
	if (!result.success) {
		throw new Error(result.error ?? "element preparation failed");
	}
	return (result.data ?? {}) as {
		x?: number;
		y?: number;
		focused?: boolean;
		editable?: boolean;
	};
}

/**
 * Run `fn` with a CDP sender. When an injected sender is provided (tests or
 * callers that already own the attach), no real attach/detach happens.
 * Otherwise attach to the tab, dispatch, and detach in a finally path — and if
 * attach fails (DevTools open / another client attached) surface the error
 * verbatim rather than silently downgrading to synthetic input.
 */
async function runWithDebugger(
	tabId: number,
	injected: CdpInputSender | undefined,
	fn: (send: CdpInputSender) => Promise<void>,
): Promise<void> {
	if (injected) {
		await fn(injected);
		return;
	}
	const target = { tabId };
	try {
		await attachShared(target.tabId);
	} catch (err) {
		throw new Error(
			`Failed to attach debugger for trusted input (is DevTools open on this tab, or another debugger client attached?): ${
				err instanceof Error ? err.message : String(err)
			}`,
		);
	}
	try {
		await fn(defaultSend(tabId));
	} finally {
		// detachShared already catches and logs a failed detach.
		await detachShared(target.tabId);
	}
}

// ─── Dispatchers ───────────────────────────────────────────────────

/**
 * Trusted click. Asks the content script to `prepareClick` (element wait +
 * scroll), then attaches and dispatches `mousePressed` + `mouseReleased` at the
 * reported viewport-center coordinates. `rightclick` uses button "right";
 * `dblclick` uses `clickCount: 2` (single press/release pair per CDP convention).
 */
export async function dispatchCdpClick(
	tabId: number,
	command: Command,
	deps: CdpDispatchDeps = {},
): Promise<CommandResult> {
	const prepare = deps.prepare ?? ((c) => defaultPrepare(tabId, c));
	// Literal `xy=` coordinates bypass the content script's element lookup, which
	// has no coordinate strategy, exactly as the other CDP mouse paths do.
	const coords = await resolveCoords(command.target, prepare, command);

	// `click` and `dblclick` take the button option; `rightclick` keeps its fixed
	// right button, as Playwright does.
	const name =
		command.action === "rightclick"
			? "right"
			: ((command.options?.button as string | undefined) ?? "left");
	const spec = resolveMouseButton(name);
	const clickCount = command.action === "dblclick" ? 2 : 1;
	const held = heldFor(tabId);

	await runWithDebugger(tabId, deps.send, async (send) => {
		await send("Input.dispatchMouseEvent", {
			type: "mousePressed",
			x: coords.x,
			y: coords.y,
			button: spec.name,
			clickCount,
			buttons: held.buttonsMask() | spec.buttonsBit,
			modifiers: held.modifierMask(),
		});
		await send("Input.dispatchMouseEvent", {
			type: "mouseReleased",
			x: coords.x,
			y: coords.y,
			button: spec.name,
			clickCount,
			buttons: held.buttonsMask(),
			modifiers: held.modifierMask(),
		});
	});

	return { id: command.id, success: true, data: { x: coords.x, y: coords.y } };
}

function literalCoords(
	target: Command["target"],
): { x: number; y: number } | undefined {
	if (target && typeof target.x === "number" && typeof target.y === "number") {
		return { x: target.x, y: target.y };
	}
	return undefined;
}

function requirePreparedCoords(
	coords: Awaited<ReturnType<PrepareSender>>,
	errorMessage: string,
): { x: number; y: number } {
	if (typeof coords.x !== "number" || typeof coords.y !== "number") {
		throw new Error(errorMessage);
	}
	return { x: coords.x, y: coords.y };
}

async function resolveCoords(
	target: Command["target"],
	prepare: PrepareSender,
	command: Command,
	errorMessage = "prepareClick did not return viewport coordinates",
): Promise<{ x: number; y: number }> {
	// Literal viewport coordinates via xy=100,200 bypass element lookup
	const literal = literalCoords(target);
	if (literal) {
		if (command.options?.frame !== undefined) {
			throw new Error(
				"coordinate targets do not support options.frame; target an element inside the frame",
			);
		}
		return literal;
	}

	return requirePreparedCoords(
		await prepare({
			action: "prepareClick",
			id: command.id,
			target,
			options: command.options,
		}),
		errorMessage,
	);
}

export async function dispatchCdpMouseDown(
	tabId: number,
	command: Command,
	deps: CdpDispatchDeps = {},
): Promise<CommandResult> {
	const prepare = deps.prepare ?? ((c) => defaultPrepare(tabId, c));
	const coords = await resolveCoords(command.target, prepare, command);
	const spec = resolveMouseButton(
		(command.options?.button as string | undefined) ?? "left",
	);
	const next = heldFor(tabId).clone();
	const buttons = next.holdButton(spec.name);
	await runWithDebugger(tabId, deps.send, async (send) => {
		await send("Input.dispatchMouseEvent", {
			type: "mousePressed",
			x: coords.x,
			y: coords.y,
			button: spec.name,
			clickCount: 1,
			buttons,
			modifiers: next.modifierMask(),
		});
	});
	heldByTab.set(tabId, next);
	return { id: command.id, success: true, data: { x: coords.x, y: coords.y } };
}

export async function dispatchCdpMouseUp(
	tabId: number,
	command: Command,
	deps: CdpDispatchDeps = {},
): Promise<CommandResult> {
	const prepare = deps.prepare ?? ((c) => defaultPrepare(tabId, c));
	const coords = await resolveCoords(command.target, prepare, command);
	const spec = resolveMouseButton(
		(command.options?.button as string | undefined) ?? "left",
	);
	const next = heldFor(tabId).clone();
	const buttons = next.releaseButton(spec.name);
	await runWithDebugger(tabId, deps.send, async (send) => {
		await send("Input.dispatchMouseEvent", {
			type: "mouseReleased",
			x: coords.x,
			y: coords.y,
			button: spec.name,
			clickCount: 1,
			buttons,
			modifiers: next.modifierMask(),
		});
	});
	heldByTab.set(tabId, next);
	return { id: command.id, success: true, data: { x: coords.x, y: coords.y } };
}

export async function dispatchCdpMouseMove(
	tabId: number,
	command: Command,
	deps: CdpDispatchDeps = {},
): Promise<CommandResult> {
	const prepare = deps.prepare ?? ((c) => defaultPrepare(tabId, c));
	const coords = await resolveCoords(command.target, prepare, command);
	const held = heldFor(tabId);
	await runWithDebugger(tabId, deps.send, async (send) => {
		await send("Input.dispatchMouseEvent", {
			type: "mouseMoved",
			x: coords.x,
			y: coords.y,
			button: held.lastPressed() ?? "none",
			clickCount: 0,
			buttons: held.buttonsMask(),
			modifiers: held.modifierMask(),
		});
	});
	return { id: command.id, success: true, data: { x: coords.x, y: coords.y } };
}

export async function dispatchCdpDrag(
	tabId: number,
	command: Command,
	deps: CdpDispatchDeps = {},
): Promise<CommandResult> {
	const prepare = deps.prepare ?? ((c) => defaultPrepare(tabId, c));
	const src = await resolveCoords(command.target, prepare, command);
	const destination = command.options?.endTarget ?? command.options?.target;
	let destTarget: Command["target"];
	if (destination && typeof destination === "object") {
		destTarget = destination as Command["target"];
	} else if (typeof command.value === "string" && command.value.length > 0) {
		destTarget = { selector: command.value };
	} else {
		throw new Error(
			"drag requires a destination selector (value or options.endTarget)",
		);
	}
	const dest = await resolveCoords(
		destTarget,
		prepare,
		{ ...command, action: "prepareClick", target: destTarget },
		"prepareClick did not return viewport coordinates for drag destination",
	);
	const spec = resolveMouseButton(
		(command.options?.button as string | undefined) ?? "left",
	);
	const steps = Math.max(
		1,
		Math.min(100, Math.floor((command.options?.steps as number) ?? 5)),
	);
	const delay = Math.max(
		0,
		Math.min(2000, Math.floor((command.options?.delay as number) ?? 0)),
	);
	// Playwright's drag is mouse.down, moves, mouse.up, so the button is held
	// and released like any other. Held buttons on the tab keep their state.
	const next = heldFor(tabId).clone();
	const pressed = next.holdButton(spec.name);
	const released = next.releaseButton(spec.name);
	const modifiers = next.modifierMask();
	await runWithDebugger(tabId, deps.send, async (send) => {
		await send("Input.dispatchMouseEvent", {
			type: "mousePressed",
			x: src.x,
			y: src.y,
			button: spec.name,
			clickCount: 1,
			buttons: pressed,
			modifiers,
		});
		for (let i = 1; i <= steps; i++) {
			const t = i / steps;
			const x = src.x + (dest.x - src.x) * t;
			const y = src.y + (dest.y - src.y) * t;
			await send("Input.dispatchMouseEvent", {
				type: "mouseMoved",
				x,
				y,
				button: spec.name,
				clickCount: 0,
				buttons: pressed,
				modifiers,
			});
			if (delay > 0) await new Promise((r) => setTimeout(r, delay));
		}
		await send("Input.dispatchMouseEvent", {
			type: "mouseReleased",
			x: dest.x,
			y: dest.y,
			button: spec.name,
			clickCount: 1,
			buttons: released,
			modifiers,
		});
	});
	heldByTab.set(tabId, next);
	return { id: command.id, success: true, data: { from: src, to: dest } };
}

/** CDP `Input.dispatchKeyEvent` params for one planned key step. */
function cdpKeyParams(step: KeyStep): Record<string, unknown> {
	const { descriptor } = step;
	const isDown = step.type === "keyDown";
	return {
		type: step.type,
		key: descriptor.key,
		code: descriptor.code,
		windowsVirtualKeyCode: descriptor.windowsVirtualKeyCode,
		modifiers: step.modifiers,
		...(isDown && descriptor.text !== undefined
			? { text: descriptor.text }
			: {}),
		// Chromium runs macOS editing shortcuts (Cmd+C etc.) only when told to.
		...(isDown && isMacPlatform() && step.commands.length > 0
			? { commands: step.commands }
			: {}),
	};
}

export async function dispatchCdpKeyDown(
	tabId: number,
	command: Command,
	deps: CdpDispatchDeps = {},
): Promise<CommandResult> {
	const value = command.value;
	if (typeof value !== "string" || value.length === 0) {
		throw new Error("keyDown requires a non-empty key value");
	}
	const prepare = deps.prepare ?? ((c) => defaultPrepare(tabId, c));
	await prepare({
		action: "prepareKeys",
		id: command.id,
		target: command.target,
		options: command.options,
	});
	const next = heldFor(tabId).clone();
	const steps = next.keyDown(value);
	await runWithDebugger(tabId, deps.send, async (send) => {
		for (const step of steps) {
			await send("Input.dispatchKeyEvent", cdpKeyParams(step));
		}
	});
	heldByTab.set(tabId, next);
	return { id: command.id, success: true };
}

export async function dispatchCdpKeyUp(
	tabId: number,
	command: Command,
	deps: CdpDispatchDeps = {},
): Promise<CommandResult> {
	const value = command.value;
	if (typeof value !== "string" || value.length === 0) {
		throw new Error("keyUp requires a non-empty key value");
	}
	const prepare = deps.prepare ?? ((c) => defaultPrepare(tabId, c));
	await prepare({
		action: "prepareKeys",
		id: command.id,
		target: command.target,
		options: command.options,
	});
	const next = heldFor(tabId).clone();
	const steps = next.keyUp(value);
	await runWithDebugger(tabId, deps.send, async (send) => {
		for (const step of steps) {
			await send("Input.dispatchKeyEvent", cdpKeyParams(step));
		}
	});
	heldByTab.set(tabId, next);
	return { id: command.id, success: true };
}

/**
 * Trusted key press. `prepareKeys` (element wait + focus), then attaches and
 * dispatches `keyDown` (with `text` for printable keys) + `keyUp`, built from
 * the `resolveKey` descriptor.
 */
export async function dispatchCdpKey(
	tabId: number,
	command: Command,
	deps: CdpDispatchDeps = {},
): Promise<CommandResult> {
	const value = command.value;
	if (typeof value !== "string" || value.length === 0) {
		throw new Error("pressKey requires a non-empty key value");
	}
	const prepare = deps.prepare ?? ((c) => defaultPrepare(tabId, c));
	await prepare({
		action: "prepareKeys",
		id: command.id,
		target: command.target,
		options: command.options,
	});

	const next = heldFor(tabId).clone();
	const steps = next.press(value);
	await runWithDebugger(tabId, deps.send, async (send) => {
		for (const step of steps) {
			await send("Input.dispatchKeyEvent", cdpKeyParams(step));
		}
	});
	heldByTab.set(tabId, next);

	return { id: command.id, success: true };
}

/**
 * Trusted type. `prepareKeys` (element wait + focus), then attaches and
 * dispatches a single `Input.insertText` with the whole string — matching how
 * IMEs insert text, so no per-character key events are needed for value entry.
 */
export async function dispatchCdpType(
	tabId: number,
	command: Command,
	deps: CdpDispatchDeps = {},
): Promise<CommandResult> {
	const value = command.value;
	if (typeof value !== "string") {
		throw new Error("type requires a string value");
	}

	const prepare = deps.prepare ?? ((c) => defaultPrepare(tabId, c));
	const prepared = await prepare({
		action: "prepareKeys",
		id: command.id,
		target: command.target,
		options: command.options,
	});
	// Input.insertText into a non-editable focus is accepted and silently dropped,
	// so a targetless type must check the focus before sending any text.
	if (!command.target && prepared.editable !== true) {
		throw new Error("type without a target needs a focused editable element");
	}

	await runWithDebugger(tabId, deps.send, async (send) => {
		await send("Input.insertText", { text: value });
	});

	return { id: command.id, success: true };
}

/**
 * Route a command to the correct trusted-input dispatcher by action. Used by
 * both the native-host relay (`sendCommandToTab`) and the WS-path background
 * handler (`CDP_INPUT`).
 */
/**
 * CDP-injected mouse/key events only reach a tab that is actually rendered:
 * on a background tab, `Input.dispatchMouseEvent`/`dispatchKeyEvent` ack
 * successfully but the page never sees the events (verified live —
 * `Input.insertText` works on background tabs, dispatched events do not).
 * So before dispatching trusted input, make the target tab active in its
 * window. The short delay lets the renderer un-throttle before the events
 * are injected.
 */
// Chrome drops trusted presses while the window is minimized. A covered or
// unfocused window still takes them (checked 2026-12-08: visibilityState stayed
// "visible"), so only a minimized window is restored. Focusing every command
// would pull the window forward on each click.
export async function ensureTabActive(tabId: number): Promise<void> {
	const tab = await chrome.tabs.get(tabId);
	const win = await chrome.windows.get(tab.windowId);
	const minimized = win.state === "minimized";
	if (tab.active && !minimized) return;
	if (!tab.active) await chrome.tabs.update(tabId, { active: true });
	if (minimized) {
		await chrome.windows.update(tab.windowId, {
			focused: true,
			state: "normal",
		});
	}
	await new Promise((r) => setTimeout(r, 150));
}

export async function dispatchCdpInput(
	tabId: number,
	command: Command,
	deps: CdpDispatchDeps = {},
): Promise<CommandResult> {
	// Injected senders (tests) skip activation — there is no real browser.
	if (!deps.send) {
		await ensureTabActive(tabId);
	}
	switch (command.action) {
		case "click":
		case "dblclick":
		case "rightclick":
			return dispatchCdpClick(tabId, command, deps);
		case "mouseDown":
			return dispatchCdpMouseDown(tabId, command, deps);
		case "mouseUp":
			return dispatchCdpMouseUp(tabId, command, deps);
		case "mouseMove":
			return dispatchCdpMouseMove(tabId, command, deps);
		case "drag":
			return dispatchCdpDrag(tabId, command, deps);
		case "pressKey":
			return dispatchCdpKey(tabId, command, deps);
		case "keyDown":
			return dispatchCdpKeyDown(tabId, command, deps);
		case "keyUp":
			return dispatchCdpKeyUp(tabId, command, deps);
		case "type":
			return dispatchCdpType(tabId, command, deps);
		default:
			throw new Error(
				`dispatchCdpInput: action "${command.action}" is not a CDP input action`,
			);
	}
}
