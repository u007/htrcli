import { describe, expect, it } from "bun:test";
import { resolveMouseButton } from "./mouseButtons";

describe("resolveMouseButton", () => {
	it("maps each button to its DOM button and buttons bit", () => {
		expect(resolveMouseButton("left")).toEqual({
			name: "left",
			domButton: 0,
			buttonsBit: 1,
		});
		expect(resolveMouseButton("middle")).toEqual({
			name: "middle",
			domButton: 1,
			buttonsBit: 4,
		});
		expect(resolveMouseButton("right")).toEqual({
			name: "right",
			domButton: 2,
			buttonsBit: 2,
		});
		expect(resolveMouseButton("back")).toEqual({
			name: "back",
			domButton: 3,
			buttonsBit: 8,
		});
		expect(resolveMouseButton("forward")).toEqual({
			name: "forward",
			domButton: 4,
			buttonsBit: 16,
		});
	});

	it("rejects unknown names and prototype keys instead of clicking left", () => {
		expect(() => resolveMouseButton("side")).toThrow('unknown button "side"');
		expect(() => resolveMouseButton("toString")).toThrow(
			'unknown button "toString"',
		);
	});
});
