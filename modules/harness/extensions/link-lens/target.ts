import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";

export type ParsedTarget =
	| { kind: "file"; raw: string; path: string; line?: number; lineEnd?: number }
	| { kind: "url"; raw: string; url: URL; line?: number; lineEnd?: number };

export type LaunchSpec = {
	command: string;
	args: string[];
	label: string;
};

export type OpenerOptions = {
	env?: NodeJS.ProcessEnv;
	platform?: NodeJS.Platform;
	fileExists?: (path: string) => boolean;
};

export function cleanupTarget(input: string): string {
	let out = input.trim();
	const markdown = /^\[[^\]]+\]\((.+)\)$/.exec(out);
	if (markdown) out = markdown[1] ?? out;
	out = out.replace(/^<(.+)>$/, "$1");
	out = out.replace(/^(["'`])(.+)\1$/, "$2");
	out = out.replace(/[),.;]+$/, "");
	return out.trim();
}

export function splitPathAndLine(ref: string): { base: string; line?: number; lineEnd?: number } {
	const hash = /^(.*)#L(\d+)(?:-L?(\d+))?$/i.exec(ref);
	if (hash) {
		const line = Number.parseInt(hash[2] ?? "", 10);
		const lineEnd = hash[3] ? Number.parseInt(hash[3], 10) : undefined;
		if (Number.isFinite(line) && line > 0) return { base: hash[1] ?? ref, line, lineEnd };
	}
	const colon = /^(.+?):(\d+)(?::\d+)?$/.exec(ref);
	if (colon) {
		const base = colon[1] ?? "";
		const looksLikeFile = base.includes("/") || base.includes("\\") || /\.[A-Za-z0-9_-]+$/.test(base);
		const line = Number.parseInt(colon[2] ?? "", 10);
		if (looksLikeFile && Number.isFinite(line) && line > 0) return { base, line };
	}
	return { base: ref };
}

export function shouldInterceptClick(rawInput: string): boolean {
	const raw = cleanupTarget(rawInput);
	if (!raw) return false;
	if (/^https?:\/\//i.test(raw)) return false;
	if (/^file:\/\//i.test(raw)) return true;
	if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) return false;
	if (/^(?:mailto|tel|slack|vscode|obsidian|iterm2|raycast):/i.test(raw)) return false;
	return true;
}

export function parseTarget(rawInput: string, cwd: string): ParsedTarget | undefined {
	const raw = cleanupTarget(rawInput);
	if (!raw) return undefined;

	if (/^https?:\/\//i.test(raw)) {
		try {
			const url = new URL(raw);
			const lineInfo = splitPathAndLine(url.hash || "");
			return {
				kind: "url",
				raw,
				url,
				line: lineInfo.line,
				lineEnd: lineInfo.lineEnd,
			};
		} catch {
			return undefined;
		}
	}

	if (/^file:\/\//i.test(raw)) {
		try {
			const file = new URL(raw);
			const lineInfo = splitPathAndLine(file.hash || "");
			let decodedPath = decodeURIComponent(file.pathname);
			let line = lineInfo.line;
			let lineEnd = lineInfo.lineEnd;
			if (line === undefined) {
				const fromPath = splitPathAndLine(decodedPath);
				decodedPath = fromPath.base;
				line = fromPath.line;
				lineEnd = fromPath.lineEnd;
			}
			return {
				kind: "file",
				raw,
				path: decodedPath,
				line,
				lineEnd,
			};
		} catch {
			return undefined;
		}
	}

	const split = splitPathAndLine(raw);
	let base = split.base;
	if (base.startsWith("~/")) base = resolve(homedir(), base.slice(2));
	const path = isAbsolute(base) ? base : resolve(cwd, base);
	return { kind: "file", raw, path, line: split.line, lineEnd: split.lineEnd };
}

export function shellQuote(value: string): string {
	return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function resolveEditor(env: NodeJS.ProcessEnv = process.env): string {
	const configured = (env.VISUAL || env.EDITOR || "").trim();
	return configured || "nvim";
}

function isLineFlagEditor(editor: string): boolean {
	const firstToken = editor.split(/\s+/)[0] ?? "";
	const bin = firstToken.split("/").pop() ?? "";
	return /^(?:n?vim|vi|vimdiff|view|nano|less|emacs|emacsclient|helix|hx|micro)$/.test(bin);
}

export function systemOpenerFor(target: string, platform: NodeJS.Platform = process.platform): LaunchSpec {
	if (platform === "darwin") return { command: "open", args: [target], label: "open" };
	if (platform === "win32") return { command: "rundll32", args: ["url.dll,FileProtocolHandler", target], label: "open" };
	return { command: "xdg-open", args: [target], label: "open" };
}

export function openerForTarget(target: ParsedTarget, opts: OpenerOptions = {}): LaunchSpec {
	const env = opts.env ?? process.env;
	const platform = opts.platform ?? process.platform;
	const fileExists = opts.fileExists ?? existsSync;

	if (target.kind === "url") return systemOpenerFor(target.raw, platform);

	if (env.WEZTERM_PANE) {
		const bundled = env.WEZTERM_EXECUTABLE_DIR ? join(env.WEZTERM_EXECUTABLE_DIR, "wezterm") : "";
		const wezterm = bundled && fileExists(bundled) ? bundled : "wezterm";
		const shell = env.SHELL || "/bin/zsh";
		const editor = resolveEditor(env);
		const lineArg = target.line && isLineFlagEditor(editor) ? `+${target.line} ` : "";
		const script = `${editor} ${lineArg}${shellQuote(target.path)}`;
		const label = (editor.split(/\s+/)[0] ?? "nvim").split("/").pop() || "nvim";
		return {
			command: wezterm,
			args: ["cli", "spawn", "--cwd", dirname(target.path), "--", shell, "-lic", script],
			label,
		};
	}

	return systemOpenerFor(target.path, platform);
}
