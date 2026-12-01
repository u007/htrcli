/**
 * Shared option-list formatting for error messages, used by the `pick` and
 * `select` actions so their cap and truncation wording cannot drift. Each
 * caller formats its own item labels; this owns only the cap and the suffix.
 */

/** Cap on options listed in an error message (mirrors htrcli's pickListMax). */
export const OPTION_LIST_MAX = 15;

/**
 * Join already-formatted option labels, capped at OPTION_LIST_MAX with an
 * "… and N more" suffix. `empty` is returned when the list has no items.
 */
export function formatOptionList(items: string[], empty: string): string {
	if (items.length === 0) return empty;
	const shown = items.slice(0, OPTION_LIST_MAX);
	const more =
		items.length > OPTION_LIST_MAX
			? ` … and ${items.length - OPTION_LIST_MAX} more`
			: "";
	return shown.join(", ") + more;
}
