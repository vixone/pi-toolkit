/**
 * Turns footer statuses (ctx.ui.setStatus key/text) into HUD rows. Known keys
 * get a short label and their own coloring; anything else falls back to the
 * key as label. Colors are theme token names, painted by the view, so a
 * status's own ANSI styling is dropped and ghost mode can dim it.
 */

export type Tone = "accent" | "text" | "muted" | "warning" | "error" | "success";
export type Part = { text: string; tone: Tone };
export type StatusRow = { label: string; parts: Part[] };

const ANSI = /\x1b\[[0-9;:?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;

export function stripAnsi(s: string): string {
	return s.replace(ANSI, "");
}

/** Display order: lower first. Unknown keys go last, by key. */
const ORDER: Record<string, number> = { focus: 0, "ops-mode": 1, "rig-context": 2 };

export function statusRows(key: string, raw: string): StatusRow[] {
	// Ignore retired lead-worker rows, including when an older OpenRig sends them.
	if (key === "rig-autofresh" || key === "rig-telemetry") return [];
	const text = stripAnsi(raw).trim();
	if (!text) return [];
	switch (key) {
		case "focus": {
			const body = text.replace(/^🎯\s*/u, "");
			const [id, ...rest] = body.split(" — ");
			const parts: Part[] = [{ text: id ?? body, tone: "accent" }];
			if (rest.length) parts.push({ text: rest.join(" — "), tone: "text" });
			return [{ label: "focus", parts }];
		}
		case "mission-goal":
			return [{ label: "goal", parts: [{ text, tone: "success" }] }];
		case "ops-mode":
			return [{ label: "mode", parts: [{ text, tone: "warning" }] }];
		case "rig-context":
			return [{ label: "warn", parts: [{ text, tone: "warning" }] }];
		default:
			return [{ label: key.replace(/^rig-/, "").slice(0, 6), parts: [{ text, tone: "text" }] }];
	}
}

/** All rows for a status map, in display order. */
export function allStatusRows(statuses: ReadonlyMap<string, string>): StatusRow[] {
	return [...statuses]
		.sort(([a], [b]) => (ORDER[a] ?? 99) - (ORDER[b] ?? 99) || a.localeCompare(b))
		.flatMap(([key, text]) => statusRows(key, text));
}
