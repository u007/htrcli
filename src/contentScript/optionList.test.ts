import { describe, expect, it } from "bun:test";
import { formatOptionList, OPTION_LIST_MAX } from "./optionList";

describe("formatOptionList", () => {
	it("returns the empty text when there are no items", () => {
		expect(formatOptionList([], "(none)")).toBe("(none)");
	});

	it("lists exactly OPTION_LIST_MAX items with no 'more' suffix", () => {
		const items = Array.from({ length: OPTION_LIST_MAX }, (_, i) => `i${i}`);
		const out = formatOptionList(items, "(none)");
		expect(out).toBe(items.join(", "));
		expect(out).not.toContain("more");
	});

	it("caps at OPTION_LIST_MAX and reports the rest", () => {
		const items = Array.from(
			{ length: OPTION_LIST_MAX + 3 },
			(_, i) => `i${i}`,
		);
		const out = formatOptionList(items, "(none)");
		expect(out).toContain(`i${OPTION_LIST_MAX - 1}`);
		expect(out).not.toContain(`i${OPTION_LIST_MAX}`);
		expect(out).toContain(" … and 3 more");
	});
});
