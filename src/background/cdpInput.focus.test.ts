import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { ensureTabActive } from "./cdpInput";

type Win = { focused: boolean; state: string };

let calls: { api: string; args: unknown[] }[];
let tab: { active: boolean; windowId: number };
let win: Win;
const realChrome = (globalThis as { chrome?: unknown }).chrome;

beforeEach(() => {
	calls = [];
	tab = { active: true, windowId: 7 };
	win = { focused: true, state: "normal" };
	(globalThis as { chrome?: unknown }).chrome = {
		tabs: {
			get: async () => tab,
			update: async (...args: unknown[]) => {
				calls.push({ api: "tabs.update", args });
				return tab;
			},
		},
		windows: {
			get: async () => win,
			update: async (...args: unknown[]) => {
				calls.push({ api: "windows.update", args });
				return win;
			},
		},
	};
});

afterEach(() => {
	(globalThis as { chrome?: unknown }).chrome = realChrome;
});

describe("ensureTabActive", () => {
	it("does nothing when the tab is active and its window is focused", async () => {
		await ensureTabActive(1);
		expect(calls).toEqual([]);
	});

	it("activates an inactive tab in a focused window", async () => {
		tab.active = false;
		await ensureTabActive(1);
		expect(calls).toEqual([
			{ api: "tabs.update", args: [1, { active: true }] },
		]);
	});

	it("focuses an unfocused window without changing its state", async () => {
		win.focused = false;
		await ensureTabActive(1);
		expect(calls).toEqual([
			{ api: "windows.update", args: [7, { focused: true }] },
		]);
	});

	it("restores a minimized window and focuses it", async () => {
		win.state = "minimized";
		win.focused = false;
		await ensureTabActive(1);
		expect(calls).toEqual([
			{ api: "windows.update", args: [7, { focused: true, state: "normal" }] },
		]);
	});
});
