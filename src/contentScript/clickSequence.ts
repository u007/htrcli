import { resolveMouseButton } from "../utils/mouseButtons";

/**
 * Synthetic click sequence shared by element clicks, coordinate clicks and the
 * `pick` option click. Pointer events are dispatched immediately before/after
 * their mouse counterparts (pointerdown before mousedown, pointerup before
 * mouseup), which is the order real browsers produce and frameworks expect.
 * A non-left button ends with `auxclick` instead of `click`, as browsers do.
 */
export function dispatchClickSequence(
	element: Element,
	x: number,
	y: number,
	button: string,
	count: number,
): void {
	const spec = resolveMouseButton(button);
	// `buttons` lists the pressed buttons: the bit is set on down, cleared after up.
	const init = (pressed: boolean): PointerEventInit => ({
		bubbles: true,
		cancelable: true,
		view: window,
		pointerId: 1,
		pointerType: "mouse",
		button: spec.domButton,
		buttons: pressed ? spec.buttonsBit : 0,
		clientX: x,
		clientY: y,
	});
	const makeEvent = (type: string): Event => {
		const pressed = type === "pointerdown" || type === "mousedown";
		if (type.startsWith("pointer") && typeof PointerEvent !== "undefined") {
			return new PointerEvent(type, init(pressed));
		}
		return new MouseEvent(type, init(pressed));
	};

	const singleClickSequence = [
		"pointerover",
		"mouseover",
		"mouseenter",
		"pointerdown",
		"mousedown",
		"pointerup",
		"mouseup",
		spec.name === "left" ? "click" : "auxclick",
	];

	for (let i = 0; i < count; i++) {
		for (const eventType of singleClickSequence) {
			element.dispatchEvent(makeEvent(eventType));
		}
	}

	// dblclick fires after both click sequences, matching the DOM Level 3 event order
	if (count === 2) {
		element.dispatchEvent(new MouseEvent("dblclick", init(false)));
	}
}
