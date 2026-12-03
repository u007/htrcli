/**
 * Mouse button table, one entry per button name a command may send.
 *
 * left, middle and right follow Playwright's `page.mouse`. back and forward
 * are the browser's side buttons (DOM buttons 3 and 4, CDP `back`/`forward`).
 * Playwright does not expose them. Synthetic events fire `auxclick` for them
 * but cannot trigger history navigation, so only trusted input can navigate.
 */

export type MouseButtonName = "left" | "middle" | "right" | "back" | "forward";

export interface MouseButtonSpec {
	name: MouseButtonName;
	/** DOM `MouseEvent.button` value. */
	domButton: number;
	/** `buttons` bit: CDP `Input.dispatchMouseEvent` and DOM `buttons` share it. */
	buttonsBit: number;
}

const MOUSE_BUTTONS: Record<MouseButtonName, MouseButtonSpec> = {
	left: { name: "left", domButton: 0, buttonsBit: 1 },
	middle: { name: "middle", domButton: 1, buttonsBit: 4 },
	right: { name: "right", domButton: 2, buttonsBit: 2 },
	back: { name: "back", domButton: 3, buttonsBit: 8 },
	forward: { name: "forward", domButton: 4, buttonsBit: 16 },
};

export function resolveMouseButton(name: string): MouseButtonSpec {
	if (!Object.hasOwn(MOUSE_BUTTONS, name)) {
		throw new Error(
			`resolveMouseButton: unknown button "${name}" (use left, middle, right, back or forward)`,
		);
	}
	return MOUSE_BUTTONS[name as MouseButtonName];
}
