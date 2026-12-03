/**
 * Held keyboard modifiers and mouse buttons, tracked across commands.
 *
 * Mirrors Playwright's `Keyboard` and `Mouse` classes: `keydown Shift` keeps
 * Shift held until `keyup Shift`, so a later `press a` sends the modifier.
 * Each key event takes its key and text from the modifiers held when it fires,
 * and carries that modifier bitmask. macOS editing commands go on keyDown events.
 */

import {
	applyHeldModifiers,
	type CdpKeyDescriptor,
	MODIFIER_BITS,
	type ModifierName,
	type ResolvedKeySpec,
	resolveKeySpec,
} from "./keyMap";
import { MAC_EDITING_COMMANDS } from "./macEditingCommands";
import { type MouseButtonName, resolveMouseButton } from "./mouseButtons";

/** Order Playwright presses and releases modifiers in. */
const MODIFIER_ORDER: ModifierName[] = ["Shift", "Control", "Alt", "Meta"];

/** Physical modifier codes, so `Ctrl`, `Control` and `ControlLeft` all hold Control. */
const MODIFIER_BY_CODE: Partial<Record<string, ModifierName>> = {
	ShiftLeft: "Shift",
	ControlLeft: "Control",
	AltLeft: "Alt",
	MetaLeft: "Meta",
};

export interface KeyStep {
	type: "keyDown" | "keyUp";
	descriptor: CdpKeyDescriptor;
	/** CDP modifier bits held when this event fires. */
	modifiers: number;
	/** macOS editing commands for a keyDown. Empty for keyUp. Used by trusted input on macOS only. */
	commands: string[];
}

/** True when the browser runs on macOS, where editing commands apply. */
export function isMacPlatform(): boolean {
	return navigator.platform.startsWith("Mac");
}

function macCommandsFor(modifiers: number, code: string): string[] {
	const parts: string[] = MODIFIER_ORDER.filter(
		(name) => modifiers & MODIFIER_BITS[name],
	);
	parts.push(code);
	const entry = MAC_EDITING_COMMANDS[parts.join("+")];
	if (entry === undefined) return [];
	const list = typeof entry === "string" ? [entry] : entry;
	// Playwright drops the trailing ":" and skips insert commands.
	return list
		.filter((command) => !command.startsWith("insert"))
		.map((command) => command.slice(0, -1));
}

export class HeldInput {
	private readonly modifiers = new Set<ModifierName>();
	private readonly buttons = new Set<MouseButtonName>();
	/** Set by a press, cleared by any release. Playwright's `_lastButton`. */
	private lastButton: MouseButtonName | undefined;

	/** The button a `mouseMoved` reports while held. Undefined when none was pressed since the last release. */
	lastPressed(): MouseButtonName | undefined {
		return this.lastButton;
	}

	modifierMask(): number {
		let mask = 0;
		for (const name of this.modifiers) mask |= MODIFIER_BITS[name];
		return mask;
	}

	buttonsMask(): number {
		let mask = 0;
		for (const name of this.buttons)
			mask |= resolveMouseButton(name).buttonsBit;
		return mask;
	}

	/** Holds a mouse button. Returns the `buttons` bitmask after the press. */
	holdButton(name: MouseButtonName): number {
		this.buttons.add(name);
		this.lastButton = name;
		return this.buttonsMask();
	}

	/** Releases a mouse button. Returns the `buttons` bitmask after the release. */
	releaseButton(name: MouseButtonName): number {
		this.buttons.delete(name);
		this.lastButton = undefined;
		return this.buttonsMask();
	}

	/** A copy to plan on, so a failed dispatch can be dropped without changing state. */
	clone(): HeldInput {
		const copy = new HeldInput();
		for (const name of this.modifiers) copy.modifiers.add(name);
		for (const name of this.buttons) copy.buttons.add(name);
		copy.lastButton = this.lastButton;
		return copy;
	}

	/** Holds the modifiers in `spec` and presses its key. Modifiers stay held. */
	keyDown(spec: string): KeyStep[] {
		const resolved = resolveKeySpec(spec);
		const bare = MODIFIER_BY_CODE[resolved.descriptor.code];
		if (bare) {
			this.modifiers.add(bare);
			return [this.modifierStep("keyDown", bare)];
		}
		const steps: KeyStep[] = [];
		for (const name of MODIFIER_ORDER) {
			if (
				resolved.modifiers & MODIFIER_BITS[name] &&
				!this.modifiers.has(name)
			) {
				this.modifiers.add(name);
				steps.push(this.modifierStep("keyDown", name));
			}
		}
		steps.push(this.keyStep("keyDown", resolved));
		return steps;
	}

	/** Releases the key in `spec`, then the modifiers it names that are held. */
	keyUp(spec: string): KeyStep[] {
		const resolved = resolveKeySpec(spec);
		const bare = MODIFIER_BY_CODE[resolved.descriptor.code];
		if (bare) {
			this.modifiers.delete(bare);
			return [this.modifierStep("keyUp", bare)];
		}
		const steps = [this.keyStep("keyUp", resolved)];
		for (const name of [...MODIFIER_ORDER].reverse()) {
			if (
				resolved.modifiers & MODIFIER_BITS[name] &&
				this.modifiers.has(name)
			) {
				this.modifiers.delete(name);
				steps.push(this.modifierStep("keyUp", name));
			}
		}
		return steps;
	}

	/** Presses and releases `spec`. Releases only the modifiers this press added. */
	press(spec: string): KeyStep[] {
		const resolved = resolveKeySpec(spec);
		const heldBefore = new Set(this.modifiers);
		const steps = this.keyDown(spec);
		if (!MODIFIER_BY_CODE[resolved.descriptor.code]) {
			steps.push(this.keyStep("keyUp", resolved));
		}
		for (const name of [...MODIFIER_ORDER].reverse()) {
			if (this.modifiers.has(name) && !heldBefore.has(name)) {
				this.modifiers.delete(name);
				steps.push(this.modifierStep("keyUp", name));
			}
		}
		return steps;
	}

	/** One key event. Its key and text follow the modifiers held right now. */
	private keyStep(type: KeyStep["type"], resolved: ResolvedKeySpec): KeyStep {
		const modifiers = this.modifierMask() | resolved.modifiers;
		const descriptor = applyHeldModifiers(resolved.descriptor, modifiers);
		return {
			type,
			descriptor,
			modifiers,
			commands:
				type === "keyDown" ? macCommandsFor(modifiers, descriptor.code) : [],
		};
	}

	private modifierStep(type: KeyStep["type"], name: ModifierName): KeyStep {
		return this.keyStep(type, resolveKeySpec(name));
	}
}
