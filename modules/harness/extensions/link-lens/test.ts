/**
 * Unit tests for link-lens target parsing, click routing, and opener launch args.
 * Run standalone:
 *   node --experimental-strip-types modules/harness/extensions/link-lens/test.ts
 */

import {
	DefaultResourceLoader,
	ExtensionRunner,
	ModelRegistry,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { ProcessTerminal, TuiAltScreen } from "@earendil-works/pi-tui";
import { strict as assert } from "node:assert";
import { mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test as nodeTest } from "node:test";
import { setImmediate } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import {
	openerForTarget,
	parseTarget,
	resolveEditor,
	shellQuote,
	shouldInterceptClick,
	type ParsedTarget,
} from "./target.ts";
import linkLens from "./index.ts";

let pass = 0;
let fail = 0;

function test(name: string, fn: () => void): void {
	try {
		fn();
		pass++;
		console.log(`  ✓ ${name}`);
	} catch (error) {
		fail++;
		console.log(`  ✗ ${name}: ${error instanceof Error ? error.message : String(error)}`);
	}
}

console.log("link-lens:");

test("index.ts loads cleanly under strip-types", () => {
	assert.equal(typeof linkLens, "function");
});

test("http(s) clicks are not intercepted", () => {
	assert.equal(shouldInterceptClick("https://example.com/owner/repo/pull/12"), false);
	assert.equal(shouldInterceptClick("http://localhost:8080/health"), false);
	assert.equal(shouldInterceptClick("HTTPS://example.com/a#L10"), false);
	assert.equal(shouldInterceptClick("mailto:test@example.com"), false);
});

test("local paths and file:// clicks are intercepted", () => {
	assert.equal(shouldInterceptClick("file:///tmp/demo.txt"), true);
	assert.equal(shouldInterceptClick("file:///tmp/demo.txt#L42"), true);
	assert.equal(shouldInterceptClick("modules/harness/extensions/link-lens/index.ts:12"), true);
	assert.equal(shouldInterceptClick("~/notes/todo.md#L10-L20"), true);
	assert.equal(shouldInterceptClick("README.md:12"), true);
});

test("parseTarget handles relative path:line and bare filename:line[:col]", () => {
	assert.deepEqual(parseTarget("src/app.ts:42", "/repo"), {
		kind: "file",
		raw: "src/app.ts:42",
		path: "/repo/src/app.ts",
		line: 42,
		lineEnd: undefined,
	});
	assert.deepEqual(parseTarget("package.json:10", "/repo"), {
		kind: "file",
		raw: "package.json:10",
		path: "/repo/package.json",
		line: 10,
		lineEnd: undefined,
	});
	assert.deepEqual(parseTarget("package.json:10:4", "/repo"), {
		kind: "file",
		raw: "package.json:10:4",
		path: "/repo/package.json",
		line: 10,
		lineEnd: undefined,
	});
});

test("parseTarget handles ~/path#L10-L20", () => {
	const parsed = parseTarget("~/notes/a.md#L10-L20", "/repo");
	assert.deepEqual(parsed, {
		kind: "file",
		raw: "~/notes/a.md#L10-L20",
		path: resolve(homedir(), "notes/a.md"),
		line: 10,
		lineEnd: 20,
	});
});

test("parseTarget handles file:// with hash line and encoded spaces", () => {
	const parsed = parseTarget("file:///tmp/my%20file.ts#L19", "/repo");
	assert.deepEqual(parsed, {
		kind: "file",
		raw: "file:///tmp/my%20file.ts#L19",
		path: "/tmp/my file.ts",
		line: 19,
		lineEnd: undefined,
	});
});

test("parseTarget handles file:// with colon line suffix", () => {
	const parsed = parseTarget("file:///tmp/demo.ts:88", "/repo");
	assert.deepEqual(parsed, {
		kind: "file",
		raw: "file:///tmp/demo.ts:88",
		path: "/tmp/demo.ts",
		line: 88,
		lineEnd: undefined,
	});
});

test("parseTarget still parses http(s) URLs for explicit /lens command", () => {
	const parsed = parseTarget("https://example.com/doc.md#L5-L9", "/repo");
	assert.equal(parsed?.kind, "url");
	if (parsed?.kind === "url") {
		assert.equal(parsed.url.toString(), "https://example.com/doc.md#L5-L9");
		assert.equal(parsed.line, 5);
		assert.equal(parsed.lineEnd, 9);
	}
});

test("resolveEditor prefers VISUAL, then EDITOR, then nvim", () => {
	assert.equal(resolveEditor({ VISUAL: "nvim", EDITOR: "vi" }), "nvim");
	assert.equal(resolveEditor({ EDITOR: "/opt/homebrew/bin/nvim" }), "/opt/homebrew/bin/nvim");
	assert.equal(resolveEditor({}), "nvim");
});

test("openerForTarget launches nvim +line in WezTerm tab for local file", () => {
	const target: ParsedTarget = {
		kind: "file",
		raw: "/repo/a b/demo.ts:42",
		path: "/repo/a b/demo.ts",
		line: 42,
	};
	const launch = openerForTarget(target, {
		env: {
			WEZTERM_PANE: "12",
			WEZTERM_EXECUTABLE_DIR: "/Applications/WezTerm.app/Contents/MacOS",
			SHELL: "/bin/zsh",
			VISUAL: "nvim",
		},
		fileExists: (p) => p === "/Applications/WezTerm.app/Contents/MacOS/wezterm",
	});
	assert.equal(launch.command, "/Applications/WezTerm.app/Contents/MacOS/wezterm");
	assert.equal(launch.label, "nvim");
	assert.deepEqual(launch.args, [
		"cli",
		"spawn",
		"--cwd",
		"/repo/a b",
		"--",
		"/bin/zsh",
		"-lic",
		"nvim +42 '/repo/a b/demo.ts'",
	]);
});

test("openerForTarget omits +line when file has no line target", () => {
	const target: ParsedTarget = {
		kind: "file",
		raw: "/repo/demo.ts",
		path: "/repo/demo.ts",
	};
	const launch = openerForTarget(target, {
		env: { WEZTERM_PANE: "3", SHELL: "/bin/zsh" },
		fileExists: () => false,
	});
	assert.equal(launch.command, "wezterm");
	assert.equal(launch.args[launch.args.length - 1], "nvim '/repo/demo.ts'");
});

test("openerForTarget falls back to system open outside WezTerm and for URLs", () => {
	const fileTarget: ParsedTarget = { kind: "file", raw: "/repo/demo.ts", path: "/repo/demo.ts", line: 10 };
	const fileLaunch = openerForTarget(fileTarget, { env: {}, platform: "darwin" });
	assert.deepEqual(fileLaunch, { command: "open", args: ["/repo/demo.ts"], label: "open" });

	const urlTarget: ParsedTarget = {
		kind: "url",
		raw: "https://example.com",
		url: new URL("https://example.com"),
	};
	const urlLaunch = openerForTarget(urlTarget, {
		env: { WEZTERM_PANE: "12", VISUAL: "nvim" },
		platform: "darwin",
	});
	assert.deepEqual(urlLaunch, { command: "open", args: ["https://example.com"], label: "open" });
});

test("shellQuote escapes single quotes safely", () => {
	assert.equal(shellQuote("/tmp/it's.txt"), "'/tmp/it'\\''s.txt'");
});

nodeTest("link clicks reach the native opener after an extension reload", async (t) => {
	const cwd = await mkdtemp(join(tmpdir(), "link-lens-test-"));
	t.after(() => rm(cwd, { recursive: true, force: true }));
	const fallbacks: string[] = [];
	const warnings: string[] = [];
	const tui = new TuiAltScreen(new ProcessTerminal(), false, cwd, {
		openUrl: (url) => { fallbacks.push(url); },
	});
	const runtime = await ModelRuntime.create({
		authPath: join(cwd, "auth.json"), modelsPath: null, modelsStorePath: join(cwd, "models.db"), refreshOnCreate: false,
	});
	const registry = new ModelRegistry(runtime);
	const loader = new DefaultResourceLoader({
		cwd, agentDir: cwd, settingsManager: SettingsManager.inMemory(), extensionFactories: [linkLens],
		noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
	});
	const start = async (reason: "startup" | "reload") => {
		await loader.reload();
		const { extensions, runtime } = loader.getExtensions();
		const runner = new ExtensionRunner(extensions, runtime, cwd, SessionManager.inMemory(cwd), registry);
		runner.setUIContext({
			...runner.getUIContext(),
			setWidget: (_key, content) => {
				// The hidden hook widget only uses the renderer, not its theme.
				if (typeof content === "function") Reflect.apply(content, undefined, [tui]);
			},
			notify: (message) => { warnings.push(message); },
		}, "tui");
		await runner.emit({ type: "session_start", reason });
		return runner;
	};
	const click = (url: string) => {
		const openUrl: unknown = Reflect.get(tui, "openUrl");
		assert.ok(typeof openUrl === "function");
		Reflect.apply(openUrl, tui, [url]);
	};
	const first = await start("startup");
	await first.emit({ type: "session_shutdown", reason: "reload" });
	first.invalidate();
	const second = await start("reload");

	const missing = pathToFileURL(join(cwd, "not-present.txt")).href;
	click(missing);
	await setImmediate();
	assert.deepEqual(fallbacks, [missing]);
	assert.equal(warnings.length, 1);
	assert.match(warnings[0] ?? "", /Link lens:/);

	// A preview already in flight must not notify or launch anything after teardown.
	click(missing);
	await second.emit({ type: "session_shutdown", reason: "reload" });
	second.invalidate();
	await setImmediate();
	const webUrl = "https://example.com";
	click(webUrl);
	assert.deepEqual(fallbacks, [missing, webUrl]);
	assert.equal(warnings.length, 1);
});

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
