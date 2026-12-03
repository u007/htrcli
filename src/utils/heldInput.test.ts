import { describe, expect, it } from "bun:test";
import { HeldInput } from "./heldInput";

describe("HeldInput key planning", () => {
	it("a four-modifier press holds each modifier around the key and releases in reverse", () => {
		const held = new HeldInput();
		const steps = held.press("Control+Shift+Alt+Meta+a");
		expect(steps.map((s) => [s.type, s.descriptor.key, s.modifiers])).toEqual([
			["keyDown", "Shift", 8],
			["keyDown", "Control", 10],
			["keyDown", "Alt", 11],
			["keyDown", "Meta", 15],
			// Shift is part of the combo, so the key reads as the shifted "A".
			["keyDown", "A", 15],
			["keyUp", "A", 15],
			["keyUp", "Meta", 11],
			["keyUp", "Alt", 10],
			["keyUp", "Control", 8],
			["keyUp", "Shift", 0],
		]);
		expect(held.modifierMask()).toBe(0);
	});

	it("keyDown Shift stays held, and a later press releases only its own modifiers", () => {
		const held = new HeldInput();
		held.keyDown("Shift");
		held.keyDown("Control");
		const steps = held.press("Alt+x");
		// Shift and Control were already held, so only Alt is pressed and released.
		// Held Shift makes the key "X", and Control suppresses its text.
		expect(steps.map((s) => [s.type, s.descriptor.key, s.modifiers])).toEqual([
			["keyDown", "Alt", 11],
			["keyDown", "X", 11],
			["keyUp", "X", 11],
			["keyUp", "Alt", 10],
		]);
		expect(steps[1].descriptor.text).toBeUndefined();
		expect(held.modifierMask()).toBe(10);
	});

	it("keyUp of a combo releases the modifiers it names that are still held", () => {
		const held = new HeldInput();
		held.keyDown("Control");
		held.keyDown("Shift");
		const steps = held.keyUp("Control+Shift+a");
		expect(steps.map((s) => [s.type, s.descriptor.key, s.modifiers])).toEqual([
			["keyUp", "A", 10],
			["keyUp", "Control", 8],
			["keyUp", "Shift", 0],
		]);
	});

	it("an alias such as Ctrl is held under its canonical key name", () => {
		const held = new HeldInput();
		const [step] = held.keyDown("Ctrl");
		expect(step.descriptor.key).toBe("Control");
		expect(step.modifiers).toBe(2);
	});

	it("attaches macOS editing commands to keyDown only", () => {
		const held = new HeldInput();
		// The key step follows the Meta keyDown, so the copy command sits on index 1.
		const [, down] = held.press("Meta+c");
		expect(down.commands).toEqual(["copy"]);
		const up = held.keyUp("Meta+c");
		expect(up.every((s) => s.commands.length === 0)).toBe(true);
	});

	it("skips insert commands from the editing table", () => {
		const held = new HeldInput();
		// Control+O maps to insertNewlineIgnoringFieldEditor and moveBackward.
		const [, down] = held.keyDown("Control+o");
		expect(down.commands).toEqual(["moveBackward"]);
	});
});

describe("HeldInput event contents follow held modifiers", () => {
	it("held Shift makes a later press a produce key A with text A", () => {
		const held = new HeldInput();
		held.keyDown("Shift");
		// Shift was already held, so the key's keyDown is the first step.
		const [down] = held.press("a");
		expect(down.descriptor.key).toBe("A");
		expect(down.descriptor.text).toBe("A");
	});

	it("held Control drops the text of a later press, so no character is typed", () => {
		const held = new HeldInput();
		held.keyDown("Control");
		const steps = held.press("c");
		expect(steps[0].descriptor.key).toBe("c");
		expect(steps[0].descriptor.text).toBeUndefined();
	});

	it("held Meta gives the later key its macOS copy command", () => {
		const held = new HeldInput();
		held.keyDown("Meta");
		const [key] = held.press("c");
		expect(key.commands).toEqual(["copy"]);
	});

	it("clone plans on a copy and leaves the original state alone", () => {
		const held = new HeldInput();
		held.keyDown("Shift");
		const copy = held.clone();
		copy.keyDown("Control");
		expect(copy.modifierMask()).toBe(10);
		expect(held.modifierMask()).toBe(8);
	});
});

describe("HeldInput mouse buttons", () => {
	it("tracks pressed buttons as a bitmask until released", () => {
		const held = new HeldInput();
		expect(held.holdButton("middle")).toBe(4);
		expect(held.holdButton("left")).toBe(5);
		expect(held.releaseButton("middle")).toBe(1);
		expect(held.releaseButton("left")).toBe(0);
	});

	it("a press sets the last pressed button, and any release clears it", () => {
		const held = new HeldInput();
		held.holdButton("middle");
		expect(held.lastPressed()).toBe("middle");
		expect(held.buttonsMask()).toBe(4);
		held.releaseButton("middle");
		expect(held.lastPressed()).toBeUndefined();
		expect(held.buttonsMask()).toBe(0);
	});

	it("clone keeps the held buttons and the last pressed button", () => {
		const held = new HeldInput();
		held.holdButton("right");
		const copy = held.clone();
		expect(copy.lastPressed()).toBe("right");
		expect(copy.buttonsMask()).toBe(2);
		copy.releaseButton("right");
		expect(held.buttonsMask()).toBe(2);
	});
});
