/**
 * Command Executor
 * Executes remote control commands on the page.
 * Receives commands from the content script message handler and performs actions.
 *
 * SECURITY NOTE: The "evaluate" action executes arbitrary JavaScript in the page context.
 * This is by design for browser automation, but callers must ensure proper authentication
 * is in place. The server enforces IP whitelist + bearer token auth by default.
 */

import type {
	BoundingBox,
	Command,
	CommandAction,
	CommandResult,
	PageInfo,
	RemoteElementInfo,
	SequenceStep,
	TargetSelector,
} from "../types/commands";
import { AIA_API_KEY } from "../utils/aiaConfig";
import { MODIFIER_BITS, resolveKey, resolveKeySpec } from "../utils/keyMap";
import { dispatchClickSequence } from "./clickSequence";
import { collectAll, type TruncationCause } from "./collectList";
import {
	findAllElements,
	findElement,
	getElementInfo,
	lookupRoot,
	waitForActionableElement,
	waitForElement,
	waitForScrollableActionableElement,
	withLookupRoot,
} from "./elementFinder";
import {
	isHTMLElement,
	isIFrameElement,
	isInputElement,
	isSelectElement,
	isTextAreaElement,
} from "./elementKind";
import { extractListFrom, extractTable } from "./extractData";
import { formatOptionList } from "./optionList";
import { type PickResult, pickOption } from "./pick";
import { assignRef, DetachedRefError } from "./refRegistry";
import { getSnapshot } from "./snapshot";
import { generateXPath } from "./xpathGenerator";

/**
 * Internal action used by the server to route a user's `evaluate` request
 * through the content script → background → CDP path. Mirrors the matching
 * `evaluateViaCdp` entry on the server side (`server/index.ts`). Using a
 * typed const here so a future rename on either side fails the TypeScript
 * build rather than silently breaking the case dispatch.
 */
const EVALUATE_VIA_CDP: CommandAction = "evaluateViaCdp";

/**
 * Actions relayed to the background for trusted (CDP) input on Chrome.
 * These are the only interaction actions whose default behavior benefits
 * from trusted events. `scrollTo`/`fill`/etc. keep their synthetic path
 * everywhere (they already produce correct results without `isTrusted`).
 */
const CDP_INPUT_RELAY_ACTIONS = new Set<CommandAction>([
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

/**
 * Whether the trusted (CDP) input path is available. On Chrome `chrome.debugger`
 * exists; on Firefox (and other browsers without it) it does not, so we keep the
 * synthetic path there. Guarded so an undeclared `chrome` (unit-test realm) is
 * also treated as unavailable.
 */
function cdpInputAvailable(): boolean {
	return (
		typeof chrome !== "undefined" && typeof chrome.debugger !== "undefined"
	);
}

/**
 * Relay a click/pressKey/type command to the background, which owns the
 * `chrome.debugger` connection and dispatches trusted CDP input. Returns the
 * background's `CommandResult`, or `null` when the background reports that CDP
 * input is unsupported (so the caller can fall back to the synthetic path).
 */
async function relayCdpInput(command: Command): Promise<CommandResult | null> {
	const response = await new Promise<CommandResult | null>((resolve) => {
		chrome.runtime.sendMessage(
			{ type: "CDP_INPUT", command },
			(result: CommandResult) => {
				if (chrome.runtime.lastError) {
					resolve(null);
					return;
				}
				resolve(result ?? null);
			},
		);
	});
	if (!response) return null;
	// The background signals "unsupported" (e.g. Firefox without the debugger)
	// with this sentinel in the error string — fall back to synthetic input.
	if (
		!response.success &&
		typeof response.error === "string" &&
		response.error.includes("CDP_INPUT_UNSUPPORTED")
	) {
		return null;
	}
	return response;
}

// ─── Main Entry Point ─────────────────────────────────────────────

/**
 * Execute a command and return a result.
 */
export async function executeCommand(command: Command): Promise<CommandResult> {
	const start = Date.now();

	try {
		const data = await executeAction(command);
		return {
			id: command.id,
			success: true,
			data,
			duration: Date.now() - start,
			pageInfo: getPageInfo(),
		};
	} catch (error) {
		return {
			id: command.id,
			success: false,
			error: error instanceof Error ? error.message : String(error),
			duration: Date.now() - start,
			pageInfo: getPageInfo(),
		};
	}
}

// ─── Action Router ─────────────────────────────────────────────────

/**
 * Assert target is present (for actions that require it).
 * Throws a descriptive error if missing.
 */
function requireTarget(
	target: TargetSelector | undefined,
	action: string,
): TargetSelector {
	if (!target) {
		throw new Error(
			`Action "${action}" requires a "target" selector in the command`,
		);
	}
	return target;
}

/**
 * Assert value is present (for actions that require it).
 * Throws a descriptive error if missing.
 */
function requireValue(value: string | undefined, action: string): string {
	if (value === undefined) {
		throw new Error(`Action "${action}" requires a "value" in the command`);
	}
	return value;
}

/**
 * Resolve the wait budget (ms) for an interaction action from its options.
 * Defaults to 5000ms (matching `waitForActionableElement`) and is capped at
 * 20000ms so a single action can never consume the whole transport budget.
 */
function waitTimeout(options?: Command["options"]): number {
	const t = options?.timeout;
	if (typeof t !== "number" || t <= 0) return 5000;
	return Math.min(t, 20000);
}

/**
 * Actions that resolve no element through the element finder, so an
 * `options.frame` cannot apply to them. They reject it rather than act on the
 * top document silently.
 */
const FRAME_UNSUPPORTED_ACTIONS = new Set<CommandAction>([
	"collectAll",
	"extractTable",
	"extractList",
	"screenshot",
	"highlight",
]);

/**
 * The document an action resolves elements in: the top document, or the
 * document of the `options.frame` iframe (a CSS selector in the top document).
 * Resolved once per command, so every lookup in the command shares one root.
 */
function resolveFrameRoot(options: Command["options"]): Document {
	const frame = options?.frame;
	if (frame === undefined) return document;
	if (typeof frame !== "string" || frame === "") {
		throw new Error("options.frame must be a non-empty CSS selector string");
	}
	const element = document.querySelector(frame);
	if (!element) {
		throw new Error(`frame ${frame} not found`);
	}
	if (!isIFrameElement(element)) {
		throw new Error(`frame ${frame} is not an <iframe>`);
	}
	let inner: Document | null = null;
	try {
		inner = element.contentDocument;
	} catch (error) {
		// Cross-origin frames throw on access in some browsers and return null in
		// others. Both mean the same thing here, so both take the error below.
		console.debug("[HTR NControl] frame contentDocument access threw", error);
	}
	if (!inner) {
		throw new Error(`frame ${frame} is cross-origin; open its URL in a tab`);
	}
	return inner;
}

// ─── Compound (sequence) ───────────────────────────────────────────

/** Resolve after `ms`. Used for the per-step delays of a sequence. */
function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Run a list of steps in order, in this one round trip.
 *
 * Each step is dispatched through `executeAction`, so it gets the same
 * actionability waits, CDP relay and frame handling as a single command. The
 * first failure aborts the run and names the step, because a half-applied
 * sequence is exactly what callers must not mistake for success.
 */
async function handleSequence(raw: unknown): Promise<{
	count: number;
	steps: { step: number; action: string; data: unknown }[];
}> {
	if (!Array.isArray(raw) || raw.length === 0) {
		throw new Error('Action "sequence" requires a non-empty "steps" array');
	}

	const steps: { step: number; action: string; data: unknown }[] = [];

	for (let index = 0; index < raw.length; index += 1) {
		const step = raw[index] as Partial<SequenceStep> | null | undefined;
		const label = `sequence step ${index + 1}`;
		if (!step || typeof step !== "object") {
			throw new Error(`${label} is not an object`);
		}
		if (typeof step.action !== "string" || step.action === "") {
			throw new Error(`${label} has no "action"`);
		}
		if (step.action === "sequence") {
			throw new Error(`${label}: sequence steps cannot nest`);
		}
		if (typeof step.waitMs === "number" && step.waitMs > 0) {
			await sleep(step.waitMs);
		}

		let data: unknown;
		try {
			data = await executeAction({
				id: `seq-${index + 1}`,
				action: step.action,
				target: step.target,
				value: step.value,
				options: step.options,
			});
		} catch (error) {
			const reason = error instanceof Error ? error.message : String(error);
			throw new Error(`${label} (${step.action}) failed: ${reason}`);
		}
		steps.push({ step: index + 1, action: step.action, data });

		if (typeof step.delayMs === "number" && step.delayMs > 0) {
			await sleep(step.delayMs);
		}
	}

	return { count: steps.length, steps };
}

async function executeAction(command: Command): Promise<unknown> {
	const { action, value, options } = command;
	const root = resolveFrameRoot(options);
	if (options?.frame !== undefined && FRAME_UNSUPPORTED_ACTIONS.has(action)) {
		throw new Error(`action "${action}" does not support options.frame`);
	}
	// Bind the lookup root to the target so every finder call in the handlers
	// resolves inside the frame, without threading it through each handler.
	const target = command.target && withLookupRoot(command.target, root);

	// At this point, target/value have been validated for actions that need them.
	// requireTarget/requireValue provide type-safe non-null returns.
	// On Chrome, trusted (CDP) input is dispatched by the background. The WS/HTTP
	// path reaches the content script here; the native-host path is routed in
	// `sendCommandToTab` (background) and never invokes these handlers, so this
	// branch only affects the server/WebSocket path. Relay click/dblclick/
	// rightclick/pressKey/type and return the background's result. On Firefox (no
	// `chrome.debugger`) — or if the background reports CDP input unsupported —
	// `relayCdpInput` returns null and we fall through to the synthetic handlers
	// below (which are also upgraded to emit pointer events and correct key codes).
	if (CDP_INPUT_RELAY_ACTIONS.has(action) && cdpInputAvailable()) {
		const relayed = await relayCdpInput(command);
		if (relayed) return relayed;
	}

	switch (action) {
		// ─── Compound ─────────────────────────────────────────────────
		case "sequence":
			return handleSequence(options?.steps);

		// ─── Finding / Inspection ─────────────────────────────────────
		case "find":
			return handleFind(requireTarget(target, action), options);
		case "findAll":
			return handleFindAll(requireTarget(target, action), options);
		case "collectAll":
			return handleCollectAll(requireTarget(target, action), options);
		case "extractTable":
			return handleExtractTable(requireTarget(target, action), options);
		case "extractList":
			return handleExtractList(requireTarget(target, action), options);
		case "wait":
			return handleWait(
				requireTarget(target, action),
				options?.timeout as number,
				options?.gone === true,
				options?.interval as number,
			);
		case "isVisible":
			return handleIsVisible(requireTarget(target, action));
		case "isEnabled":
			return handleIsEnabled(requireTarget(target, action));
		case "getValue":
			return handleGetValue(requireTarget(target, action));
		case "getAttribute":
			return handleGetAttribute(
				requireTarget(target, action),
				options?.attribute as string,
			);
		case "getText":
			return handleGetText(requireTarget(target, action));
		case "getHTML":
			return handleGetHTML(
				requireTarget(target, action),
				options?.outer as boolean,
			);
		case "getOuterHTML":
			return handleGetHTML(requireTarget(target, action), true);
		case "getBoundingBox":
			return handleGetBoundingBox(requireTarget(target, action));
		case "getComputedStyle":
			return handleGetComputedStyle(
				requireTarget(target, action),
				options?.property as string,
			);
		case "getPageInfo":
			return getPageInfo();
		case "snapshot":
			return getSnapshot(root);
		case "xpath":
			return handleXPath(requireTarget(target, action));

		// ─── Interaction ──────────────────────────────────────────────
		case "click":
			return handleClick(
				requireTarget(target, action),
				options?.button as string,
				options?.count as number,
				waitTimeout(options),
			);
		case "dblclick":
			return handleClick(
				requireTarget(target, action),
				"left",
				2,
				waitTimeout(options),
			);
		case "rightclick":
			return handleClick(
				requireTarget(target, action),
				"right",
				1,
				waitTimeout(options),
			);
		case "hover":
			return handleHover(requireTarget(target, action), waitTimeout(options));
		case "focus":
			return handleFocus(requireTarget(target, action), waitTimeout(options));
		case "blur":
			return handleBlur(requireTarget(target, action), waitTimeout(options));
		case "scrollTo":
			return handleScrollTo(
				requireTarget(target, action),
				waitTimeout(options),
			);
		case "scrollBy":
			return handleScrollBy(
				target,
				requireNumberOption(options, "dx", action),
				requireNumberOption(options, "dy", action),
				root,
				waitTimeout(options),
			);
		case "isChecked":
			return handleIsChecked(requireTarget(target, action));
		case "pick":
			return handlePick(
				requireTarget(target, action),
				requireValue(value, action),
				waitTimeout(options),
			);
		case "fill":
			return handleFill(
				requireTarget(target, action),
				requireValue(value, action),
				waitTimeout(options),
			);
		case "type":
			// Target is optional: a targetless type goes to the focused editable element.
			return handleType(
				target,
				requireValue(value, action),
				waitTimeout(options),
				root,
			);
		case "clear":
			return handleClear(requireTarget(target, action), waitTimeout(options));
		case "select":
			return handleSelect(
				requireTarget(target, action),
				requireValue(value, action),
				waitTimeout(options),
			);
		case "check":
			return handleCheck(
				requireTarget(target, action),
				true,
				waitTimeout(options),
			);
		case "uncheck":
			return handleCheck(
				requireTarget(target, action),
				false,
				waitTimeout(options),
			);
		case "pressKey":
			// Target is optional: targetless press goes to the focused element.
			return handlePressKey(
				target,
				requireValue(value, action),
				waitTimeout(options),
				root,
			);
		case "keyDown":
			return handleKeyDown(
				target,
				requireValue(value, action),
				waitTimeout(options),
				root,
			);
		case "keyUp":
			return handleKeyUp(
				target,
				requireValue(value, action),
				waitTimeout(options),
				root,
			);
		case "mouseDown":
			return handleMouseDown(
				requireTarget(target, action),
				waitTimeout(options),
			);
		case "mouseUp":
			return handleMouseUp(requireTarget(target, action), waitTimeout(options));
		case "mouseMove":
			return handleMouseMove(
				requireTarget(target, action),
				waitTimeout(options),
			);
		case "drag": {
			const endTarget =
				(options?.endTarget as TargetSelector) ??
				(options?.target as TargetSelector);
			// Backward compat: value may carry dest selector as plain CSS string
			const endSel: TargetSelector | undefined = endTarget
				? endTarget
				: value
					? { selector: value }
					: undefined;
			if (!endSel) {
				throw new Error(
					`Action "drag" requires a destination selector (value or options.endTarget)`,
				);
			}
			return handleDrag(
				requireTarget(target, action),
				withLookupRoot(endSel, root),
				waitTimeout(options),
				(options?.steps as number) ?? 5,
				(options?.delay as number) ?? 0,
			);
		}
		case "selectText":
			return handleSelectText(
				requireTarget(target, action),
				waitTimeout(options),
			);
		case "uploadFiles":
			// Background-handled on Chrome (chrome.debugger DOM.setFileInputFiles).
			// On Firefox the background forwards the command here with the file
			// bytes embedded (options.filesData) — set input.files via File +
			// DataTransfer since chrome.debugger is unavailable.
			return handleUploadFiles(
				requireTarget(target, action),
				options,
				waitTimeout(options),
			);

		// ─── Internal CDP preparation (invoked by the background) ─────
		// These never run on the user-facing path. The background's trusted
		// (CDP) click/key/type dispatchers call them to wait for the element,
		// scroll it into view, and (for keys) focus it — then report the
		// geometry / focus state the CDP dispatch needs.
		case "prepareClick":
			return handlePrepareClick(
				requireTarget(target, action),
				waitTimeout(options),
			);
		case "prepareKeys":
			// Target is optional: targetless press goes to the focused element.
			return handlePrepareKeys(target, waitTimeout(options), root);

		// ─── Navigation ───────────────────────────────────────────────
		case "navigate":
			return handleNavigate(requireValue(value, action));
		case "reload":
			return handleReload();
		case "goBack":
			return handleGoBack();
		case "goForward":
			return handleGoForward();

		// ─── Screenshot ───────────────────────────────────────────────
		case "screenshot":
			return handleScreenshot(target);

		// ─── Script Execution ─────────────────────────────────────────
		// SECURITY: This action executes arbitrary JavaScript in the page context.
		// It is intended for browser automation use cases where the caller is trusted.
		// The server enforces authentication (IP whitelist + bearer token) before
		// forwarding commands to the extension.
		case "evaluate":
			return handleEvaluate(requireValue(value, action));

		case "fetch":
			return handleFetchViaBackground(requireValue(value, action), options);

		case "printToPDF":
			return handlePrintToPDF(options?.tabId as number | undefined);

		// ─── Highlight ────────────────────────────────────────────────
		case "highlight":
			return handleHighlight(
				requireTarget(target, action),
				waitTimeout(options),
			);
		case "unhighlight":
			return handleUnhighlight();

		// ─── Tab Management ──────────────────────────────────────────
		case "listTabs":
			return handleListTabs();
		case "getTabInfo":
			return handleGetTabInfo(options?.tabId as number);
		case "switchTab":
			return handleSwitchTab(requireValue(value, action));
		case "getSessionStorage":
			return sessionStorage.getItem(value || "eReceiptData");
		case "getLocalStorage":
			return localStorage.getItem(requireValue(value, action));
		case "fetchInPage":
			return handleFetchInPage(requireValue(value, action), options);
		case "fetchViaDOM":
			return handleFetchInPage(requireValue(value, action), options);
		case "fetchFromCS":
			return handleFetchFromCS(requireValue(value, action), options);
		case "openTab":
			return handleOpenTab(options as { url: string; sessionData?: string });
		case "closeTab":
			return handleCloseTab((options?.tabId as number) || Number(value));
		case "cdpNavigate":
			return handleCdpNavigate(
				options?.tabId as number,
				requireValue(value, action),
			);
		case EVALUATE_VIA_CDP:
			// Server-routed CDP evaluation. Forward to the background, which
			// owns the `chrome.debugger` connection and runs
			// `Runtime.evaluate` in the page's main world. Returns the
			// value to the caller; the result is shaped like any other
			// CommandResult data field.
			return handleEvaluateViaCdp(requireValue(value, action));

		default:
			throw new Error(`Unknown action: ${action}`);
	}
}

// ─── Find / Inspection Handlers ────────────────────────────────────

function handleFind(
	target: TargetSelector,
	options?: Command["options"],
): RemoteElementInfo | null {
	const element = findElement(target);
	if (!element) return null;
	const info = getElementInfo(element);
	if (options?.assignRef) info.ref = assignRef(element);
	return info;
}

function handleFindAll(
	target: TargetSelector,
	options?: Command["options"],
): RemoteElementInfo[] {
	const elements = findAllElements(target);
	return elements.map((el) => {
		const info = getElementInfo(el);
		if (options?.assignRef) info.ref = assignRef(el);
		return info;
	});
}

/**
 * Collect every match in a virtualized list. Scrolls the list's scroll
 * container until the rows stop changing, de-duping rows by a stable key.
 */
async function handleCollectAll(
	target: TargetSelector,
	options?: Command["options"],
): Promise<{
	elements: RemoteElementInfo[];
	steps: number;
	truncated: boolean;
	truncatedBy: TruncationCause | null;
	scrolled: boolean;
	keyStrategy: string;
}> {
	const result = await collectAll(target, {
		maxSteps:
			typeof options?.maxSteps === "number" ? options.maxSteps : undefined,
		stepDelayMs:
			typeof options?.stepDelayMs === "number"
				? options.stepDelayMs
				: undefined,
		maxItems:
			typeof options?.maxItems === "number" ? options.maxItems : undefined,
		visibleOnly: options?.visibleOnly === true,
		// Mint each ref at HARVEST time, while the row's node is still live.
		// Minting after the loop gave every row a detached node, or (with a
		// recycling virtualizer) the same node for several different rows.
		onRow: options?.assignRef
			? (el, info) => {
					info.ref = assignRef(el);
				}
			: undefined,
	});
	// `nodes` holds live DOM references, which cannot cross the message
	// boundary. Strip it before the result is serialized.
	return {
		elements: result.elements,
		steps: result.steps,
		truncated: result.truncated,
		truncatedBy: result.truncatedBy,
		scrolled: result.scrolled,
		keyStrategy: result.keyStrategy,
	};
}

async function handleExtractTable(
	target: TargetSelector,
	options?: Command["options"],
): Promise<{
	columns: string[];
	rows: Record<string, string>[];
	rowCount: number;
}> {
	const root = findAllElements(target)[0];
	if (!root) {
		throw new Error(
			`Element not found: ${target.selector ?? target.xpath ?? ""}`,
		);
	}
	return extractTable(root, {
		normalizeNumbers: options?.normalizeNumbers === true,
	});
}

async function handleExtractList(
	target: TargetSelector,
	options?: Command["options"],
): Promise<{
	items: Record<string, string>[];
	count: number;
}> {
	// Every match is kept: a selector that names the ITEMS ("#items li")
	// must not collapse to its first match and then look for children.
	const roots = findAllElements(target);
	if (roots.length === 0) {
		throw new Error(
			`Element not found: ${target.selector ?? target.xpath ?? ""}`,
		);
	}
	const fields =
		options?.fields && typeof options.fields === "object"
			? (options.fields as Record<string, string>)
			: undefined;
	return extractListFrom(roots, fields, {
		container: options?.container === true,
		visibleOnly: options?.visibleOnly === true,
		normalizeNumbers: options?.normalizeNumbers === true,
	});
}

/**
 * Wait for a DOM condition on a target.
 *
 * Default behaviour waits for the element to APPEAR. With `gone` the sense is
 * inverted: it resolves once NO element matches the target. "Gone" means
 * absent from the DOM, not merely hidden — a `display:none` element still
 * matches, so hide-only implementations must use a different check.
 *
 * Both branches fail loudly on timeout; neither falls back to success.
 */
/**
 * True when NO element matches the target, ignoring `index`: a gone check on
 * "the Nth match" would pass while earlier matches still exist. A ref whose
 * element was removed is gone; any other ref error is rethrown.
 */
function isAbsent(target: TargetSelector): boolean {
	try {
		return findAllElements(target).length === 0;
	} catch (error) {
		if (error instanceof DetachedRefError) {
			console.debug(
				"[HTR NControl] wait --gone: ref detached, element is gone",
				error.message,
			);
			return true;
		}
		throw error;
	}
}

async function handleWait(
	target: TargetSelector,
	timeout?: number,
	gone = false,
	interval?: number,
): Promise<RemoteElementInfo | { gone: true }> {
	const timeoutMs = timeout ?? 5000;
	const label = target.selector ?? target.xpath ?? JSON.stringify(target);

	if (gone) {
		if (interval === undefined || interval <= 0) {
			throw new Error(`wait: --interval must be > 0, got ${interval}`);
		}
		const deadline = Date.now() + timeoutMs;
		for (;;) {
			// A document still loading has not rendered its elements yet, so an
			// empty match there does not prove the element is gone.
			const loading = document.readyState === "loading";
			if (!loading && isAbsent(target)) return { gone: true };
			const remaining = deadline - Date.now();
			if (remaining <= 0) {
				throw new Error(
					loading
						? `wait: "${label}" not confirmed gone, document still loading after ${timeoutMs}ms`
						: `wait: element "${label}" still present after ${timeoutMs}ms`,
				);
			}
			await new Promise((resolve) =>
				setTimeout(resolve, Math.min(interval, remaining)),
			);
		}
	}

	// `wait` always waits for the element to appear (the `waitForAppear` gate
	// does not apply) and fails loudly on timeout instead of resolving null.
	const element = await waitForElement(target, timeoutMs, {
		force: true,
		throwOnTimeout: true,
	});
	if (!element) {
		throw new Error(
			`wait: element "${label}" did not appear within ${timeoutMs}ms`,
		);
	}
	return getElementInfo(element);
}

function handleIsVisible(target: TargetSelector): boolean {
	const element = findElement(target);
	if (!element) return false;
	const info = getElementInfo(element);
	return info.visible ?? false;
}

function handleIsEnabled(target: TargetSelector): boolean {
	const element = findElement(target);
	if (!element) return false;
	const info = getElementInfo(element);
	return info.enabled ?? true;
}

function handleGetValue(target: TargetSelector): string {
	const element = findElement(target);
	if (!element) throw new Error("Element not found");

	if (isInputElement(element) || isTextAreaElement(element)) {
		return element.value;
	}
	if (isSelectElement(element)) {
		return element.value;
	}
	if (isHTMLElement(element)) {
		return element.textContent || "";
	}
	throw new Error("Cannot get value from this element type");
}

function handleGetAttribute(
	target: TargetSelector,
	attribute: string,
): string | null {
	const element = findElement(target);
	if (!element) throw new Error("Element not found");
	return element.getAttribute(attribute);
}

function handleGetText(target: TargetSelector): string {
	const element = findElement(target);
	if (!element) throw new Error("Element not found");
	return element.textContent || "";
}

function handleGetHTML(target: TargetSelector, outer = false): string {
	const element = findElement(target);
	if (!element) throw new Error("Element not found");
	if (outer) return element.outerHTML;
	return element.innerHTML;
}

function handleGetBoundingBox(target: TargetSelector): BoundingBox | null {
	const element = findElement(target);
	if (!element) return null;
	const rect = element.getBoundingClientRect();
	return {
		x: rect.x,
		y: rect.y,
		width: rect.width,
		height: rect.height,
		top: rect.top,
		bottom: rect.bottom,
		left: rect.left,
		right: rect.right,
	};
}

function handleGetComputedStyle(
	target: TargetSelector,
	property: string,
): string | null {
	const element = findElement(target);
	if (!element) return null;
	const style = windowOf(element.ownerDocument).getComputedStyle(element);
	return style.getPropertyValue(property);
}

function handleXPath(target: TargetSelector): string | null {
	const element = findElement(target);
	if (!element) return null;
	return generateXPath(element);
}

// ─── Interaction Handlers ──────────────────────────────────────────

async function handleClick(
	target: TargetSelector,
	button = "left",
	count = 1,
	timeoutMs = 5000,
): Promise<void> {
	// Coordinate target (`xy=`): hit-test the viewport point and dispatch on what
	// is there. Nothing is scrolled, because the point is taken as given. This is
	// the synthetic path (Firefox, and Chrome when the trusted path is absent).
	if (typeof target.x === "number" && typeof target.y === "number") {
		if (lookupRoot(target) !== document) {
			throw new Error(
				"coordinate targets do not support options.frame; target an element inside the frame",
			);
		}
		const at = document.elementFromPoint(target.x, target.y);
		if (!at) {
			throw new Error(`nothing at (${target.x}, ${target.y})`);
		}
		dispatchClickSequence(at, target.x, target.y, button, count);
		return;
	}

	const element = await waitForScrollableActionableElement(target, {
		timeoutMs,
		requireEnabled: true,
	});

	// Scroll into view FIRST (instant, centered) so the synthesized events land
	// on the element's real geometry. Dispatching before scrolling is the wrong
	// order and can miss an off-viewport target.
	element.scrollIntoView({ behavior: "instant", block: "center" });

	const rect = element.getBoundingClientRect();
	const x = rect.left + rect.width / 2;
	const y = rect.top + rect.height / 2;

	dispatchClickSequence(element, x, y, button, count);
}

async function handleHover(
	target: TargetSelector,
	timeoutMs = 5000,
): Promise<void> {
	// Coordinate target (`xy=`): hover whatever sits under the viewport point.
	// Nothing is scrolled, because the point is taken as given. Hover is the only
	// way to reveal controls that render at 0x0 until the pointer enters them
	// (Drive's per-row ⋮ is the case that motivated this).
	if (typeof target.x === "number" && typeof target.y === "number") {
		if (lookupRoot(target) !== document) {
			throw new Error(
				"coordinate targets do not support options.frame; target an element inside the frame",
			);
		}
		const at = document.elementFromPoint(target.x, target.y);
		if (!at) {
			throw new Error(`nothing at (${target.x}, ${target.y})`);
		}
		const coordInit: MouseEventInit = {
			bubbles: true,
			cancelable: true,
			view: window,
			clientX: target.x,
			clientY: target.y,
		};
		const hoverAt = at as HTMLElement;
		hoverAt.dispatchEvent(new MouseEvent("mouseover", coordInit));
		hoverAt.dispatchEvent(new MouseEvent("mouseenter", coordInit));
		hoverAt.dispatchEvent(new MouseEvent("mousemove", coordInit));
		return;
	}

	const element = await waitForScrollableActionableElement(target, {
		timeoutMs,
		requireEnabled: false,
	});

	const rect = element.getBoundingClientRect();
	const x = rect.left + rect.width / 2;
	const y = rect.top + rect.height / 2;

	const eventInit: MouseEventInit = {
		bubbles: true,
		cancelable: true,
		view: window,
		clientX: x,
		clientY: y,
	};

	(element as HTMLElement).dispatchEvent(
		new MouseEvent("mouseover", eventInit),
	);
	(element as HTMLElement).dispatchEvent(
		new MouseEvent("mouseenter", eventInit),
	);
}

async function handleFocus(
	target: TargetSelector,
	timeoutMs = 5000,
): Promise<void> {
	const element = await waitForActionableElement(target, {
		timeoutMs,
		requireEnabled: false,
	});
	(element as HTMLElement).focus();
}

async function handleBlur(
	target: TargetSelector,
	timeoutMs = 5000,
): Promise<void> {
	const element = await waitForActionableElement(target, {
		timeoutMs,
		requireEnabled: false,
	});
	(element as HTMLElement).blur();
}

/**
 * Wait until the page scroll position is stable across two consecutive
 * animation frames, so a command issued right after `scrollTo` (e.g. a
 * screenshot) observes the settled position rather than mid-animation.
 * Bounded by a short hard cap so a page with its own scroll animations can't
 * hang the command.
 */
function waitForScrollSettle(view: Window, maxMs = 500): Promise<void> {
	return new Promise((resolve) => {
		const start = Date.now();
		let lastTop = view.scrollY;
		let lastLeft = view.scrollX;
		let stableFrames = 0;
		const check = () => {
			const top = view.scrollY;
			const left = view.scrollX;
			if (top === lastTop && left === lastLeft) {
				stableFrames++;
			} else {
				stableFrames = 0;
				lastTop = top;
				lastLeft = left;
			}
			if (stableFrames >= 2 || Date.now() - start > maxMs) {
				resolve();
				return;
			}
			requestAnimationFrame(check);
		};
		requestAnimationFrame(check);
	});
}

async function handleScrollTo(
	target: TargetSelector,
	timeoutMs = 5000,
): Promise<void> {
	// Auto-wait for the target to be visible (no enabled requirement).
	const element = await waitForScrollableActionableElement(target, {
		timeoutMs,
		requireEnabled: false,
	});
	// Instant scroll (no smooth animation) so the following action captures the
	// settled position; then wait for the scroll to actually settle.
	element.scrollIntoView({ behavior: "instant", block: "center" });
	await waitForScrollSettle(windowOf(element.ownerDocument));
}

/**
 * Scroll an element (or, without a target, the frame's window) by (dx, dy)
 * instantly, then wait for the scroll to settle. Returns the position after.
 */
async function handleScrollBy(
	target: TargetSelector | undefined,
	dx: number,
	dy: number,
	root: Document,
	timeoutMs = 5000,
): Promise<{ x: number; y: number }> {
	if (target) {
		const element = await waitForScrollableActionableElement(target, {
			timeoutMs,
			requireEnabled: false,
		});
		element.scrollBy({ left: dx, top: dy, behavior: "instant" });
		await waitForScrollSettle(windowOf(element.ownerDocument));
		return { x: element.scrollLeft, y: element.scrollTop };
	}
	const view = windowOf(root);
	view.scrollBy({ left: dx, top: dy, behavior: "instant" });
	await waitForScrollSettle(view);
	return { x: view.scrollX, y: view.scrollY };
}

async function handleFill(
	target: TargetSelector,
	value: string,
	timeoutMs = 5000,
): Promise<void> {
	const element = (await waitForScrollableActionableElement(target, {
		timeoutMs,
		requireEnabled: true,
	})) as
		| HTMLInputElement
		| HTMLTextAreaElement
		| HTMLSelectElement
		| HTMLElement;

	if (
		isInputElement(element) ||
		isTextAreaElement(element) ||
		isSelectElement(element)
	) {
		// Focus first
		(element as HTMLInputElement).focus();

		// Set value
		if (isSelectElement(element)) {
			element.value = value;
		} else {
			// Use native setter to bypass React's synthetic event system
			const nativeSetter = Object.getOwnPropertyDescriptor(
				isTextAreaElement(element)
					? HTMLTextAreaElement.prototype
					: HTMLInputElement.prototype,
				"value",
			)?.set;
			if (nativeSetter) {
				nativeSetter.call(element, value);
			} else {
				element.value = value;
			}
		}

		// Dispatch events to trigger framework handlers
		element.dispatchEvent(new Event("input", { bubbles: true }));
		element.dispatchEvent(new Event("change", { bubbles: true }));
		element.dispatchEvent(new Event("blur", { bubbles: true }));
	} else if (
		isHTMLElement(element) &&
		(element as HTMLElement).isContentEditable
	) {
		// `fill` REPLACES the content — correct for a spreadsheet cell.
		// Scope the replacement to THIS element: execCommand("selectAll")
		// selects the whole EDITING HOST, so a descendant target (a paragraph
		// inside a Gmail reply box) would destroy the quoted thread and the
		// signature around it.
		(element as HTMLElement).focus();
		selectElementContents(element as HTMLElement);
		// Chromium treats insertText with an empty string as a no-op, so an
		// empty fill deletes the selected contents instead.
		if (value === "") {
			element.ownerDocument.execCommand("delete");
		} else {
			element.ownerDocument.execCommand("insertText", false, value);
		}
		element.dispatchEvent(new Event("input", { bubbles: true }));
		element.dispatchEvent(new Event("change", { bubbles: true }));
		element.dispatchEvent(new Event("blur", { bubbles: true }));
	} else {
		throw new Error(
			"Element is not a form input and is not contenteditable — use `type` for a rich-text surface",
		);
	}
}

async function handleType(
	target: TargetSelector | undefined,
	value: string,
	timeoutMs = 5000,
	root: Document,
): Promise<void> {
	const element = target
		? ((await waitForScrollableActionableElement(target, {
				timeoutMs,
				requireEnabled: true,
			})) as HTMLInputElement | HTMLTextAreaElement | HTMLElement)
		: focusedEditableElement(root);

	if (isInputElement(element) || isTextAreaElement(element)) {
		(element as HTMLInputElement).focus();

		// Type each character
		for (const char of value) {
			// Resolve the physical key code from the descriptor (correct for
			// letters, digits, and symbols) instead of the old hand-built
			// "Key" + char string. Falls back if the char isn't in the table.
			const charCode = (() => {
				try {
					return resolveKey(char).code;
				} catch {
					return `Key${char.toUpperCase()}`;
				}
			})();
			const keyDownEvent = new KeyboardEvent("keydown", {
				bubbles: true,
				key: char,
				code: charCode,
			});
			const keyPressEvent = new KeyboardEvent("keypress", {
				bubbles: true,
				key: char,
				code: charCode,
			});
			const inputEvent = new InputEvent("beforeinput", {
				bubbles: true,
				data: char,
				inputType: "insertText",
			});
			const afterInputEvent = new InputEvent("input", {
				bubbles: true,
				data: char,
				inputType: "insertText",
			});
			const keyUpEvent = new KeyboardEvent("keyup", {
				bubbles: true,
				key: char,
				code: charCode,
			});

			(element as HTMLElement).dispatchEvent(keyDownEvent);
			(element as HTMLElement).dispatchEvent(keyPressEvent);
			(element as HTMLElement).dispatchEvent(inputEvent);
			// Actually set the value
			(element as HTMLInputElement).value += char;
			(element as HTMLElement).dispatchEvent(afterInputEvent);
			(element as HTMLElement).dispatchEvent(keyUpEvent);
		}

		// Dispatch change event
		element.dispatchEvent(new Event("change", { bubbles: true }));
		element.dispatchEvent(new Event("blur", { bubbles: true }));
	} else if (
		isHTMLElement(element) &&
		(element as HTMLElement).isContentEditable
	) {
		// A contenteditable APPENDS, like real keystrokes. It must not wipe
		// the content that was already there: a Gmail reply box holds the
		// quoted thread and the signature, and replacing them destroys the
		// message. Use `fill` (or `clear` first) when replacing is intended.
		(element as HTMLElement).focus();
		placeCaretAtEnd(element);
		element.ownerDocument.execCommand("insertText", false, value);
		element.dispatchEvent(new Event("input", { bubbles: true }));
		element.dispatchEvent(new Event("change", { bubbles: true }));
		element.dispatchEvent(new Event("blur", { bubbles: true }));
	} else {
		throw new Error("Element is not a text input");
	}
}

// placeCaretAtEnd moves the caret to the end of a contenteditable element so
// inserted text lands AFTER the existing content. Rich editors (Gmail's
// reply box, Docs, Draft, Quill) keep their quoted text and signature there.
function placeCaretAtEnd(element: HTMLElement): void {
	const selection = element.ownerDocument.getSelection();
	if (!selection) return;
	const range = element.ownerDocument.createRange();
	range.selectNodeContents(element);
	range.collapse(false);
	selection.removeAllRanges();
	selection.addRange(range);
}

// selectElementContents selects ONLY this element's own contents, leaving any
// sibling content of the surrounding editing host untouched.
function selectElementContents(element: HTMLElement): void {
	const selection = element.ownerDocument.getSelection();
	if (!selection) return;
	const range = element.ownerDocument.createRange();
	range.selectNodeContents(element);
	selection.removeAllRanges();
	selection.addRange(range);
}

async function handleClear(
	target: TargetSelector,
	timeoutMs = 5000,
): Promise<void> {
	const element = (await waitForScrollableActionableElement(target, {
		timeoutMs,
		requireEnabled: true,
	})) as HTMLInputElement | HTMLTextAreaElement;

	if (isInputElement(element) || isTextAreaElement(element)) {
		(element as HTMLInputElement).focus();
		(element as HTMLInputElement).value = "";
		element.dispatchEvent(new Event("input", { bubbles: true }));
		element.dispatchEvent(new Event("change", { bubbles: true }));
	} else {
		throw new Error("Element is not a text input");
	}
}

/** The options of a select as `"value" → "text"`, capped by the shared list. */
function selectOptionsSummary(select: HTMLSelectElement): string {
	return formatOptionList(
		Array.from(select.options).map(
			(o) => `${JSON.stringify(o.value)} → ${JSON.stringify(o.text)}`,
		),
		"(no options)",
	);
}

async function handleSelect(
	target: TargetSelector,
	value: string,
	timeoutMs = 5000,
): Promise<void> {
	const element = (await waitForScrollableActionableElement(target, {
		timeoutMs,
		requireEnabled: true,
	})) as HTMLSelectElement;

	if (isSelectElement(element)) {
		// Refuse a value no option carries: setting .value to an unmatched string
		// sets selectedIndex to -1 (the select shows nothing) and the command still
		// reported success. Checked before focus or any write, so a refused select
		// keeps its current value.
		if (!Array.from(element.options).some((o) => o.value === value)) {
			throw new Error(
				`select: no option has value ${JSON.stringify(value)}; options (value → text): ${selectOptionsSummary(element)}; use pick to choose by visible text`,
			);
		}
		(element as HTMLSelectElement).focus();
		// Use native setter to bypass React's synthetic event system
		const nativeSetter = Object.getOwnPropertyDescriptor(
			HTMLSelectElement.prototype,
			"value",
		)?.set;
		if (nativeSetter) {
			nativeSetter.call(element, value);
		} else {
			element.value = value;
		}
		element.dispatchEvent(new Event("input", { bubbles: true }));
		element.dispatchEvent(new Event("change", { bubbles: true }));
	} else {
		throw new Error("Element is not a select");
	}
}

async function handleCheck(
	target: TargetSelector,
	checked: boolean,
	timeoutMs = 5000,
): Promise<void> {
	const element = (await waitForScrollableActionableElement(target, {
		timeoutMs,
		requireEnabled: true,
	})) as HTMLInputElement;

	if (isInputElement(element)) {
		(element as HTMLInputElement).focus();
		// Use native setter to bypass React's synthetic event system
		const nativeSetter = Object.getOwnPropertyDescriptor(
			HTMLInputElement.prototype,
			"checked",
		)?.set;
		if (nativeSetter) {
			nativeSetter.call(element, checked);
		} else {
			element.checked = checked;
		}
		element.dispatchEvent(new Event("change", { bubbles: true }));
		return;
	}

	// An ARIA checkbox: a DIV (or any element) with role="checkbox" and
	// aria-checked. Google Tasks, Material UI and most modern design systems
	// render checkboxes this way — there is no <input> to set.
	if (isAriaCheckbox(element)) {
		await setAriaCheckbox(element, checked);
		return;
	}

	throw new Error("Element is not a checkbox/radio input");
}

/**
 * True when the element is an ARIA checkbox: role="checkbox" with an
 * aria-checked state (or the role alone — a missing aria-checked means
 * "not checked" by the ARIA default).
 */
function isAriaCheckbox(element: Element): boolean {
	return (
		element.getAttribute("role")?.toLowerCase() === "checkbox" &&
		isHTMLElement(element)
	);
}

/**
 * Drive an ARIA checkbox to the wanted state.
 *
 * The click comes FIRST: an app's own handler usually toggles aria-checked
 * itself, so pre-setting the attribute would make the handler flip it back
 * (false -> true -> false). aria-checked is never written directly, because
 * the app owns its state and a forced value would leave the app and the DOM
 * disagreeing. After each click the state is read back after a macrotask,
 * since frameworks may commit it late. If the first click left the box in the
 * wrong state, one more click is tried. If it is still wrong, this throws with
 * the expected and actual values instead of reporting success.
 *
 * The click is dispatched ONLY when the state actually has to change: a
 * handler that toggles would otherwise flip an already-correct box.
 */
async function setAriaCheckbox(
	element: HTMLElement,
	checked: boolean,
): Promise<void> {
	const target = checked ? "true" : "false";
	// A tri-state box ("mixed") is neither checked nor unchecked, so it must
	// NOT short-circuit. Reading only `=== "true"` treated "mixed" as
	// unchecked, which made `uncheck` a silent no-op that still reported
	// success and left the box in the wrong state.
	const readState = (): string =>
		element.getAttribute("aria-checked") ?? "false";
	if (readState() === target) return;
	const maxClicks = 2;
	for (let attempt = 0; attempt < maxClicks; attempt++) {
		element.focus();
		element.dispatchEvent(new MouseEvent("click", { bubbles: true }));
		await new Promise((r) => setTimeout(r, 0));
		if (readState() === target) {
			element.dispatchEvent(new Event("change", { bubbles: true }));
			return;
		}
	}
	throw new Error(
		`ARIA checkbox did not reach aria-checked="${target}" after ${maxClicks} clicks (still "${readState()}")`,
	);
}

/** Whether an element accepts typed text: a text-like input, a textarea, or a contenteditable host. */
function isEditableElement(element: Element): boolean {
	return (
		isInputElement(element) ||
		isTextAreaElement(element) ||
		(isHTMLElement(element) && element.isContentEditable)
	);
}

/** Whether the focused element of `root` accepts typed text. */
function isEditableFocus(root: Document): boolean {
	const active = root.activeElement;
	return active !== null && isEditableElement(active);
}

/**
 * The focused element a targetless `type` writes into. Anything else is an
 * error: typing into a button or the page body would silently go nowhere.
 */
function focusedEditableElement(root: Document): HTMLElement {
	const active = root.activeElement;
	if (!active || !isEditableElement(active)) {
		throw new Error("type without a target needs a focused editable element");
	}
	return active as HTMLElement;
}

/** The window of a document. A detached frame has none, so it cannot be scrolled or measured. */
function windowOf(doc: Document): Window {
	const view = doc.defaultView;
	if (!view) {
		throw new Error("document has no window (detached frame)");
	}
	return view;
}

/**
 * Top-viewport offset of the iframe a document belongs to; zero for the top
 * document. CDP input is dispatched in top-viewport coordinates.
 */
function frameOffset(doc: Document): { x: number; y: number } {
	const frame = windowOf(doc).frameElement;
	if (!frame) return { x: 0, y: 0 };
	const rect = frame.getBoundingClientRect();
	return { x: rect.left + frame.clientLeft, y: rect.top + frame.clientTop };
}

function requireNumberOption(
	options: Command["options"],
	key: "dx" | "dy",
	action: string,
): number {
	const value = options?.[key];
	if (typeof value !== "number" || !Number.isFinite(value)) {
		throw new Error(
			`Action "${action}" requires options.${key} as a finite number`,
		);
	}
	return value;
}

/**
 * Whether a checkbox, radio or ARIA checkable element is checked. Reads only;
 * it never clicks.
 */
function handleIsChecked(target: TargetSelector): { checked: boolean } {
	const element = findElement(target);
	if (!element) throw new Error("Element not found");
	if (
		isInputElement(element) &&
		(element.type === "checkbox" || element.type === "radio")
	) {
		return { checked: element.checked };
	}
	const ariaChecked = element.getAttribute("aria-checked");
	if (ariaChecked === "true") return { checked: true };
	if (ariaChecked === "false" || ariaChecked === "mixed") {
		return { checked: false };
	}
	throw new Error("element is not checkable");
}

async function handlePick(
	target: TargetSelector,
	want: string,
	timeoutMs = 5000,
): Promise<PickResult> {
	// Presence only: a react-select input is a 2px box that the actionability
	// check would reject as not visible.
	const element = await waitForElement(target, timeoutMs, { force: true });
	if (!element) {
		throw new Error(`pick: element not found within ${timeoutMs}ms`);
	}
	return pickOption(element, want);
}

/**
 * Build a `KeyboardEventInit` from a key spec ("Enter", "Control+a").
 *
 * The CDP path carries modifiers as a bitmask; a page reads the booleans, so the
 * synthetic path has to set them or a shortcut silently degrades to a plain key.
 */
function keyEventInit(spec: string): KeyboardEventInit {
	const { descriptor, modifiers } = resolveKeySpec(spec);
	return {
		bubbles: true,
		key: descriptor.key,
		code: descriptor.code,
		keyCode: descriptor.windowsVirtualKeyCode,
		which: descriptor.windowsVirtualKeyCode,
		ctrlKey: (modifiers & MODIFIER_BITS.Control) !== 0,
		altKey: (modifiers & MODIFIER_BITS.Alt) !== 0,
		metaKey: (modifiers & MODIFIER_BITS.Meta) !== 0,
		shiftKey: (modifiers & MODIFIER_BITS.Shift) !== 0,
	};
}

async function handlePressKey(
	target: TargetSelector | undefined,
	key: string,
	timeoutMs = 5000,
	root: Document,
): Promise<void> {
	// Playwright keyboard.press semantics: without a target, the key goes to
	// the currently focused element (e.g. after a `fill`) — falling back to
	// body when nothing has focus. With a target, wait for it and focus it.
	const element = target
		? ((await waitForActionableElement(target, {
				timeoutMs,
				requireEnabled: true,
			})) as HTMLElement)
		: ((root.activeElement as HTMLElement | null) ?? root.body);

	element.focus();

	// One init for both events, so the modifier flags of "Control+a" reach the
	// page on keydown and keyup alike.
	const keyInit = keyEventInit(key);
	const keyDownEvent = new KeyboardEvent("keydown", keyInit);
	const keyUpEvent = new KeyboardEvent("keyup", keyInit);

	element.dispatchEvent(keyDownEvent);
	element.dispatchEvent(keyUpEvent);
}

async function handleKeyDown(
	target: TargetSelector | undefined,
	key: string,
	timeoutMs = 5000,
	root: Document,
): Promise<void> {
	const element = target
		? ((await waitForActionableElement(target, {
				timeoutMs,
				requireEnabled: true,
			})) as HTMLElement)
		: ((root.activeElement as HTMLElement | null) ?? root.body);
	element.focus();
	element.dispatchEvent(new KeyboardEvent("keydown", keyEventInit(key)));
}

async function handleKeyUp(
	target: TargetSelector | undefined,
	key: string,
	timeoutMs = 5000,
	root: Document,
): Promise<void> {
	const element = target
		? ((await waitForActionableElement(target, {
				timeoutMs,
				requireEnabled: true,
			})) as HTMLElement)
		: ((root.activeElement as HTMLElement | null) ?? root.body);
	element.focus();
	element.dispatchEvent(new KeyboardEvent("keyup", keyEventInit(key)));
}

/**
 * Resolve viewport coordinates to the element that synthetic events should
 * reach. Synthetic DOM events do not perform browser hit-testing from their
 * client coordinates, so dispatching them on `document.body` would bypass the
 * page control under the requested point.
 */
function resolveSyntheticCoordinateTarget(x: number, y: number): Element {
	if (typeof document.elementFromPoint !== "function") {
		throw new Error(
			`Cannot dispatch coordinate input at (${x}, ${y}): document.elementFromPoint is unavailable`,
		);
	}
	const element = document.elementFromPoint(x, y);
	if (!element) {
		throw new Error(
			`Cannot dispatch coordinate input at (${x}, ${y}): no element exists at the requested viewport coordinates`,
		);
	}
	return element;
}

async function handleMouseDown(
	target: TargetSelector,
	timeoutMs = 5000,
): Promise<void> {
	if (typeof target.x === "number" && typeof target.y === "number") {
		const x = target.x;
		const y = target.y;
		const mouseInit: MouseEventInit = {
			bubbles: true,
			cancelable: true,
			view: window,
			button: 0,
			clientX: x,
			clientY: y,
		};
		const pointerInit: PointerEventInit = {
			bubbles: true,
			cancelable: true,
			view: window,
			pointerId: 1,
			pointerType: "mouse",
			button: 0,
			buttons: 1,
			clientX: x,
			clientY: y,
		};
		const targetElement = resolveSyntheticCoordinateTarget(x, y);
		targetElement.dispatchEvent(
			typeof PointerEvent !== "undefined"
				? new PointerEvent("pointerdown", pointerInit)
				: new MouseEvent("pointerdown", mouseInit),
		);
		targetElement.dispatchEvent(new MouseEvent("mousedown", mouseInit));
		return;
	}
	const element = await waitForScrollableActionableElement(target, {
		timeoutMs,
		requireEnabled: true,
	});
	element.scrollIntoView({ behavior: "instant", block: "center" });
	const rect = element.getBoundingClientRect();
	const x = rect.left + rect.width / 2;
	const y = rect.top + rect.height / 2;
	const mouseInit: MouseEventInit = {
		bubbles: true,
		cancelable: true,
		view: window,
		button: 0,
		clientX: x,
		clientY: y,
	};
	const pointerInit: PointerEventInit = {
		bubbles: true,
		cancelable: true,
		view: window,
		pointerId: 1,
		pointerType: "mouse",
		button: 0,
		buttons: 1,
		clientX: x,
		clientY: y,
	};
	const el = element as HTMLElement;
	el.dispatchEvent(
		typeof PointerEvent !== "undefined"
			? new PointerEvent("pointerdown", pointerInit)
			: new MouseEvent("pointerdown", mouseInit),
	);
	el.dispatchEvent(new MouseEvent("mousedown", mouseInit));
}

async function handleMouseUp(
	target: TargetSelector,
	timeoutMs = 5000,
): Promise<void> {
	if (typeof target.x === "number" && typeof target.y === "number") {
		const x = target.x;
		const y = target.y;
		const mouseInit: MouseEventInit = {
			bubbles: true,
			cancelable: true,
			view: window,
			button: 0,
			clientX: x,
			clientY: y,
		};
		const pointerInit: PointerEventInit = {
			bubbles: true,
			cancelable: true,
			view: window,
			pointerId: 1,
			pointerType: "mouse",
			button: 0,
			buttons: 0,
			clientX: x,
			clientY: y,
		};
		const targetElement = resolveSyntheticCoordinateTarget(x, y);
		targetElement.dispatchEvent(
			typeof PointerEvent !== "undefined"
				? new PointerEvent("pointerup", pointerInit)
				: new MouseEvent("pointerup", mouseInit),
		);
		targetElement.dispatchEvent(new MouseEvent("mouseup", mouseInit));
		return;
	}
	const element = await waitForScrollableActionableElement(target, {
		timeoutMs,
		requireEnabled: true,
	});
	element.scrollIntoView({ behavior: "instant", block: "center" });
	const rect = element.getBoundingClientRect();
	const x = rect.left + rect.width / 2;
	const y = rect.top + rect.height / 2;
	const mouseInit: MouseEventInit = {
		bubbles: true,
		cancelable: true,
		view: window,
		button: 0,
		clientX: x,
		clientY: y,
	};
	const pointerInit: PointerEventInit = {
		bubbles: true,
		cancelable: true,
		view: window,
		pointerId: 1,
		pointerType: "mouse",
		button: 0,
		buttons: 0,
		clientX: x,
		clientY: y,
	};
	const el = element as HTMLElement;
	// Primitive mouseUp does NOT synthesize a click - caller composes click from down+up if needed.
	el.dispatchEvent(
		typeof PointerEvent !== "undefined"
			? new PointerEvent("pointerup", pointerInit)
			: new MouseEvent("pointerup", mouseInit),
	);
	el.dispatchEvent(new MouseEvent("mouseup", mouseInit));
}

async function handleMouseMove(
	target: TargetSelector,
	timeoutMs = 5000,
): Promise<void> {
	if (typeof target.x === "number" && typeof target.y === "number") {
		const x = target.x;
		const y = target.y;
		const mouseInit: MouseEventInit = {
			bubbles: true,
			cancelable: true,
			view: window,
			clientX: x,
			clientY: y,
		};
		const pointerInit: PointerEventInit = {
			bubbles: true,
			cancelable: true,
			view: window,
			pointerId: 1,
			pointerType: "mouse",
			button: 0,
			buttons: 0,
			clientX: x,
			clientY: y,
		};
		const targetElement = resolveSyntheticCoordinateTarget(x, y);
		targetElement.dispatchEvent(
			typeof PointerEvent !== "undefined"
				? new PointerEvent("pointermove", pointerInit)
				: new MouseEvent("pointermove", mouseInit as MouseEventInit),
		);
		targetElement.dispatchEvent(new MouseEvent("mousemove", mouseInit));
		return;
	}
	const element = await waitForScrollableActionableElement(target, {
		timeoutMs,
		requireEnabled: false,
	});
	element.scrollIntoView({ behavior: "instant", block: "center" });
	const rect = element.getBoundingClientRect();
	const x = rect.left + rect.width / 2;
	const y = rect.top + rect.height / 2;
	const mouseInit: MouseEventInit = {
		bubbles: true,
		cancelable: true,
		view: window,
		clientX: x,
		clientY: y,
	};
	const pointerInit: PointerEventInit = {
		bubbles: true,
		cancelable: true,
		view: window,
		pointerId: 1,
		pointerType: "mouse",
		clientX: x,
		clientY: y,
	};
	const el = element as HTMLElement;
	el.dispatchEvent(
		typeof PointerEvent !== "undefined"
			? new PointerEvent("pointermove", pointerInit)
			: new MouseEvent("pointermove", mouseInit as MouseEventInit),
	);
	el.dispatchEvent(new MouseEvent("mousemove", mouseInit));
}

async function handleDrag(
	source: TargetSelector,
	dest: TargetSelector,
	timeoutMs = 5000,
	steps = 5,
	delayMs = 0,
): Promise<void> {
	// Both selector endpoints are waited for and scrolled to centre BEFORE either
	// is read: scrolling to the destination moves the source, so reading the
	// source first left its point stale. Mirrors dragPointsFn (cdp/input.go).
	const pinned = (sel: TargetSelector): { x: number; y: number } | undefined =>
		typeof sel.x === "number" && typeof sel.y === "number"
			? { x: sel.x, y: sel.y }
			: undefined;
	const srcPin = pinned(source);
	const dstPin = pinned(dest);
	const waitOpts = { timeoutMs, requireEnabled: true };
	const srcWait =
		srcPin === undefined
			? await waitForScrollableActionableElement(source, waitOpts)
			: undefined;
	const dstWait =
		dstPin === undefined
			? await waitForScrollableActionableElement(dest, waitOpts)
			: undefined;
	if (srcWait !== undefined) {
		srcWait.scrollIntoView({ behavior: "instant", block: "center" });
	}
	if (dstWait !== undefined) {
		dstWait.scrollIntoView({ behavior: "instant", block: "center" });
	}

	type DragPoint = { x: number; y: number; element: Element };
	const readPoint = (
		pin: { x: number; y: number } | undefined,
		el: Element | undefined,
	): DragPoint => {
		if (el !== undefined) {
			const rect = el.getBoundingClientRect();
			return {
				x: rect.left + rect.width / 2,
				y: rect.top + rect.height / 2,
				element: el,
			};
		}
		if (pin === undefined) {
			throw new Error("drag endpoint has neither coordinates nor an element");
		}
		return {
			x: pin.x,
			y: pin.y,
			element: resolveSyntheticCoordinateTarget(pin.x, pin.y),
		};
	};
	const inViewport = (p: DragPoint): boolean =>
		p.x >= 0 && p.y >= 0 && p.x < window.innerWidth && p.y < window.innerHeight;
	// Only selector endpoints are fit into view; literal coordinates mean "these
	// pixels at dispatch time" and are never moved by a scroll.
	const selectorPoints = (): DragPoint[] => {
		const points: DragPoint[] = [];
		if (srcWait !== undefined) points.push(readPoint(undefined, srcWait));
		if (dstWait !== undefined) points.push(readPoint(undefined, dstWait));
		return points;
	};

	let src = readPoint(srcPin, srcWait);
	let dst = readPoint(dstPin, dstWait);
	if (selectorPoints().some((p) => !inViewport(p))) {
		const pts = selectorPoints();
		const xs = pts.map((p) => p.x);
		const ys = pts.map((p) => p.y);
		window.scrollBy({
			left: (Math.min(...xs) + Math.max(...xs)) / 2 - window.innerWidth / 2,
			top: (Math.min(...ys) + Math.max(...ys)) / 2 - window.innerHeight / 2,
			behavior: "instant",
		});
		src = readPoint(srcPin, srcWait);
		dst = readPoint(dstPin, dstWait);
		if (selectorPoints().some((p) => !inViewport(p))) {
			throw new Error(
				`drag endpoints (${Math.round(src.x)},${Math.round(src.y)}) and (${Math.round(dst.x)},${Math.round(dst.y)}) are still outside the ${window.innerWidth}x${window.innerHeight} viewport after scrolling; not draggable`,
			);
		}
	}
	const sx = src.x;
	const sy = src.y;
	const dx = dst.x;
	const dy = dst.y;
	const srcEl = src.element;
	const dstEl = dst.element;

	const n = Math.max(1, Math.min(100, Math.floor(steps)));

	// Press at source
	const downMouse: MouseEventInit = {
		bubbles: true,
		cancelable: true,
		view: window,
		button: 0,
		clientX: sx,
		clientY: sy,
	};
	const downPointer: PointerEventInit = {
		bubbles: true,
		cancelable: true,
		view: window,
		pointerId: 1,
		pointerType: "mouse",
		button: 0,
		buttons: 1,
		clientX: sx,
		clientY: sy,
	};
	const s = srcEl;
	s.dispatchEvent(
		typeof PointerEvent !== "undefined"
			? new PointerEvent("pointerdown", downPointer)
			: new MouseEvent("pointerdown", downMouse),
	);
	s.dispatchEvent(new MouseEvent("mousedown", downMouse));

	// Interpolated moves - dispatched on document so listeners on window/document see them
	for (let i = 1; i <= n; i++) {
		const t = i / n;
		const x = sx + (dx - sx) * t;
		const y = sy + (dy - sy) * t;
		const moveMouse: MouseEventInit = {
			bubbles: true,
			cancelable: true,
			view: window,
			clientX: x,
			clientY: y,
		};
		const movePointer: PointerEventInit = {
			bubbles: true,
			cancelable: true,
			view: window,
			pointerId: 1,
			pointerType: "mouse",
			buttons: 1,
			clientX: x,
			clientY: y,
		};
		// Synthetic events do not hit-test from clientX/clientY. Selector targets
		// already have their resolved element; coordinate targets are hit-tested
		// for every intermediate point so movement follows the page's controls.
		const targetEl = i === n ? dstEl : resolveSyntheticCoordinateTarget(x, y);
		targetEl.dispatchEvent(
			typeof PointerEvent !== "undefined"
				? new PointerEvent("pointermove", movePointer)
				: new MouseEvent("pointermove", moveMouse),
		);
		targetEl.dispatchEvent(new MouseEvent("mousemove", moveMouse));
		if (delayMs > 0) {
			await new Promise((r) => setTimeout(r, delayMs));
		}
	}

	// Release at dest - does not emit click
	const upMouse: MouseEventInit = {
		bubbles: true,
		cancelable: true,
		view: window,
		button: 0,
		clientX: dx,
		clientY: dy,
	};
	const upPointer: PointerEventInit = {
		bubbles: true,
		cancelable: true,
		view: window,
		pointerId: 1,
		pointerType: "mouse",
		button: 0,
		buttons: 0,
		clientX: dx,
		clientY: dy,
	};
	const d = dstEl;
	d.dispatchEvent(
		typeof PointerEvent !== "undefined"
			? new PointerEvent("pointerup", upPointer)
			: new MouseEvent("pointerup", upMouse),
	);
	d.dispatchEvent(new MouseEvent("mouseup", upMouse));
}

/**
 * Internal: prepare an element for a trusted (CDP) click.
 *
 * Waits for the element to be actionable (visible + enabled), scrolls it into
 * view (instant, centered), and reports its viewport-center coordinates
 * (post-scroll, CSS pixels) — exactly the coordinates CDP `Input.dispatchMouseEvent`
 * expects. Returns `{ x, y }`.
 */
async function handlePrepareClick(
	target: TargetSelector,
	timeoutMs = 5000,
): Promise<{ x: number; y: number }> {
	const element = await waitForScrollableActionableElement(target, {
		timeoutMs,
		requireEnabled: true,
	});

	// Scroll into view FIRST (instant, centered) so the reported coordinates
	// reflect the element's real, on-screen geometry.
	element.scrollIntoView({ behavior: "instant", block: "center" });

	const rect = element.getBoundingClientRect();
	const x = rect.left + rect.width / 2;
	const y = rect.top + rect.height / 2;
	// CDP input is dispatched in top-viewport coordinates; an element in a frame
	// is measured against its frame's viewport, so shift it by the iframe's offset.
	const offset = frameOffset(element.ownerDocument);
	return { x: offset.x + x, y: offset.y + y };
}

/**
 * Internal: prepare an element for a trusted (CDP) key/type.
 *
 * Waits for the element to be actionable, scrolls it into view, focuses it,
 * and confirms the focus actually landed (so the subsequent CDP key events
 * reach the right element). Returns `{ focused }`.
 */
async function handlePrepareKeys(
	target: TargetSelector | undefined,
	timeoutMs = 5000,
	root: Document,
): Promise<{ focused: boolean; editable?: boolean }> {
	// Targetless press (htrcli `press Enter` after a `fill`) follows Playwright
	// keyboard.press semantics: the CDP key events go to whatever currently has
	// focus, so there is nothing to wait for or refocus here.
	if (!target) {
		return {
			focused: root.activeElement != null,
			editable: isEditableFocus(root),
		};
	}
	const element = (await waitForScrollableActionableElement(target, {
		timeoutMs,
		requireEnabled: true,
	})) as HTMLElement;

	element.scrollIntoView({ behavior: "instant", block: "center" });
	element.focus();
	// After focus() a contenteditable's caret sits at offset 0, so a CDP `type`
	// — which inserts at the caret — would write BEFORE a reply box's quoted
	// thread. A real keystroke appends; match that.
	if (element.isContentEditable) placeCaretAtEnd(element);
	return { focused: element.ownerDocument.activeElement === element };
}

async function handleSelectText(
	target: TargetSelector,
	timeoutMs = 5000,
): Promise<void> {
	const element = await waitForActionableElement(target, {
		timeoutMs,
		requireEnabled: false,
	});

	if (isInputElement(element) || isTextAreaElement(element)) {
		(element as HTMLInputElement).select();
	} else {
		// Select all text in element
		const selection = window.getSelection();
		if (selection) {
			const range = element.ownerDocument.createRange();
			range.selectNodeContents(element);
			selection.removeAllRanges();
			selection.addRange(range);
		}
	}
}

// ─── Upload handler (Firefox path) ──────────────────────────────────
// On Chrome this action is handled entirely in the background via
// chrome.debugger DOM.setFileInputFiles. On Firefox (no chrome.debugger) the
// background forwards the command here with the file bytes embedded as base64
// in options.filesData; we rebuild File objects and assign them to the
// <input type=file> via DataTransfer, then dispatch change so framework
// handlers (dropzone/upload widgets) pick the files up.

interface UploadFileData {
	name: string;
	mimeType?: string;
	base64: string;
}

/** Decode a base64 string into a Uint8Array (exported for tests). */
export function decodeBase64(data: string): Uint8Array {
	if (typeof atob !== "undefined") {
		const bin = atob(data);
		const bytes = new Uint8Array(bin.length);
		for (let i = 0; i < bin.length; i++) {
			bytes[i] = bin.charCodeAt(i);
		}
		return bytes;
	}
	// Node/Bun without a global atob.
	return Uint8Array.from(Buffer.from(data, "base64"));
}

async function handleUploadFiles(
	target: TargetSelector,
	options: Command["options"],
	timeoutMs = 5000,
): Promise<{ files: string[]; engine: string }> {
	const filesData = options?.filesData as UploadFileData[] | undefined;
	if (!filesData || filesData.length === 0) {
		throw new Error(
			"uploadFiles requires options.filesData (base64 file bytes). Host paths on Chrome are set by the background via chrome.debugger; file bytes are set here.",
		);
	}

	// File inputs are often visually hidden (dropzone widgets), so wait for
	// presence only — actionability/visibility checks would reject them.
	let element = findElement(target);
	if (!element) {
		element = await waitForElement(target, timeoutMs, { force: true });
	}
	if (!element) {
		throw new Error(
			`uploadFiles: element ${target.selector ?? target.name ?? "?"} not found within ${timeoutMs}ms`,
		);
	}
	if (!isInputElement(element) || element.type !== "file") {
		throw new Error(
			"uploadFiles target is not an <input type=file> (got " +
				`${isInputElement(element) ? element.type : element.tagName})`,
		);
	}

	if (typeof DataTransfer === "undefined" || typeof File === "undefined") {
		throw new Error(
			"uploadFiles unsupported in this browser (no File/DataTransfer)",
		);
	}

	const dt = new DataTransfer();
	for (const f of filesData) {
		const bytes = decodeBase64(f.base64);
		// Copy the exact byte range into a fresh ArrayBuffer (BlobPart requires
		// ArrayBuffer-backed views, and the TS lib types Uint8Array.buffer as
		// ArrayBufferLike).
		const buffer = bytes.buffer.slice(
			bytes.byteOffset,
			bytes.byteOffset + bytes.byteLength,
		) as ArrayBuffer;
		dt.items.add(
			new File([buffer], f.name, {
				type: f.mimeType || "application/octet-stream",
			}),
		);
	}
	element.files = dt.files;
	// Notify framework upload widgets (React dropzones etc.).
	element.dispatchEvent(new Event("input", { bubbles: true }));
	element.dispatchEvent(new Event("change", { bubbles: true }));

	return {
		files: filesData.map((f) => f.name),
		engine: "DataTransfer",
	};
}

// ─── Navigation Handlers ───────────────────────────────────────────

function handleNavigate(url: string): void {
	if (!url) throw new Error("URL is required");
	window.location.href = url;
}

function handleReload(): void {
	window.location.reload();
}

function handleGoBack(): void {
	window.history.back();
}

function handleGoForward(): void {
	window.history.forward();
}

// ─── Screenshot Handler ────────────────────────────────────────────

function handleScreenshot(_target?: TargetSelector): string {
	// Screenshots are handled by the background script
	// This is a placeholder that signals the background to capture
	// The actual capture happens in the background via message passing
	return "screenshot_requested";
}

// ─── Script Execution Handler ──────────────────────────────────────

/**
 * Execute arbitrary JavaScript in the page context.
 *
 * SECURITY WARNING: This function evaluates arbitrary code with full page access.
 * It is intended for trusted browser automation scenarios. The server enforces
 * authentication (IP whitelist + bearer token) before forwarding commands.
 * Do not expose this endpoint to untrusted callers.
 */
function handleEvaluate(script: string): unknown {
	if (!script) throw new Error("Script is required");

	// SECURITY: This uses the `Function` constructor to execute arbitrary code
	// with full page access. It is intended for trusted browser automation and
	// the server enforces authentication before forwarding commands.
	//
	// ISOLATED WORLD: the script runs in the extension's isolated world, so it
	// cannot see page-context JavaScript globals/variables. Use `debuggerEval`
	// for page-context evaluation.
	//
	// Compilation uses two deterministic modes chosen at compile time (NOT a
	// runtime fallback): first as a single expression (preserving the
	// `document.title` style usage); if that is a SyntaxError, as a function
	// body where the caller supplies an explicit `return`. Both are executed
	// inside an async function so `await` works, and the resolved value is
	// returned. Runtime errors from the script propagate unchanged.
	let compiled: () => unknown;
	try {
		// Mode 1: a single expression.
		compiled = new Function(`return ( ${script} );`) as () => unknown;
	} catch (err) {
		if (!(err instanceof SyntaxError)) throw err;
		// Mode 2: a statement list / function body with an explicit `return`.
		try {
			compiled = new Function(
				`return (async () => { ${script} })();`,
			) as () => unknown;
		} catch (err2) {
			// Genuinely invalid in both modes. Normalize the message so callers
			// (and tests) get a consistent "SyntaxError" indicator across
			// runtimes — V8 prefixes `.message` with "SyntaxError:" but
			// JavaScriptCore does not.
			const msg = err2 instanceof Error ? err2.message : String(err2);
			throw new Error(
				msg.includes("SyntaxError") ? msg : `SyntaxError: ${msg}`,
			);
		}
	}

	return (async () => compiled())();
}

/**
 * Forward a `Runtime.evaluate` request to the background script. The
 * background owns the `chrome.debugger` connection; the content script acts
 * as a passthrough. On Firefox (no `chrome.debugger`), the background will
 * reply with an explicit error and we re-throw it so callers see a clear
 * message instead of a silent fallback to the isolated-world path.
 */
async function handleEvaluateViaCdp(expression: string): Promise<unknown> {
	if (!expression) throw new Error("evaluateViaCdp: expression is required");
	if (typeof chrome.runtime?.sendMessage !== "function") {
		throw new Error("evaluateViaCdp: chrome.runtime.sendMessage unavailable");
	}
	const tabId = await new Promise<number>((resolve) => {
		chrome.runtime.sendMessage(
			{ type: "GET_CURRENT_TAB_ID" },
			(response: { tabId: number } | undefined) =>
				resolve(response?.tabId ?? 0),
		);
	});
	if (!tabId)
		throw new Error("evaluateViaCdp: could not resolve current tab id");
	return new Promise<unknown>((resolve, reject) => {
		chrome.runtime.sendMessage(
			{ type: "CDP_EVAL", tabId, expression },
			(resp: { ok: boolean; data?: unknown; error?: string } | undefined) => {
				if (!resp) {
					reject(new Error("evaluateViaCdp: no response from background"));
					return;
				}
				if (!resp.ok) {
					reject(new Error(resp.error ?? "evaluateViaCdp: background error"));
					return;
				}
				resolve(resp.data);
			},
		);
	});
}

async function handlePrintToPDF(targetTabId?: number): Promise<unknown> {
	let tabId = targetTabId;
	if (!tabId) {
		tabId = await new Promise<number>((resolve) => {
			chrome.runtime.sendMessage(
				{ type: "GET_TAB_ID" },
				(resp: { tabId: number }) => resolve(resp.tabId),
			);
		});
	}
	const response = await chrome.runtime.sendMessage({
		type: "PRINT_TO_PDF",
		tabId,
	});
	if (!response?.ok) throw new Error(response?.error || "printToPDF failed");
	return response.data;
}

// Fetch from the content script's isolated world — shares the page's cookie jar
// (credentials: "include" sends session cookies), reads JWT from localStorage.
// Returns { status, contentType, base64 } so binary PDFs are transferred safely.
async function handleFetchFromCS(
	url: string,
	options?: Record<string, unknown>,
): Promise<unknown> {
	const method = (options?.method as string) || "POST";
	const headers: Record<string, string> = {
		"Content-Type": "application/json",
		Accept: "application/json",
		"X-Channel-ID": "MYP_WEB",
		"X-Gateway-APIKey": AIA_API_KEY,
		"Content-Language": "en",
		...((options?.headers as Record<string, string>) ?? {}),
	};
	// Read JWT from page's localStorage (content scripts share it)
	try {
		const raw = localStorage.getItem("OAOP_LOGINDATA");
		if (raw) {
			const p = JSON.parse(raw) as { jwt?: string };
			if (p.jwt) headers.Authorization = `Bearer ${p.jwt}`;
		}
	} catch {
		// intentionally not logged: failures are benign
	}
	const body = options?.body;
	const resp = await fetch(url, {
		method,
		headers,
		credentials: "include",
		body: body !== undefined ? JSON.stringify(body) : undefined,
	});
	const status = resp.status;
	const contentType = resp.headers.get("content-type") || "";
	if (!resp.ok) {
		const errText = await resp.text();
		throw new Error(`HTTP ${status}: ${errText.slice(0, 400)}`);
	}
	// Base64-encode for binary-safe transfer
	const buf = await resp.arrayBuffer();
	const bytes = new Uint8Array(buf);
	let bin = "";
	for (let i = 0; i < bytes.length; i += 8192) {
		bin += String.fromCharCode(
			...bytes.subarray(i, Math.min(i + 8192, bytes.length)),
		);
	}
	return { status, contentType, base64: btoa(bin) };
}

// Runs fetch in the PAGE's JS context (MAIN world) via <script> injection,
// so the request goes out with Origin: https://www.aia.com.my instead of the
// extension origin. Requires the page to have no CSP blocking inline scripts.
const FETCH_IN_PAGE_ALLOWED_HOSTS = new Set([
	"api.aia.com.my",
	"www.aia.com.my",
]);

async function handleFetchInPage(
	url: string,
	options?: Record<string, unknown>,
): Promise<unknown> {
	const parsed = new URL(url);
	if (
		parsed.protocol !== "https:" ||
		!FETCH_IN_PAGE_ALLOWED_HOSTS.has(parsed.hostname)
	) {
		throw new Error(`fetchInPage: URL not in allowlist: ${parsed.hostname}`);
	}
	const jwtRaw = localStorage.getItem("OAOP_LOGINDATA");
	let jwt = "";
	try {
		const parsed = JSON.parse(jwtRaw || "{}") as { jwt?: string };
		jwt = parsed.jwt || "";
	} catch {
		// intentionally not logged: benign
	}

	const headers: Record<string, string> = {
		"Content-Type": "application/json",
		Accept: "application/json",
		"X-Channel-ID": "MYP_WEB",
		"X-Gateway-APIKey": AIA_API_KEY,
		"Content-Language": "en",
		...(jwt ? { Authorization: `Bearer ${jwt}` } : {}),
		...((options?.headers as Record<string, string>) ?? {}),
	};

	const msgId = `__aip_${Date.now()}_${Math.random().toString(36).slice(2)}`;

	return new Promise<unknown>((resolve, reject) => {
		const timeout = setTimeout(() => {
			window.removeEventListener("message", listener);
			reject(new Error("fetchInPage timeout after 30s"));
		}, 30000);

		function listener(event: MessageEvent) {
			if (
				event.source !== window ||
				(event.data as { __id?: string })?.__id !== msgId
			)
				return;
			clearTimeout(timeout);
			window.removeEventListener("message", listener);
			const d = event.data as { ok: boolean; data?: unknown; error?: string };
			if (!d.ok) reject(new Error(d.error ?? "fetchInPage failed"));
			else resolve(d.data);
		}
		window.addEventListener("message", listener);

		const fetchBody =
			options?.body !== undefined ? JSON.stringify(options.body) : undefined;
		const scriptCode = `(async () => {
  const _id = ${JSON.stringify(msgId)};
  try {
    const r = await fetch(${JSON.stringify(url)}, {
      method: ${JSON.stringify((options?.method as string) || "POST")},
      headers: ${JSON.stringify(headers)},
      credentials: "include",
      body: ${fetchBody !== undefined ? JSON.stringify(fetchBody) : "undefined"},
    });
    const text = await r.text();
    if (!r.ok) throw new Error("HTTP " + r.status + ": " + text.slice(0, 200));
    let data; try { data = JSON.parse(text); } catch { data = text; }
    window.postMessage({ __id: _id, ok: true, data }, "*");
  } catch(e) {
    window.postMessage({ __id: _id, ok: false, error: e.message }, "*");
  }
})();`;

		const script = document.createElement("script");
		script.textContent = scriptCode;
		document.head.appendChild(script);
		document.head.removeChild(script);
	});
}

async function handleFetchViaBackground(
	url: string,
	options?: Record<string, unknown>,
): Promise<unknown> {
	// Build default headers; auto-inject AIA JWT only for trusted AIA API origins
	const AIA_API_ORIGINS = new Set([
		"https://api.aia.com.my",
		"https://myaia.aia.com.my",
	]);
	const defaultHeaders: Record<string, string> = {
		"Content-Type": "application/json",
		Accept: "application/json",
		"X-Channel-ID": "MYP_WEB",
		"X-Request-ID": `${Date.now()}-${Math.random().toString(36).slice(2, 9)}`,
		"Content-Language": "en",
	};
	try {
		const targetOrigin = new URL(url).origin;
		if (AIA_API_ORIGINS.has(targetOrigin)) {
			const raw = localStorage.getItem("OAOP_LOGINDATA");
			if (raw) {
				const parsed = JSON.parse(raw) as { jwt?: string };
				if (parsed.jwt) defaultHeaders.Authorization = `Bearer ${parsed.jwt}`;
			}
		}
	} catch {
		// ignore — invalid URL or no AIA login data
	}

	const response = await chrome.runtime.sendMessage({
		type: "FETCH_URL",
		url,
		method: (options?.method as string) || "POST",
		headers: (options?.headers as Record<string, string>) ?? defaultHeaders,
		body: options?.body,
	});
	if (!response?.ok)
		throw new Error(
			response?.error || `Fetch failed: HTTP ${response?.status}`,
		);
	return response.data;
}

// ─── Highlight Handlers ────────────────────────────────────────────

async function handleHighlight(
	target: TargetSelector,
	timeoutMs = 5000,
): Promise<RemoteElementInfo | null> {
	// Auto-wait for the target to be visible (no enabled requirement) before
	// highlighting it.
	const element = await waitForActionableElement(target, {
		timeoutMs,
		requireEnabled: false,
	});

	// Dispatch custom event for the highlighter to pick up
	window.dispatchEvent(
		new CustomEvent("htrncontrol:highlight", {
			detail: { element },
		}),
	);

	return getElementInfo(element);
}

function handleUnhighlight(): void {
	window.dispatchEvent(new CustomEvent("htrncontrol:unhighlight"));
}

function safeHistoryLength(): number {
	try {
		const length = window.history?.length;
		return typeof length === "number" ? length : 0;
	} catch (err) {
		// happy-dom's `window.history` getter can throw a TypeError when the
		// browser frame isn't fully initialized. Real pages don't throw here,
		// so an unexpected exception is interesting — log it so a future bug
		// isn't silently swallowed.
		if (err instanceof TypeError) return 0;
		console.warn("[HTR NControl] safeHistoryLength: unexpected error:", err);
		return 0;
	}
}

// ─── Page Info ─────────────────────────────────────────────────────

function getPageInfo(): PageInfo {
	return {
		url: window.location.href,
		title: document.title,
		domain: window.location.hostname,
		readyState: document.readyState,
		scrollX: window.scrollX,
		scrollY: window.scrollY,
		viewportWidth: window.innerWidth,
		viewportHeight: window.innerHeight,
		documentHeight: document.documentElement.scrollHeight,
		documentWidth: document.documentElement.scrollWidth,
		// happy-dom's `window.history` getter can throw a TypeError when the
		// browser frame isn't fully initialized. Guard so the rest of the
		// PageInfo still comes through (the goBack/goForward pre-check only
		// uses this as a hint; a missing value is fine — the runtime race is
		// authoritative).
		historyLength: safeHistoryLength(),
	};
}

async function handleOpenTab(opts: {
	url: string;
	sessionData?: string;
}): Promise<{ tabId: number }> {
	const response = await chrome.runtime.sendMessage({
		type: "OPEN_TAB",
		url: opts.url,
		sessionData: opts.sessionData,
	});
	if (!response?.ok) throw new Error(response?.error || "openTab failed");
	return { tabId: response.tabId };
}

async function handleCloseTab(tabId: number): Promise<void> {
	const response = await chrome.runtime.sendMessage({
		type: "CLOSE_TAB",
		tabId,
	});
	if (!response?.ok) throw new Error(response?.error || "closeTab failed");
}

async function handleCdpNavigate(tabId: number, url: string): Promise<void> {
	const response = await chrome.runtime.sendMessage({
		type: "CDP_NAVIGATE",
		tabId,
		url,
	});
	if (!response?.ok) throw new Error(response?.error || "cdpNavigate failed");
}

// ─── Tab Management ──────────────────────────────────────────────
// These commands require Chrome extension APIs not available in content scripts.
// They delegate to the background service worker via chrome.runtime.sendMessage().

/**
 * List all connected browser tabs.
 */
async function handleListTabs(): Promise<
	Array<{ id: number; url: string; title: string; active: boolean }>
> {
	const response = await chrome.runtime.sendMessage({ type: "GET_TABS_INFO" });
	if (!response?.success) {
		throw new Error(response?.error || "Failed to list tabs");
	}
	return response.tabs;
}

/**
 * Get info about a specific tab by ID.
 * If no tabId is provided, returns info about the current tab.
 */
async function handleGetTabInfo(
	tabId?: number,
): Promise<{ id: number; url: string; title: string; active: boolean }> {
	// If no tabId specified, get the current tab's info from background
	if (tabId === undefined) {
		const response = await chrome.runtime.sendMessage({
			type: "GET_CURRENT_TAB_ID",
		});
		if (!response?.tabId) {
			throw new Error("No current tab available");
		}
		tabId = response.tabId;
	}

	// Get all tabs and find the one we want
	const tabsResponse = await chrome.runtime.sendMessage({
		type: "GET_TABS_INFO",
	});
	if (!tabsResponse?.success) {
		throw new Error(tabsResponse?.error || "Failed to get tab info");
	}

	const tab = tabsResponse.tabs.find((t: { id: number }) => t.id === tabId);
	if (!tab) {
		throw new Error(`Tab ${tabId} not found`);
	}
	return tab;
}

/**
 * Switch to (activate) a tab by ID.
 * The value parameter should be the tab ID as a string.
 */
async function handleSwitchTab(
	tabIdStr: string,
): Promise<{ success: boolean }> {
	const tabId = Number(tabIdStr);
	if (Number.isNaN(tabId)) {
		throw new Error(`Invalid tab ID: ${tabIdStr}`);
	}
	const response = await chrome.runtime.sendMessage({
		type: "SWITCH_TAB",
		tabId,
	});
	if (!response?.success) {
		throw new Error(response?.error || `Failed to switch to tab ${tabId}`);
	}
	return { success: true };
}

// ─── Page Info ─────────────────────────────────────────────────────
