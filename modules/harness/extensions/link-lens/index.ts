import {
	getLanguageFromPath,
	highlightCode,
	type ExtensionAPI,
	type ExtensionCommandContext,
	type Theme,
} from "@earendil-works/pi-coding-agent";
import {
	Key,
	matchesKey,
	truncateToWidth,
	visibleWidth,
	type Component,
	type Focusable,
	type KeybindingsManager,
	type TUI,
	type TuiMouseEvent,
	type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import { readFileSync, statSync } from "node:fs";
import { basename, extname } from "node:path";
import {
	cleanupTarget,
	openerForTarget,
	parseTarget,
	shouldInterceptClick,
	type ParsedTarget,
} from "./target.ts";

type LensContext = Pick<ExtensionCommandContext, "mode" | "cwd" | "ui">;

type PreviewRow = {
	lineNumber?: number;
	text: string;
	note?: boolean;
};

type PreviewDoc = {
	title: string;
	subtitle: string;
	rows: PreviewRow[];
	gutterWidth: number;
	highlightStart?: number;
	highlightEnd?: number;
	initialTop: number;
	target: ParsedTarget;
	openLabel: string;
	truncated: boolean;
};

type PreviewViewOptions = {
	theme: Theme;
	keybindings: KeybindingsManager;
	getRows: () => number;
	doc: PreviewDoc;
	onClose: () => void;
	onOpenExternal: () => void;
	requestRender: () => void;
};

const COMMAND = "lens";
const SHORTCUT = "ctrl+alt+l";
const WIDGET_KEY = "link-lens-hook";
const CLICK_HOOK_KEY = Symbol.for("pi-toolkit.link-lens.open-url-hook");
const RECENT_LIMIT = 48;
const MAX_PREVIEW_BYTES = 300_000;
const MAX_PREVIEW_LINES = 6_000;
const FETCH_TIMEOUT_MS = 8_000;

const HIDDEN_WIDGET: Component = {
	render: () => [],
	invalidate: () => {},
};

function pushRecent(recent: string[], value: string): void {
	const next = value.trim();
	if (!next) return;
	const idx = recent.findIndex((item) => item === next);
	if (idx >= 0) recent.splice(idx, 1);
	recent.unshift(next);
	if (recent.length > RECENT_LIMIT) recent.length = RECENT_LIMIT;
}

function parseMessageText(message: unknown): string {
	if (typeof message !== "object" || message === null || !("role" in message) || !("content" in message)) return "";
	const role = (message as { role: unknown }).role;
	const content = (message as { content: unknown }).content;
	if (role === "assistant") {
		if (!Array.isArray(content)) return "";
		return content
			.filter((part) => typeof part === "object" && part !== null && "type" in part && "text" in part && (part as { type: unknown }).type === "text")
			.map((part) => String((part as { text: unknown }).text))
			.join("\n");
	}
	if (role === "user") {
		if (typeof content === "string") return content;
		if (!Array.isArray(content)) return "";
		return content
			.filter((part) => typeof part === "object" && part !== null && "type" in part && "text" in part && (part as { type: unknown }).type === "text")
			.map((part) => String((part as { text: unknown }).text))
			.join("\n");
	}
	return "";
}

function extractReferences(text: string): string[] {
	const out: string[] = [];
	const seen = new Set<string>();
	const add = (value: string) => {
		const next = cleanupTarget(value);
		if (!next || seen.has(next)) return;
		seen.add(next);
		out.push(next);
	};

	for (const match of text.matchAll(/\[[^\]]+\]\(([^)]+)\)/g)) if (match[1]) add(match[1]);
	for (const match of text.matchAll(/https?:\/\/[^\s)\]>]+/g)) add(match[0]);
	for (const match of text.matchAll(/(?:^|[\s(])((?:~\/|\/|\.\.?\/|(?:[A-Za-z0-9_.-]+\/)+)[A-Za-z0-9_.-]+\.[A-Za-z0-9_.-]+(?::\d+|#L\d+(?:-L?\d+)?)?)/g)) {
		if (match[1]) add(match[1]);
	}
	return out;
}

function decodeBasicEntities(text: string): string {
	return text
		.replace(/&amp;/g, "&")
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&quot;/g, '"')
		.replace(/&#39;/g, "'")
		.replace(/&nbsp;/g, " ");
}

function htmlToText(html: string): string {
	return decodeBasicEntities(
		html
			.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "\n")
			.replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "\n")
			.replace(/<br\s*\/?>/gi, "\n")
			.replace(/<\/p>/gi, "\n\n")
			.replace(/<[^>]+>/g, " ")
			.replace(/[ \t]+/g, " ")
			.replace(/\n{3,}/g, "\n\n")
			.trim(),
	);
}

function clamp(number: number, min: number, max: number): number {
	return Math.min(max, Math.max(min, number));
}

function replaceTabs(line: string): string {
	return line.replace(/\t/g, "  ");
}

function languageFromContentType(contentType: string, urlPath: string): string | undefined {
	if (contentType.includes("application/json") || contentType.includes("+json")) return "json";
	if (contentType.includes("yaml")) return "yaml";
	if (contentType.includes("javascript")) return "javascript";
	if (contentType.includes("xml")) return "xml";
	if (contentType.includes("markdown")) return "markdown";
	return getLanguageFromPath(urlPath);
}

function highlightLines(lines: string[], lang: string | undefined): string[] {
	const cleaned = lines.map(replaceTabs);
	if (!lang) return cleaned;
	try {
		const highlighted = highlightCode(cleaned.join("\n"), lang);
		if (highlighted.length === cleaned.length) return highlighted;
	} catch {
		// Fall back to plain lines if highlighting fails or theme isn't initialized.
	}
	return cleaned;
}

function makePreviewRows(lines: string[], startAt: number, lang: string | undefined): { rows: PreviewRow[]; gutterWidth: number } {
	const highlighted = highlightLines(lines, lang);
	const gutterWidth = String(startAt + highlighted.length - 1).length;
	const rows: PreviewRow[] = highlighted.map((text, idx) => ({
		lineNumber: startAt + idx,
		text,
	}));
	return { rows, gutterWidth };
}

async function readUrl(target: URL): Promise<{ body: string; contentType: string }> {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
	try {
		const response = await fetch(target, {
			method: "GET",
			signal: controller.signal,
			headers: { accept: "text/markdown,text/plain,text/html,application/json,text/*,*/*;q=0.1" },
		});
		const body = await response.text();
		if (!response.ok) throw new Error(`HTTP ${response.status}`);
		const contentType = (response.headers.get("content-type") || "text/plain").toLowerCase();
		return { body, contentType };
	} finally {
		clearTimeout(timer);
	}
}

function truncateRows(lines: string[], preferredLine: number | undefined): { lines: string[]; start: number; truncated: boolean } {
	if (lines.length <= MAX_PREVIEW_LINES) return { lines, start: 0, truncated: false };
	if (!preferredLine || preferredLine < 1 || preferredLine > lines.length) {
		return { lines: lines.slice(0, MAX_PREVIEW_LINES), start: 0, truncated: true };
	}
	const half = Math.floor(MAX_PREVIEW_LINES / 2);
	const start = clamp(preferredLine - 1 - half, 0, Math.max(0, lines.length - MAX_PREVIEW_LINES));
	return { lines: lines.slice(start, start + MAX_PREVIEW_LINES), start, truncated: true };
}

function filePreview(target: Extract<ParsedTarget, { kind: "file" }>): PreviewDoc {
	const st = statSync(target.path, { throwIfNoEntry: false });
	if (!st || !st.isFile()) throw new Error(`File not found: ${target.path}`);
	const raw = readFileSync(target.path);
	if (raw.includes(0)) throw new Error("Binary file, preview is text-only");

	const sliced = raw.byteLength > MAX_PREVIEW_BYTES ? raw.subarray(0, MAX_PREVIEW_BYTES) : raw;
	const ext = extname(target.path).toLowerCase();
	let body = sliced.toString("utf8").replace(/\r\n/g, "\n");
	if (ext === ".html" || ext === ".htm") body = htmlToText(body);
	let lines = body.split("\n");
	let truncatedByBytes = raw.byteLength > sliced.byteLength;
	const range = truncateRows(lines, target.line);
	lines = range.lines;
	const lang = ext === ".html" || ext === ".htm" ? undefined : getLanguageFromPath(target.path);
	const { rows, gutterWidth } = makePreviewRows(lines, range.start + 1, lang);
	if (truncatedByBytes) rows.push({ text: "…", note: true }, { text: `[truncated at ${MAX_PREVIEW_BYTES.toLocaleString()} bytes]`, note: true });
	if (range.truncated) {
		truncatedByBytes = true;
		rows.push({ text: "…", note: true }, { text: `[truncated to ${MAX_PREVIEW_LINES.toLocaleString()} lines]`, note: true });
	}
	const initial = target.line ? clamp(target.line - 1 - range.start - 3, 0, Math.max(0, rows.length - 1)) : 0;
	const suffix = target.line ? `:${target.line}${target.lineEnd ? `-${target.lineEnd}` : ""}` : "";
	return {
		title: basename(target.path),
		subtitle: `${target.path}${suffix}`,
		rows,
		gutterWidth,
		highlightStart: target.line,
		highlightEnd: target.lineEnd ?? target.line,
		initialTop: initial,
		target,
		openLabel: openerForTarget(target).label,
		truncated: truncatedByBytes,
	};
}

async function urlPreview(target: Extract<ParsedTarget, { kind: "url" }>): Promise<PreviewDoc> {
	const { body, contentType } = await readUrl(target.url);
	const isHtml = contentType.includes("text/html") || contentType.includes("application/xhtml");
	const text = isHtml ? htmlToText(body) : body;
	const normal = text.replace(/\r\n/g, "\n");
	let lines = normal.split("\n");
	const byBytes = Buffer.byteLength(normal, "utf8") > MAX_PREVIEW_BYTES;
	if (byBytes) lines = Buffer.from(normal, "utf8").subarray(0, MAX_PREVIEW_BYTES).toString("utf8").split("\n");
	const range = truncateRows(lines, target.line);
	const lang = isHtml ? undefined : languageFromContentType(contentType, target.url.pathname);
	const { rows, gutterWidth } = makePreviewRows(range.lines, range.start + 1, lang);
	const truncated = byBytes || range.truncated;
	if (truncated) rows.push({ text: "…", note: true }, { text: "[truncated preview]", note: true });
	const initial = target.line ? clamp(target.line - 1 - range.start - 3, 0, Math.max(0, rows.length - 1)) : 0;
	const label = `${target.url.host}${target.url.pathname || "/"}`;
	return {
		title: label,
		subtitle: target.url.toString(),
		rows,
		gutterWidth,
		highlightStart: target.line,
		highlightEnd: target.lineEnd ?? target.line,
		initialTop: initial,
		target,
		openLabel: openerForTarget(target).label,
		truncated,
	};
}

async function buildPreview(target: ParsedTarget): Promise<PreviewDoc> {
	return target.kind === "file" ? filePreview(target) : urlPreview(target);
}

function pad(line: string, width: number): string {
	const cut = truncateToWidth(line, width, "…");
	return cut + " ".repeat(Math.max(0, width - visibleWidth(cut)));
}

class LensView implements Focusable {
	focused = false;
	capturesViewportInput = true;

	private readonly opts: PreviewViewOptions;
	private top: number;

	constructor(opts: PreviewViewOptions) {
		this.opts = opts;
		this.top = Math.max(0, opts.doc.initialTop);
	}

	private bodyRows(): number {
		const max = Math.max(10, Math.floor(this.opts.getRows() * 0.82));
		return Math.max(4, max - 5);
	}

	private maxTop(): number {
		return Math.max(0, this.opts.doc.rows.length - this.bodyRows());
	}

	private scroll(delta: number): boolean {
		const next = clamp(this.top + delta, 0, this.maxTop());
		if (next === this.top) return false;
		this.top = next;
		this.opts.requestRender();
		return true;
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (event.type === "wheel" && event.wheelDelta) {
			const changed = this.scroll(event.wheelDelta);
			return { handled: true, render: changed };
		}
		return undefined;
	}

	handleInput(data: string): void {
		const kb = this.opts.keybindings;
		if (kb.matches(data, "tui.select.cancel") || data === "q" || data === "Q") {
			this.opts.onClose();
			return;
		}
		if (matchesKey(data, Key.pageDown)) {
			this.scroll(this.bodyRows());
			return;
		}
		if (matchesKey(data, Key.pageUp)) {
			this.scroll(-this.bodyRows());
			return;
		}
		if (kb.matches(data, "tui.select.down") || data === "j" || matchesKey(data, Key.down)) {
			this.scroll(1);
			return;
		}
		if (kb.matches(data, "tui.select.up") || data === "k" || matchesKey(data, Key.up)) {
			this.scroll(-1);
			return;
		}
		if (data === "g") {
			this.top = 0;
			this.opts.requestRender();
			return;
		}
		if (data === "G") {
			this.top = this.maxTop();
			this.opts.requestRender();
			return;
		}
		if (data === "o" || data === "O") {
			this.opts.onOpenExternal();
		}
	}

	invalidate(): void {}

	private formatRow(row: PreviewRow): string {
		const { theme, doc } = this.opts;
		if (row.note || row.lineNumber === undefined) {
			return theme.fg("muted", row.text);
		}
		const num = String(row.lineNumber).padStart(doc.gutterWidth);
		const isTarget =
			doc.highlightStart !== undefined &&
			doc.highlightEnd !== undefined &&
			row.lineNumber >= doc.highlightStart &&
			row.lineNumber <= doc.highlightEnd;
		const gutter = isTarget
			? theme.bold(theme.fg("accent", `${num} ▸ `))
			: `${theme.fg("dim", num)} ${theme.fg("border", "│")} `;
		return `${gutter}${row.text}`;
	}

	render(width: number): string[] {
		const inner = Math.max(20, width - 2);
		const bodyRows = this.bodyRows();
		this.top = clamp(this.top, 0, this.maxTop());
		const total = this.opts.doc.rows.length;
		const end = Math.min(total, this.top + bodyRows);
		const frameTop = this.opts.theme.fg("border", `┌${"─".repeat(inner)}┐`);
		const frameBottom = this.opts.theme.fg("border", `└${"─".repeat(inner)}┘`);
		const side = this.opts.theme.fg("border", "│");
		const title = this.opts.theme.bold(this.opts.theme.fg("accent", `Link lens · ${this.opts.doc.title}`));
		const subtitle = this.opts.theme.fg("muted", this.opts.doc.subtitle);
		const hint = this.opts.theme.fg(
			"muted",
			`${this.top + 1}-${end}/${total}  j/k scroll  PgUp/PgDn page  g/G ends  o ${this.opts.doc.openLabel}  q close${this.opts.doc.truncated ? "  (truncated)" : ""}`,
		);
		const body = this.opts.doc.rows.slice(this.top, end).map((row) => this.formatRow(row));
		while (body.length < bodyRows) body.push("");
		return [
			frameTop,
			`${side}${pad(title, inner)}${side}`,
			`${side}${pad(subtitle, inner)}${side}`,
			`${side}${pad(hint, inner)}${side}`,
			...body.map((line) => `${side}${pad(line, inner)}${side}`),
			frameBottom,
		];
	}
}

type ClickHandler = (url: string, fallback: (url: string) => void) => void;

function subscribeToLinkClicks(tui: TUI, handler: ClickHandler): (() => void) | undefined {
	// Pi can keep the same renderer across extension reloads. Install one
	// wrapper on it and swap only the session's subscription.
	const installed: unknown = Reflect.get(tui, CLICK_HOOK_KEY);
	if (typeof installed === "object" && installed !== null &&
		"subscribe" in installed && typeof installed.subscribe === "function") {
		const unsubscribe: unknown = installed.subscribe(handler);
		return typeof unsubscribe === "function" ? () => { unsubscribe(); } : undefined;
	}

	const original: unknown = Reflect.get(tui, "openUrl");
	if (typeof original !== "function") return;
	let listener: ClickHandler | undefined;
	const hook = {
		subscribe(next: ClickHandler) {
			listener = next;
			return () => { if (listener === next) listener = undefined; };
		},
	};
	const fallback = (url: string) => {
		// The widget gets a proxy that follows the current renderer. A pending
		// preview from one renderer must not call a replacement renderer's hook.
		if (Reflect.get(tui, CLICK_HOOK_KEY) === hook) Reflect.apply(original, tui, [url]);
	};
	const wrapped = (url: string) => {
		if (listener && shouldInterceptClick(url)) listener(url, fallback);
		else fallback(url);
	};
	Reflect.set(tui, CLICK_HOOK_KEY, hook);
	Reflect.set(tui, "openUrl", wrapped);
	return hook.subscribe(handler);
}

export default function linkLens(pi: ExtensionAPI): void {
	let active = false;
	let unsubscribeClicks: (() => void) | undefined;
	let opening = false;
	let closeActive: (() => void) | undefined;
	const recent: string[] = [];

	const rememberFromMessage = (message: unknown) => {
		const text = parseMessageText(message);
		if (!text) return;
		for (const ref of extractReferences(text)) pushRecent(recent, ref);
	};

	const notifyError = (ctx: LensContext, error: unknown) => {
		if (!active) return;
		const message = error instanceof Error ? error.message : String(error);
		ctx.ui.notify(`Link lens: ${message}`, "warning");
	};

	const openExternal = async (target: ParsedTarget) => {
		const open = openerForTarget(target);
		const result = await pi.exec(open.command, open.args, { timeout: 10_000 });
		if (result.code !== 0) throw new Error((result.stderr || result.stdout).trim() || `Failed to run ${open.command}`);
	};

	const openPreview = async (ctx: LensContext, rawTarget: string, source: "command" | "click"): Promise<boolean> => {
		if (!active) return false;
		if (ctx.mode !== "tui") {
			if (source === "command") ctx.ui.notify("/lens needs the interactive TUI", "error");
			return false;
		}
		const parsed = parseTarget(rawTarget, ctx.cwd);
		if (!parsed) {
			if (source === "command") ctx.ui.notify(`Link lens: cannot parse target "${rawTarget}"`, "warning");
			return false;
		}
		pushRecent(recent, parsed.raw);
		if (opening) return true;
		opening = true;
		try {
			const doc = await buildPreview(parsed);
			if (!active) return false;
			closeActive?.();
			let closeThis: (() => void) | undefined;
			void ctx.ui
				.custom<void>(
					(tui, theme, keybindings, done) => {
						let closed = false;
						const close = () => {
							if (closed) return;
							closed = true;
							done();
						};
						const view = new LensView({
							theme,
							keybindings,
							getRows: () => tui.terminal.rows,
							doc,
							onClose: close,
							onOpenExternal: () => {
								void openExternal(doc.target).catch((error) => notifyError(ctx, error));
							},
							requestRender: () => tui.requestRender(),
						});
						closeThis = close;
						closeActive = close;
						return view;
					},
					{
						overlay: true,
						overlayOptions: { anchor: "center", width: "82%", minWidth: 52, maxHeight: "84%", margin: 1 },
					},
				)
				.catch((error) => notifyError(ctx, error))
				.finally(() => {
					if (closeThis && closeActive === closeThis) closeActive = undefined;
				});
			return true;
		} catch (error) {
			notifyError(ctx, error);
			return false;
		} finally {
			opening = false;
		}
	};

	pi.on("session_start", (_event, ctx) => {
		active = true;
		if (ctx.mode !== "tui") return;
		ctx.ui.setWidget(WIDGET_KEY, (tui) => {
			unsubscribeClicks?.();
			unsubscribeClicks = subscribeToLinkClicks(tui, (url, fallback) => {
				void openPreview(ctx, url, "click")
					.then((opened) => { if (active && !opened) fallback(url); })
					.catch((error) => notifyError(ctx, error));
			});
			return HIDDEN_WIDGET;
		});
	});

	pi.on("session_shutdown", () => {
		active = false;
		unsubscribeClicks?.();
		unsubscribeClicks = undefined;
	});

	pi.on("message_end", (event) => {
		rememberFromMessage(event.message);
	});

	pi.registerCommand(COMMAND, {
		description: "Preview a path or URL in an overlay (/lens <target>, /lens pick)",
		handler: async (args, ctx) => {
			const trimmed = args.trim();
			if (trimmed === "pick") {
				if (recent.length === 0) {
					ctx.ui.notify("Link lens: no recent references yet", "info");
					return;
				}
				const picked = await ctx.ui.select("Link lens recent targets", recent.slice(0, 20));
				if (!picked) return;
				await openPreview(ctx, picked, "command");
				return;
			}
			if (trimmed.length > 0) {
				await openPreview(ctx, trimmed, "command");
				return;
			}
			if (recent.length > 0) {
				await openPreview(ctx, recent[0] ?? "", "command");
				return;
			}
			const input = await ctx.ui.input("Link lens", "Path, path:line, or URL");
			if (!input) return;
			await openPreview(ctx, input, "command");
		},
	});

	pi.registerShortcut(SHORTCUT, {
		description: "Open link lens (/lens)",
		handler: () => {
			pi.sendUserMessage(`/${COMMAND}`, { expandPromptTemplates: true });
		},
	});
}
