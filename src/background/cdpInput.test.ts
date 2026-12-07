import { describe, expect, it } from "bun:test";
import {
	CDP_INPUT_ACTIONS,
	ContentScriptNotReadyError,
	dispatchCdpClick,
	dispatchCdpDrag,
	dispatchCdpInput,
	dispatchCdpKey,
	dispatchCdpKeyDown,
	dispatchCdpKeyUp,
	dispatchCdpMouseDown,
	dispatchCdpMouseMove,
	dispatchCdpMouseUp,
	dispatchCdpType,
	forgetHeldInput,
} from "./cdpInput";
import { __setDebuggerImplForTests } from "./debuggerManager";

/**
 * Test seam: a CDP `send` stub that records every dispatched event so we can
 * assert the exact event sequence without a real debugger attached.
 */
function recordingSend() {
	const calls: { method: string; params: Record<string, unknown> }[] = [];
	const send = async (method: string, params: Record<string, unknown>) => {
		calls.push({ method, params });
		return undefined;
	};
	return { send, calls };
}

const coordsPrepare = async () => ({ x: 50, y: 25 });
const focusPrepare = async () => ({ focused: true });

function clickCmd(
	action: "click" | "dblclick" | "rightclick",
): Parameters<typeof dispatchCdpClick>[1] {
	return { id: "c1", action, target: { selector: "#b" } };
}

describe("CDP input dispatch — event sequence construction", () => {
	it("click dispatches mousePressed + mouseReleased with button 'left', clickCount 1", async () => {
		const { send, calls } = recordingSend();
		const result = await dispatchCdpClick(1, clickCmd("click"), {
			send,
			prepare: coordsPrepare,
		});
		expect(result.success).toBe(true);

		expect(calls.map((c) => c.method)).toEqual([
			"Input.dispatchMouseEvent",
			"Input.dispatchMouseEvent",
		]);
		expect(calls[0].params.type).toBe("mousePressed");
		expect(calls[0].params.button).toBe("left");
		expect(calls[0].params.clickCount).toBe(1);
		expect(calls[1].params.type).toBe("mouseReleased");
		expect(calls[1].params.button).toBe("left");
		expect(calls[1].params.clickCount).toBe(1);
	});

	it("dblclick uses clickCount 2 on both events", async () => {
		const { send, calls } = recordingSend();
		await dispatchCdpClick(1, clickCmd("dblclick"), {
			send,
			prepare: coordsPrepare,
		});
		expect(calls[0].params.type).toBe("mousePressed");
		expect(calls[0].params.clickCount).toBe(2);
		expect(calls[1].params.type).toBe("mouseReleased");
		expect(calls[1].params.clickCount).toBe(2);
	});

	it("rightclick uses button 'right'", async () => {
		const { send, calls } = recordingSend();
		await dispatchCdpClick(1, clickCmd("rightclick"), {
			send,
			prepare: coordsPrepare,
		});
		expect(calls[0].params.button).toBe("right");
		expect(calls[1].params.button).toBe("right");
	});

	it("pressKey Control+a holds Control around the key and inserts no text", async () => {
		const { send, calls } = recordingSend();
		await dispatchCdpKey(
			1,
			{
				id: "k3",
				action: "pressKey",
				target: { selector: "#i" },
				value: "Control+a",
			},
			{ send, prepare: focusPrepare },
		);
		expect(calls.map((c) => c.params.type)).toEqual([
			"keyDown",
			"keyDown",
			"keyUp",
			"keyUp",
		]);
		expect(calls.map((c) => c.params.key)).toEqual([
			"Control",
			"a",
			"a",
			"Control",
		]);
		expect(calls[1].params.code).toBe("KeyA");
		expect(calls.map((c) => c.params.modifiers)).toEqual([2, 2, 2, 0]);
		expect(calls[1].params.text).toBeUndefined();
	});

	it("pressKey Enter dispatches keyDown with text '\\r' then keyUp", async () => {
		const { send, calls } = recordingSend();
		await dispatchCdpKey(
			1,
			{
				id: "k1",
				action: "pressKey",
				target: { selector: "#i" },
				value: "Enter",
			},
			{ send, prepare: focusPrepare },
		);
		expect(calls.map((c) => c.method)).toEqual([
			"Input.dispatchKeyEvent",
			"Input.dispatchKeyEvent",
		]);
		expect(calls[0].params.type).toBe("keyDown");
		expect(calls[0].params.key).toBe("Enter");
		expect(calls[0].params.code).toBe("Enter");
		expect(calls[0].params.text).toBe("\r");
		expect(calls[1].params.type).toBe("keyUp");
		expect(calls[1].params.text).toBeUndefined();
	});

	it("type dispatches a single Input.insertText call with the whole string", async () => {
		const { send, calls } = recordingSend();
		await dispatchCdpType(
			1,
			{ id: "t1", action: "type", target: { selector: "#i" }, value: "hello" },
			{ send, prepare: focusPrepare },
		);
		expect(calls).toHaveLength(1);
		expect(calls[0].method).toBe("Input.insertText");
		expect(calls[0].params.text).toBe("hello");
	});

	it("dispatchCdpInput routes each action to the correct dispatcher", async () => {
		const { send, calls } = recordingSend();

		await dispatchCdpInput(1, clickCmd("click"), {
			send,
			prepare: coordsPrepare,
		});
		expect(calls[0].params.type).toBe("mousePressed");

		calls.length = 0;
		await dispatchCdpInput(
			1,
			{ id: "k2", action: "pressKey", target: { selector: "#i" }, value: "a" },
			{ send, prepare: focusPrepare },
		);
		expect(calls[0].method).toBe("Input.dispatchKeyEvent");

		calls.length = 0;
		await dispatchCdpInput(
			1,
			{ id: "t2", action: "type", target: { selector: "#i" }, value: "x" },
			{ send, prepare: focusPrepare },
		);
		expect(calls[0].method).toBe("Input.insertText");
	});

	it("exposes the set of CDP-input actions", () => {
		expect([...CDP_INPUT_ACTIONS].sort()).toEqual([
			"click",
			"dblclick",
			"drag",
			"keyDown",
			"keyUp",
			"mouseDown",
			"mouseMove",
			"mouseUp",
			"pressKey",
			"rightclick",
			"type",
		]);
	});

	it("dispatches low-level mouse events with exact payloads", async () => {
		const { send, calls } = recordingSend();
		const command = (action: "mouseDown" | "mouseUp" | "mouseMove") => ({
			id: action,
			action,
			target: { x: 20, y: 30 },
		});

		await dispatchCdpMouseDown(1, command("mouseDown"), {
			send,
			prepare: coordsPrepare,
		});
		await dispatchCdpMouseUp(1, command("mouseUp"), {
			send,
			prepare: coordsPrepare,
		});
		await dispatchCdpMouseMove(1, command("mouseMove"), {
			send,
			prepare: coordsPrepare,
		});

		expect(calls.map((call) => call.params.type)).toEqual([
			"mousePressed",
			"mouseReleased",
			"mouseMoved",
		]);
		expect(calls[0].params).toMatchObject({
			x: 20,
			y: 30,
			button: "left",
			buttons: 1,
			modifiers: 0,
		});
		expect(calls[1].params.buttons).toBe(0);
		expect(calls[2].params).toMatchObject({ button: "none", clickCount: 0 });
	});

	it("dispatches keyDown and keyUp with the expected CDP payloads", async () => {
		const { send, calls } = recordingSend();
		const command = {
			id: "key",
			action: "keyDown" as const,
			target: { selector: "#input" },
			value: "Enter",
		};
		await dispatchCdpKeyDown(1, command, { send, prepare: focusPrepare });
		await dispatchCdpKeyUp(
			1,
			{ ...command, action: "keyUp" },
			{ send, prepare: focusPrepare },
		);
		expect(calls[0].params).toMatchObject({
			type: "keyDown",
			key: "Enter",
			code: "Enter",
			windowsVirtualKeyCode: 13,
			text: "\r",
		});
		expect(calls[1].params).toMatchObject({
			type: "keyUp",
			key: "Enter",
			code: "Enter",
			windowsVirtualKeyCode: 13,
		});
		expect(calls[1].params.text).toBeUndefined();
	});

	it("dblclick with button middle presses the middle button twice, clickCount 2", async () => {
		const { send, calls } = recordingSend();
		await dispatchCdpClick(
			24,
			{
				id: "dm1",
				action: "dblclick",
				target: { selector: "#b" },
				options: { button: "middle" },
			},
			{ send, prepare: coordsPrepare },
		);
		const pressed = calls.filter((c) => c.params.type === "mousePressed");
		expect(pressed.map((c) => c.params)).toMatchObject([
			{ button: "middle", buttons: 4, clickCount: 2 },
		]);
	});

	it("click with button middle presses the middle button with its buttons bit", async () => {
		const { send, calls } = recordingSend();
		await dispatchCdpClick(
			20,
			{
				id: "m1",
				action: "click",
				target: { selector: "#b" },
				options: { button: "middle" },
			},
			{ send, prepare: coordsPrepare },
		);
		expect(calls[0].params).toMatchObject({
			type: "mousePressed",
			button: "middle",
			buttons: 4,
		});
		expect(calls[1].params).toMatchObject({
			type: "mouseReleased",
			button: "middle",
			buttons: 0,
		});
	});

	it("mouseDown middle keeps the button held until a later mouseUp", async () => {
		forgetHeldInput(21);
		const { send, calls } = recordingSend();
		const deps = { send, prepare: coordsPrepare };
		const target = { selector: "#b" };
		const options = { button: "middle" };
		await dispatchCdpMouseDown(
			21,
			{ id: "d", action: "mouseDown", target, options },
			deps,
		);
		await dispatchCdpMouseUp(
			21,
			{ id: "u", action: "mouseUp", target, options },
			deps,
		);
		expect(calls[0].params).toMatchObject({
			type: "mousePressed",
			button: "middle",
			buttons: 4,
		});
		expect(calls[1].params).toMatchObject({
			type: "mouseReleased",
			button: "middle",
			buttons: 0,
		});
	});

	it("mouseMove reports the button last pressed and the buttons held, then none after release", async () => {
		forgetHeldInput(22);
		const { send, calls } = recordingSend();
		const deps = { send, prepare: coordsPrepare };
		const target = { selector: "#b" };
		await dispatchCdpMouseDown(
			22,
			{ id: "d", action: "mouseDown", target, options: { button: "middle" } },
			deps,
		);
		await dispatchCdpMouseMove(
			22,
			{ id: "m", action: "mouseMove", target },
			deps,
		);
		await dispatchCdpMouseUp(
			22,
			{ id: "u", action: "mouseUp", target, options: { button: "middle" } },
			deps,
		);
		await dispatchCdpMouseMove(
			22,
			{ id: "m2", action: "mouseMove", target },
			deps,
		);
		expect(calls[1].params).toMatchObject({
			type: "mouseMoved",
			button: "middle",
			buttons: 4,
		});
		expect(calls[3].params).toMatchObject({
			type: "mouseMoved",
			button: "none",
			buttons: 0,
		});
	});

	it("drag presses and releases its own button and leaves other held buttons down", async () => {
		forgetHeldInput(23);
		const { send, calls } = recordingSend();
		const deps = { send, prepare: coordsPrepare };
		await dispatchCdpMouseDown(
			23,
			{
				id: "d",
				action: "mouseDown",
				target: { selector: "#b" },
				options: { button: "left" },
			},
			deps,
		);
		await dispatchCdpDrag(
			23,
			{
				id: "drag",
				action: "drag",
				target: { x: 10, y: 20 },
				options: {
					endTarget: { x: 30, y: 40 },
					steps: 1,
					delay: 0,
					button: "middle",
				},
			},
			deps,
		);
		await dispatchCdpMouseMove(
			23,
			{ id: "m", action: "mouseMove", target: { x: 1, y: 1 } },
			deps,
		);
		expect(calls[1].params).toMatchObject({
			type: "mousePressed",
			button: "middle",
			buttons: 5,
		});
		expect(calls[2].params).toMatchObject({
			type: "mouseMoved",
			button: "middle",
			buttons: 5,
		});
		expect(calls[3].params).toMatchObject({
			type: "mouseReleased",
			button: "middle",
			buttons: 1,
		});
		expect(calls[4].params).toMatchObject({
			type: "mouseMoved",
			button: "none",
			buttons: 1,
		});
	});

	it("keyDown Shift stays held for a later pressKey on the same tab", async () => {
		forgetHeldInput(22);
		const { send, calls } = recordingSend();
		const deps = { send, prepare: focusPrepare };
		const target = { selector: "#i" };
		await dispatchCdpKeyDown(
			22,
			{ id: "s1", action: "keyDown", target, value: "Shift" },
			deps,
		);
		await dispatchCdpKey(
			22,
			{ id: "s2", action: "pressKey", target, value: "a" },
			deps,
		);
		await dispatchCdpKeyUp(
			22,
			{ id: "s3", action: "keyUp", target, value: "Shift" },
			deps,
		);
		// Held Shift shifts the key and its text, as Playwright does.
		expect(
			calls.map((c) => [c.params.type, c.params.key, c.params.modifiers]),
		).toEqual([
			["keyDown", "Shift", 8],
			["keyDown", "A", 8],
			["keyUp", "A", 8],
			["keyUp", "Shift", 0],
		]);
		expect(calls[1].params.text).toBe("A");
	});

	it("a held Control stops the text of a later pressKey, so Chrome runs the shortcut", async () => {
		forgetHeldInput(25);
		const { send, calls } = recordingSend();
		const deps = { send, prepare: focusPrepare };
		const target = { selector: "#i" };
		await dispatchCdpKeyDown(
			25,
			{ id: "c1", action: "keyDown", target, value: "Control" },
			deps,
		);
		await dispatchCdpKey(
			25,
			{ id: "c2", action: "pressKey", target, value: "c" },
			deps,
		);
		expect(calls[1].params).toMatchObject({
			type: "keyDown",
			key: "c",
			modifiers: 2,
		});
		expect(calls[1].params.text).toBeUndefined();
	});

	it("click with button back presses the back button with its buttons bit", async () => {
		const { send, calls } = recordingSend();
		await dispatchCdpClick(
			26,
			{
				id: "bk",
				action: "click",
				target: { selector: "#b" },
				options: { button: "back" },
			},
			{ send, prepare: coordsPrepare },
		);
		expect(calls[0].params).toMatchObject({
			type: "mousePressed",
			button: "back",
			buttons: 8,
		});
	});

	it("pressKey with four modifiers sets all four CDP modifier bits on the key", async () => {
		forgetHeldInput(23);
		const { send, calls } = recordingSend();
		await dispatchCdpKey(
			23,
			{
				id: "k4",
				action: "pressKey",
				target: { selector: "#i" },
				value: "Control+Shift+Alt+Meta+a",
			},
			{ send, prepare: focusPrepare },
		);
		// Four modifier downs, the key down and up, then four modifier ups in reverse.
		expect(calls).toHaveLength(10);
		expect(calls[4].params).toMatchObject({
			type: "keyDown",
			key: "A",
			modifiers: 15,
		});
		expect(calls[9].params).toMatchObject({
			type: "keyUp",
			key: "Shift",
			modifiers: 0,
		});
	});

	it("click with an unknown button rejects before any CDP event", async () => {
		const { send, calls } = recordingSend();
		await expect(
			dispatchCdpClick(
				24,
				{
					id: "b",
					action: "click",
					target: { selector: "#b" },
					options: { button: "side" },
				},
				{ send, prepare: coordsPrepare },
			),
		).rejects.toThrow('unknown button "side"');
		expect(calls).toHaveLength(0);
	});

	it("validates both drag endpoints and emits bounded interpolated moves", async () => {
		const { send, calls } = recordingSend();
		await dispatchCdpDrag(
			1,
			{
				id: "drag",
				action: "drag",
				target: { x: 10, y: 20 },
				options: { endTarget: { x: 30, y: 40 }, steps: 2, delay: 0 },
			},
			{ send, prepare: coordsPrepare },
		);
		expect(calls.map((call) => call.params.type)).toEqual([
			"mousePressed",
			"mouseMoved",
			"mouseMoved",
			"mouseReleased",
		]);
		expect(calls[1].params).toMatchObject({ x: 20, y: 30, buttons: 1 });
		expect(calls[2].params).toMatchObject({ x: 30, y: 40, buttons: 1 });
		expect(calls[3].params).toMatchObject({ x: 30, y: 40, buttons: 0 });
	});
});

describe("CDP input dispatch — error handling", () => {
	it("throws when prepareClick returns no coordinates", async () => {
		const { send } = recordingSend();
		const badPrepare = async () => ({ focused: true });
		await expect(
			dispatchCdpClick(1, clickCmd("click"), { send, prepare: badPrepare }),
		).rejects.toThrow(/did not return viewport coordinates/i);
	});

	it("propagates a not-ready content script as a retryable error", async () => {
		const { send } = recordingSend();
		const notReady = async () => {
			throw new ContentScriptNotReadyError();
		};
		await expect(
			dispatchCdpClick(1, clickCmd("click"), { send, prepare: notReady }),
		).rejects.toBeInstanceOf(ContentScriptNotReadyError);
	});

	it("narrows missing drag destination coordinates", async () => {
		const { send } = recordingSend();
		const missing = async () => ({ focused: true });
		await expect(
			dispatchCdpDrag(
				1,
				{
					id: "drag-missing",
					action: "drag",
					target: { x: 1, y: 2 },
					options: { endTarget: { selector: "#end" } },
				},
				{ send, prepare: missing },
			),
		).rejects.toThrow(/drag destination/i);
	});

	it("detaches after successful dispatch, sender rejection, and never after attach failure", async () => {
		const originalChrome = (globalThis as Record<string, unknown>).chrome;
		// The shared debuggerManager holds a test seam for the injected
		// chrome.debugger. Clear it so this test's own `globalThis.chrome`
		// mock is the one the manager uses.
		__setDebuggerImplForTests(null);
		const detachCalls: number[] = [];
		const debuggerMock = {
			attach: async (_target: unknown, _version: string) => undefined,
			detach: async ({ tabId }: { tabId: number }) => {
				detachCalls.push(tabId);
			},
			sendCommand: async (
				_target: unknown,
				_method: string,
				_params: Record<string, unknown>,
			) => undefined,
			// The shared debuggerManager attaches a single onEvent listener on
			// the first attach, so the mock must expose the same surface the
			// real chrome.debugger does.
			onEvent: {
				addListener: (_cb: unknown) => undefined,
				removeListener: (_cb: unknown) => undefined,
			},
		};
		Object.defineProperty(globalThis, "chrome", {
			configurable: true,
			value: {
				debugger: debuggerMock,
			},
		});
		try {
			await dispatchCdpMouseDown(
				7,
				{
					id: "success",
					action: "mouseDown",
					target: { x: 1, y: 2 },
				},
				{ prepare: coordsPrepare },
			);
			expect(detachCalls).toEqual([7]);

			debuggerMock.sendCommand = async () => {
				throw new Error("sender rejected");
			};
			await expect(
				dispatchCdpMouseUp(
					8,
					{
						id: "rejected",
						action: "mouseUp",
						target: { x: 1, y: 2 },
					},
					{ prepare: coordsPrepare },
				),
			).rejects.toThrow("sender rejected");
			expect(detachCalls).toEqual([7, 8]);

			debuggerMock.attach = async () => {
				throw new Error("attach failed");
			};
			await expect(
				dispatchCdpMouseMove(
					9,
					{
						id: "attach-failed",
						action: "mouseMove",
						target: { x: 1, y: 2 },
					},
					{ prepare: coordsPrepare },
				),
			).rejects.toThrow(/attach failed/);
			expect(detachCalls).toEqual([7, 8]);
		} finally {
			if (originalChrome === undefined) {
				delete (globalThis as Record<string, unknown>).chrome;
			} else {
				Object.defineProperty(globalThis, "chrome", {
					configurable: true,
					value: originalChrome,
				});
			}
		}
	});
});

describe("CDP input — targetless type and frame coordinates", () => {
	it("targetless type inserts into an editable focus", async () => {
		const { send, calls } = recordingSend();
		await dispatchCdpType(
			1,
			{ id: "t2", action: "type", value: "hi" },
			{ send, prepare: async () => ({ focused: true, editable: true }) },
		);
		expect(calls).toHaveLength(1);
		expect(calls[0].params.text).toBe("hi");
	});

	it("targetless type refuses a non-editable focus before sending any text", async () => {
		const { send, calls } = recordingSend();
		await expect(
			dispatchCdpType(
				1,
				{ id: "t3", action: "type", value: "hi" },
				{ send, prepare: async () => ({ focused: true, editable: false }) },
			),
		).rejects.toThrow("type without a target needs a focused editable element");
		expect(calls).toHaveLength(0);
	});

	it("clicks literal coordinates without asking the content script to find an element", async () => {
		const { send, calls } = recordingSend();
		let prepared = false;
		await dispatchCdpClick(
			1,
			{ id: "c8", action: "click", target: { x: 5, y: 6 } },
			{
				send,
				prepare: async () => {
					prepared = true;
					return {};
				},
			},
		);
		expect(prepared).toBe(false);
		expect(calls[0]).toEqual({
			method: "Input.dispatchMouseEvent",
			params: expect.objectContaining({ type: "mousePressed", x: 5, y: 6 }),
		});
	});

	it("rejects a literal coordinate target that also names options.frame", async () => {
		const { send, calls } = recordingSend();
		await expect(
			dispatchCdpMouseDown(
				1,
				{
					id: "c9",
					action: "mouseDown",
					target: { x: 5, y: 6 },
					options: { frame: "#f" },
				},
				{ send, prepare: coordsPrepare },
			),
		).rejects.toThrow("coordinate targets do not support options.frame");
		expect(calls).toHaveLength(0);
	});
});
