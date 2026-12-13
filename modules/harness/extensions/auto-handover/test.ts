import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { registerContinuation } from "../continuation/core.ts";
import autoHandover, {
	checkpointMessagePatch,
	DEFAULT_STATE,
	parsePersistedState,
	preferencePath,
	readPreference,
	restoreState,
	writePreference,
} from "./index.ts";

const root = mkdtempSync(join(tmpdir(), "auto-handover-test-"));
after(() => rmSync(root, { recursive: true, force: true }));

test("new sessions default auto handover off at 150k", () => {
	assert.deepEqual(readPreference(join(root, "missing.json")), DEFAULT_STATE);
	assert.deepEqual(restoreState([], DEFAULT_STATE), { enabled: false, thresholdTokens: 150_000 });
});

test("seat preference controls a session without local state", () => {
	const preferred = { enabled: false, thresholdPercent: 65 };
	assert.deepEqual(restoreState([], preferred), preferred);
});

test("session state wins when resuming an existing branch", () => {
	const entries = [
		{ type: "custom", customType: "auto-handover-state", data: { enabled: true, thresholdPercent: 80 } },
	];
	assert.deepEqual(restoreState(entries, { enabled: false, thresholdPercent: 60 }), {
		enabled: true,
		thresholdPercent: 80,
	});
});

test("preference path honors an explicit absolute override before ordinary fallbacks", () => {
	const explicit = join(root, "seat-a", "auto-handover.json");
	assert.equal(preferencePath({
		PI_AUTO_HANDOVER_PREFERENCE_FILE: explicit,
		PI_CODING_AGENT_DIR: join(root, "agent"),
	}, "/unused"), explicit);
	assert.equal(preferencePath({ PI_AUTO_HANDOVER_PREFERENCE_FILE: "  ", PI_CODING_AGENT_DIR: join(root, "agent") }, "/unused"), join(root, "agent", "auto-handover.json"));
	assert.equal(preferencePath({}, join(root, "home")), join(root, "home", ".pi", "agent", "auto-handover.json"));
	assert.throws(
		() => preferencePath({ PI_AUTO_HANDOVER_PREFERENCE_FILE: "relative/auto-handover.json" }, join(root, "home")),
		/PI_AUTO_HANDOVER_PREFERENCE_FILE.*absolute/i,
	);
});

test("disabled process gate registers nothing and ignores preference configuration", () => {
	const sharedPreference = join(root, "disabled-shared.json");
	writeFileSync(sharedPreference, '{\n  "enabled": true,\n  "thresholdPercent": 88\n}\n');
	const beforeBody = readFileSync(sharedPreference, "utf8");
	const beforeMtime = statSync(sharedPreference, { bigint: true }).mtimeNs;
	const registrations: string[] = [];
	const pi: any = {
		on: (name: string) => registrations.push(`event:${name}`),
		registerCommand: (name: string) => registrations.push(`command:${name}`),
		appendEntry: () => registrations.push("entry"),
		getCommands: () => [],
		sendUserMessage: () => registrations.push("message"),
		events: {
			on: (name: string) => registrations.push(`bus:${name}`),
			emit: () => registrations.push("bus-emit"),
		},
	};
	const previous = {
		enabled: process.env.PI_AUTO_HANDOVER_ENABLED,
		preference: process.env.PI_AUTO_HANDOVER_PREFERENCE_FILE,
		agentDir: process.env.PI_CODING_AGENT_DIR,
	};
	process.env.PI_AUTO_HANDOVER_ENABLED = "0";
	process.env.PI_AUTO_HANDOVER_PREFERENCE_FILE = "relative/must-be-ignored.json";
	process.env.PI_CODING_AGENT_DIR = join(root, "must-not-be-used");
	try {
		autoHandover(pi);
		autoHandover(pi);
	} finally {
		for (const [key, value] of [
			["PI_AUTO_HANDOVER_ENABLED", previous.enabled],
			["PI_AUTO_HANDOVER_PREFERENCE_FILE", previous.preference],
			["PI_CODING_AGENT_DIR", previous.agentDir],
		] as const) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
	assert.deepEqual(registrations, []);
	assert.equal(readFileSync(sharedPreference, "utf8"), beforeBody);
	assert.equal(statSync(sharedPreference, { bigint: true }).mtimeNs, beforeMtime);
});

test("unset, empty, and one process gate values preserve ordinary registration", () => {
	for (const value of [undefined, "", "1"]) {
		const registrations: string[] = [];
		const pi: any = {
			on: (name: string) => registrations.push(`event:${name}`),
			registerCommand: (name: string) => registrations.push(`command:${name}`),
			events: { on: (name: string) => registrations.push(`bus:${name}`), emit: () => {} },
		};
		const previousEnabled = process.env.PI_AUTO_HANDOVER_ENABLED;
		const previousPreference = process.env.PI_AUTO_HANDOVER_PREFERENCE_FILE;
		if (value === undefined) delete process.env.PI_AUTO_HANDOVER_ENABLED;
		else process.env.PI_AUTO_HANDOVER_ENABLED = value;
		process.env.PI_AUTO_HANDOVER_PREFERENCE_FILE = join(root, `ordinary-${value ?? "unset"}.json`);
		try {
			autoHandover(pi);
		} finally {
			if (previousEnabled === undefined) delete process.env.PI_AUTO_HANDOVER_ENABLED;
			else process.env.PI_AUTO_HANDOVER_ENABLED = previousEnabled;
			if (previousPreference === undefined) delete process.env.PI_AUTO_HANDOVER_PREFERENCE_FILE;
			else process.env.PI_AUTO_HANDOVER_PREFERENCE_FILE = previousPreference;
		}
		assert.ok(registrations.includes("command:auto"), value ?? "unset");
		assert.ok(registrations.includes("event:session_start"), value ?? "unset");
	}
});

test("relative preference override fails before registration when auto is enabled", () => {
	const registrations: string[] = [];
	const pi: any = {
		on: () => registrations.push("event"),
		registerCommand: () => registrations.push("command"),
		events: { on: () => registrations.push("bus"), emit: () => {} },
	};
	const previousEnabled = process.env.PI_AUTO_HANDOVER_ENABLED;
	const previousPreference = process.env.PI_AUTO_HANDOVER_PREFERENCE_FILE;
	process.env.PI_AUTO_HANDOVER_ENABLED = "1";
	process.env.PI_AUTO_HANDOVER_PREFERENCE_FILE = "relative/auto-handover.json";
	try {
		assert.throws(() => autoHandover(pi), /PI_AUTO_HANDOVER_PREFERENCE_FILE.*absolute/i);
	} finally {
		if (previousEnabled === undefined) delete process.env.PI_AUTO_HANDOVER_ENABLED;
		else process.env.PI_AUTO_HANDOVER_ENABLED = previousEnabled;
		if (previousPreference === undefined) delete process.env.PI_AUTO_HANDOVER_PREFERENCE_FILE;
		else process.env.PI_AUTO_HANDOVER_PREFERENCE_FILE = previousPreference;
	}
	assert.deepEqual(registrations, []);
});

test("invalid process gate values fail before registration", () => {
	for (const value of ["yes", "2", "false"]) {
		const registrations: string[] = [];
		const pi: any = {
			on: () => registrations.push("event"),
			registerCommand: () => registrations.push("command"),
			events: { on: () => registrations.push("bus"), emit: () => {} },
		};
		const previousEnabled = process.env.PI_AUTO_HANDOVER_ENABLED;
		const previousPreference = process.env.PI_AUTO_HANDOVER_PREFERENCE_FILE;
		process.env.PI_AUTO_HANDOVER_ENABLED = value;
		process.env.PI_AUTO_HANDOVER_PREFERENCE_FILE = join(root, "invalid-gate-shared.json");
		try {
			assert.throws(() => autoHandover(pi), /PI_AUTO_HANDOVER_ENABLED.*0.*1/i);
		} finally {
			if (previousEnabled === undefined) delete process.env.PI_AUTO_HANDOVER_ENABLED;
			else process.env.PI_AUTO_HANDOVER_ENABLED = previousEnabled;
			if (previousPreference === undefined) delete process.env.PI_AUTO_HANDOVER_PREFERENCE_FILE;
			else process.env.PI_AUTO_HANDOVER_PREFERENCE_FILE = previousPreference;
		}
		assert.deepEqual(registrations, [], value);
	}
});

test("preference writes atomically with private permissions", () => {
	const path = join(root, "nested", "auto-handover.json");
	writePreference(path, { enabled: false, thresholdPercent: 75 });
	assert.deepEqual(readPreference(path), { enabled: false, thresholdPercent: 75 });
	assert.equal(statSync(path).mode & 0o777, 0o600);
	assert.equal(readFileSync(path, "utf8"), '{\n  "enabled": false,\n  "thresholdPercent": 75\n}\n');
	writeFileSync(path, "not json\n");
	assert.deepEqual(readPreference(path), DEFAULT_STATE);
	assert.deepEqual(parsePersistedState({ enabled: true, thresholdPercent: 200 }), { enabled: true, thresholdPercent: 90 });
	for (const state of [
		{ enabled: true },
		{ enabled: true, thresholdTokens: 150_000, thresholdPercent: 75 },
		{ enabled: true, thresholdTokens: 0 },
		{ enabled: true, thresholdTokens: 150_000.1 },
	]) {
		assert.deepEqual(parsePersistedState(state), DEFAULT_STATE);
	}
});

let harnessNumber = 0;

function registerWithTestPreference(
	pi: Parameters<typeof autoHandover>[0],
	preference = join(root, `runtime-preference-${++harnessNumber}.json`),
	reader?: TestReader,
	dispatch?: Parameters<typeof autoHandover>[2],
) {
	const previous = process.env.PI_AUTO_HANDOVER_PREFERENCE_FILE;
	const previousGate = process.env.PI_AUTO_HANDOVER_ENABLED;
	process.env.PI_AUTO_HANDOVER_PREFERENCE_FILE = preference;
	process.env.PI_AUTO_HANDOVER_ENABLED = "1";
	try {
		autoHandover(pi, reader, dispatch);
	} finally {
		if (previous === undefined) delete process.env.PI_AUTO_HANDOVER_PREFERENCE_FILE;
		else process.env.PI_AUTO_HANDOVER_PREFERENCE_FILE = previous;
		if (previousGate === undefined) delete process.env.PI_AUTO_HANDOVER_ENABLED;
		else process.env.PI_AUTO_HANDOVER_ENABLED = previousGate;
	}
	return preference;
}

type TestReader = (id: string, selected: readonly string[]) => Promise<{ kind: "work"; ticket: string; fingerprint: string }>;

function autoHarness(options: {
	reader?: TestReader;
	commands?: Array<{ name: string; source: string }>;
	withContinuation?: boolean;
	fresh?: boolean;
	preference?: string;
} = {}) {
	const hooks = new Map<string, Array<(event: any, ctx: any) => unknown>>();
	const commandHandlers = new Map<string, (args: string, ctx: any) => Promise<void>>();
	const bus = new Map<string, Array<(data: any) => void>>();
	const busEvents: any[] = [];
	const sent: Array<{ text: string; options: unknown }> = [];
	const checkpoints: Array<{ message: { customType: string; content: string; display: boolean; details?: unknown }; options: unknown }> = [];
	const notifications: string[] = [];
	const statuses: Array<string | undefined> = [];
	const entries: any[] = options.fresh ? [] : [
		{ type: "custom", customType: "auto-handover-state", data: { enabled: true, thresholdPercent: 70 } },
	];
	let tokens: number | null = 0;
	let idle = true;
	let pending = false;
	let editor = "";
	let sourceSessionId = "source-session";
	let unknownSafety = false;
	const pi: any = {
		on: (name: string, handler: any) => hooks.set(name, [...(hooks.get(name) ?? []), handler]),
		registerCommand: (name: string, command: any) => commandHandlers.set(name, command.handler),
		appendEntry: (customType: string, data: unknown) => entries.push({ type: "custom", customType, data }),
		getCommands: () => options.commands ?? [{ name: "continue", source: "extension" }],
		sendUserMessage: (text: string, sendOptions: unknown) => sent.push({ text, options: sendOptions }),
		sendMessage: (message: typeof checkpoints[number]["message"], sendOptions: unknown) => checkpoints.push({ message, options: sendOptions }),
		events: {
			on: (topic: string, listener: (data: any) => void) => {
				bus.set(topic, [...(bus.get(topic) ?? []), listener]);
				return () => {};
			},
			emit: (topic: string, data: any) => {
				busEvents.push(data);
				for (const listener of bus.get(topic) ?? []) listener(data);
			},
		},
	};
	const ctx: any = {
		hasUI: true,
		cwd: root,
		getContextUsage: () => ({ percent: 75, tokens }),
		isIdle: () => idle,
		waitForIdle: async () => {},
		hasPendingMessages: () => {
			if (unknownSafety) throw new Error("unknown");
			return pending;
		},
		sessionManager: {
			getBranch: () => entries,
			getLeafId: () => "test-leaf",
			getSessionId: () => sourceSessionId,
			getSessionFile: () => "/sessions/source.jsonl",
		},
		ui: {
			theme: { fg: (_color: string, text: string) => text },
			setStatus: (_key: string, value: string | undefined) => statuses.push(value),
			notify: (text: string) => notifications.push(text),
			getEditorText: () => editor,
		},
	};
	const completion = Promise.withResolvers<void>();
	const preference = registerWithTestPreference(pi, options.preference, options.reader, (_id, message, authorize) => {
		if (!authorize()) return;
		pi.sendMessage(message, {triggerTurn:true});
		return completion.promise;
	});
	if (options.withContinuation) registerContinuation(pi);
	const fire = async (name: string, event: any = {}) => Promise.all((hooks.get(name) ?? []).map((handler) => handler(event, ctx)));
	const finalizeMessage = async (message: any) => {
		let current = message;
		for (const handler of hooks.get("message_end") ?? []) {
			const result: any = await handler({ type: "message_end", message: current }, ctx);
			if (result?.message) current = result.message;
		}
		return current;
	};
	return {
		ctx, sent, checkpoints, notifications, statuses, busEvents, entries, preference, completion,
		setTokens: (value: number | null) => { tokens = value; },
		start: () => fire("session_start", { reason: "startup" }),
		turn: async () => {
			const result = await hooks.get("turn_end")?.[0]?.({ outcome: "completed", entries: [] }, ctx);
			if (result === undefined) return;
			assert.ok(result && typeof result === "object" && "entries" in result && Array.isArray(result.entries)
				&& "continue" in result && typeof result.continue === "boolean");
			return { entries: result.entries, continue: result.continue };
		},
		settle: (aborted = false) => fire("agent_settled", { aborted }),
		finalizeMessage,
		fire,
		run: (args: string) => commandHandlers.get("auto")!(args, ctx),
		continue: (args: string) => commandHandlers.get("continue")!(args, ctx),
		emit: (data: any) => pi.events.emit("mission-stack:continue", data),
		setIdle: (value: boolean) => { idle = value; },
		setPending: (value: boolean) => { pending = value; },
		setEditor: (value: string) => { editor = value; },
		setSessionId: (value: string) => { sourceSessionId = value; },
		setUnknownSafety: (value: boolean) => { unknownSafety = value; },
	};
}

test("standalone auto does not enable mission mode without an injected reader", async () => {
	const h = autoHarness({ fresh: true });
	await h.start();
	await h.run("on");
	await h.run("mission mission-abc.1");
	assert.match(h.notifications.at(-1) ?? "", /requires a mission integration/);
	assert.equal(h.checkpoints.length, 0);
});

// This fixture verifies work proposals, not successful host admission of a kickoff.
test("mission work requires opt-in, dispatches one approved step, and stops without progress", async (t) => {
	const previous = [process.env.DEVRIG_RIG_SEAT, process.env.OPENRIG_SESSION_NAME];
	const keys = ["DEVRIG_RIG_SEAT", "OPENRIG_SESSION_NAME"];
	keys.forEach((key, index) => {
		process.env[key] = "dev-lead@devrig";
		t.after(() => { if (previous[index] === undefined) delete process.env[key]; else process.env[key] = previous[index]; });
	});
	const mission = "mission-abc", ticket = mission + ".1";
	const calls: unknown[] = [];
	const h = autoHarness({ fresh: true, reader: async (id, selected) => {
		calls.push([id, [...selected]]);
		return { kind: "work", ticket, fingerprint: "v1" };
	} });
	h.entries.push({ type: "custom", customType: "land-focus", data: { id: mission } });
	await h.start();
	await h.run("mission " + ticket);
	assert.match(h.notifications.at(-1) ?? "", /auto on/i);
	assert.deepEqual(calls, []);
	await h.run("on");
	await h.run("mission " + ticket);
	assert.deepEqual(calls, [[mission, [ticket]]]);
	assert.equal(h.checkpoints.length, 1);
	assert.match(h.checkpoints[0].message.content, /mission-abc\.1\b/);
	const event = { entries: [], outcome: "completed", continue: false, context: { pendingMessages: [], contextMessages: [{ role: "custom", ...h.checkpoints[0].message }] } };
	assert.deepEqual((await h.fire("agent_before_settle", event)).filter(Boolean), []);
	h.completion.resolve();
	await new Promise(resolve => setImmediate(resolve));
	assert.match(h.notifications.at(-1) ?? "", /progress/i);
	await h.fire("agent_before_settle", event);
	assert.equal(calls.length, 2, "stopped controller must not query or dispatch again");
	assert.equal(h.checkpoints.length, 1);
});

for (const owner of ["manual", "threshold"]) {
	test(`mission work yields to ${owner} handoff while plan read is pending`, async (t) => {
		for (const key of ["DEVRIG_RIG_SEAT", "OPENRIG_SESSION_NAME"]) {
			const old = process.env[key];
			process.env[key] = "dev-lead@devrig";
			t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
		}
		const read = Promise.withResolvers<void>();
		let reads = 0;
		const h = autoHarness({ fresh: true, reader: async () => {
			reads++;
			await read.promise;
			return { kind: "work", ticket: "mission-abc.1", fingerprint: "v1" };
		} });
		h.entries.push({ type: "custom", customType: "land-focus", data: { id: "mission-abc" } });
		await h.start();
		await h.run("on");
		const arming = h.run("mission mission-abc.1");
		assert.equal(reads, 1, "read started under source authority");
		if (owner === "threshold") {
			h.setTokens(150_000);
			assert.equal((await h.turn())?.entries[0].customType, "auto-handover-checkpoint");
		} else {
			h.emit({ kind: "lifecycle", active: true, phase: "accepted", owner: "manual", requestId: "manual-1", sourceSessionId: "source-session" });
		}
		read.resolve();
		await arming;
		assert.equal(h.checkpoints.length, 0);
		assert.deepEqual(h.sent, []);
	});
}

test("threshold crossing checkpoints once, then dispatches the existing continue command", async () => {
	const h = autoHarness();
	await h.start();
	const turn = await h.turn();
	assert.equal(h.sent.length, 0, "the threshold turn must not dispatch a skill or command");
	assert.equal(turn?.continue, true);
	assert.equal(turn?.entries.length, 1);
	assert.equal(turn?.entries[0].customType, "auto-handover-checkpoint");
	assert.equal(turn?.entries[0].display, true, "the finish-current-step checkpoint must be visible");
	await h.settle();
	assert.equal(h.sent.length, 1);
	assert.match(h.sent[0].text, /^\/continue --auto /);
	assert.deepEqual(h.sent[0].options, { expandPromptTemplates: true });
});

test("absolute threshold uses current tokens and persists only for its seat", async () => {
	const h = autoHarness({ fresh: true });
	await h.start();
	h.setTokens(200_000);
	assert.equal(await h.turn(), undefined, "default remains off over 150k");
	h.setTokens(null);
	await h.run("1.5");
	await h.run("9007199254741");
	assert.deepEqual(readPreference(h.preference), DEFAULT_STATE, "invalid absolute values must not enable auto");
	await h.run("150");
	assert.deepEqual(readPreference(h.preference), { enabled: true, thresholdTokens: 150_000 });
	assert.equal(h.checkpoints.length, 0, "unknown token usage must not use percent as a fallback");
	h.setTokens(149_999);
	assert.equal(await h.turn(), undefined);
	await h.run("status");
	assert.match(h.notifications.at(-1) ?? "", /context 149999 tokens; threshold 150k tokens/);
	h.setTokens(150_000);
	assert.equal((await h.turn())?.entries[0]?.display, true);
	const replacement = autoHarness({ fresh: true, preference: h.preference });
	const otherSeat = autoHarness({ fresh: true });
	await replacement.start();
	await otherSeat.start();
	replacement.setTokens(150_000);
	otherSeat.setTokens(150_000);
	assert.equal((await replacement.turn())?.continue, true);
	assert.equal(await otherSeat.turn(), undefined);
});

test("enabling above threshold waits for the visible checkpoint before filtering and continuing", async () => {
	const h = autoHarness({ fresh: true });
	await h.start();
	h.setTokens(170_000);
	h.setIdle(false);
	await h.run("150");
	await h.run("on");
	assert.equal(h.checkpoints.length, 1);
	const [{ message, options }] = h.checkpoints;
	assert.equal(message.display, true);
	assert.deepEqual(options, { triggerTurn: true, deliverAs: "steer" });
	const response = { role: "assistant", content: [{ type: "toolCall", id: "in-flight", name: "bash", arguments: {} }] };
	assert.equal(await h.finalizeMessage(response), response, "do not filter the current response");
	h.setIdle(true);
	await h.settle();
	assert.equal(h.sent.length, 0, "unrelated settlement cannot dispatch");
	await h.fire("message_start", { message: { ...message, details: "unrelated", role: "custom" } });
	assert.equal(await h.finalizeMessage(response), response, "unrelated custom messages cannot activate the checkpoint");
	await h.fire("message_start", { message: { ...message, role: "custom" } });
	assert.deepEqual(await h.finalizeMessage(response), { ...response, content: [] });
	await h.settle();
	await h.settle();
	assert.equal(h.sent.length, 1);
	assert.match(h.sent[0].text, /^\/continue --auto /);
});

test("one automatic attempt never repeats its checkpoint", async () => {
	const h = autoHarness();
	await h.start();
	const first = await h.turn();
	const second = await h.turn();
	assert.equal(first?.entries.filter((entry: any) => entry.customType === "auto-handover-checkpoint").length, 1);
	assert.equal(second, undefined);
	await h.settle();
	assert.equal(h.sent.length, 1);
});

test("the checkpoint response removes every tool call before agent-loop extraction", async () => {
	const h = autoHarness();
	await h.start();
	const thinking = { type: "thinking", thinking: "finish the current step" };
	const text = { type: "text", text: "Current step finished." };
	const response = {
		role: "assistant",
		content: [
			thinking,
			{ type: "toolCall", id: "valid", name: "bash", arguments: { command: "echo valid" } },
			{ type: "toolCall", id: "invalid", name: "bash", arguments: {}, argumentsError: "not an object" },
			text,
			{ type: "toolCall", id: "unknown", name: "missing_tool", arguments: { value: true } },
			{ type: "toolCall", id: "truncated", name: "edit", arguments: {}, argumentsError: "truncated JSON" },
		],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "test-model",
		responseId: "response-id",
		usage: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, totalTokens: 10, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason: "length",
		rawStopReason: "max_tokens",
		timestamp: 123,
		durationMs: 7,
	};

	const beforeThreshold = await h.finalizeMessage(response);
	assert.equal(beforeThreshold, response, "the already-running response must remain unchanged");
	const checkpoint = await h.turn();
	assert.equal(checkpoint?.continue, true);
	const userMessage = { role: "user", content: "keep me", timestamp: 122 };
	assert.equal(await h.finalizeMessage(userMessage), userMessage, "checkpoint filtering is assistant-only");

	const finalized = await h.finalizeMessage(response);
	assert.deepEqual(finalized, { ...response, content: [thinking, text], stopReason: "stop" });
	const extractedCalls = finalized.content.filter((block: any) => block.type === "toolCall");
	assert.deepEqual(extractedCalls, [], "agent-loop extraction must see no checkpoint tool calls");
	assert.equal(finalized.rawStopReason, "max_tokens", "provider truncation metadata remains available");

	for (const stopReason of ["error", "aborted"] as const) {
		const failed = {
			...response,
			content: [{ type: "toolCall", id: stopReason, name: "bash", arguments: {} }],
			stopReason,
			rawStopReason: `raw-${stopReason}`,
			errorMessage: `${stopReason} detail`,
		};
		assert.deepEqual(await h.finalizeMessage(failed), { ...failed, content: [] });
	}
	assert.equal(h.sent.length, 0, "the shared command still waits for the safe settled boundary");

	await h.settle();
	await h.settle();
	assert.equal(h.sent.length, 1, "settlement dispatches the shared command exactly once");
	assert.match(h.sent[0].text, /^\/continue --auto /);
});

test("length normalization is limited to checkpoint messages that contained tool calls", () => {
	assert.equal(checkpointMessagePatch([{ type: "text" }], "length"), undefined);
	assert.deepEqual(checkpointMessagePatch([{ type: "toolCall" }], "toolUse"), {
		content: [],
	});
});

test("explicit auto now remains immediate and does not filter assistant tool calls", async () => {
	const h = autoHarness();
	await h.start();
	await h.run("now");
	assert.equal(h.sent.length, 1);
	assert.match(h.sent[0].text, /^\/continue --auto /);

	const response = {
		role: "assistant",
		content: [{ type: "toolCall", id: "explicit", name: "bash", arguments: { command: "echo explicit" } }],
	};
	assert.equal(await h.finalizeMessage(response), response);
});

test("temporary safety gates wait for lifecycle events and dispatch when safe", async () => {
	const pending = autoHarness();
	await pending.start();
	await pending.turn();
	pending.setPending(true);
	await pending.settle();
	assert.equal(pending.sent.length, 0);
	pending.setPending(false);
	await pending.settle();
	assert.equal(pending.sent.length, 1);

	const prompt = autoHarness();
	await prompt.start();
	await prompt.turn();
	await prompt.fire("ui_prompt_start", { kind: "input" });
	await prompt.settle();
	assert.equal(prompt.sent.length, 0);
	await prompt.fire("ui_prompt_end", { kind: "input" });
	assert.equal(prompt.sent.length, 1);

	const question = autoHarness();
	await question.start();
	await question.turn();
	await question.fire("tool_execution_start", { toolName: "ask_user_question" });
	await question.settle();
	assert.equal(question.sent.length, 0);
	await question.fire("tool_execution_end", { toolName: "ask_user_question" });
	assert.equal(question.sent.length, 1);

	const draft = autoHarness();
	await draft.start();
	await draft.turn();
	draft.setEditor("unsent draft");
	await draft.settle();
	assert.equal(draft.sent.length, 0);
	draft.setEditor("");
	await draft.settle();
	assert.equal(draft.sent.length, 1);
});

test("unknown safety state, abort, source drift and shutdown fail closed", async () => {
	const unknown = autoHarness();
	await unknown.start();
	await unknown.turn();
	unknown.setUnknownSafety(true);
	await unknown.settle();
	assert.equal(unknown.sent.length, 0);
	assert.match(unknown.notifications.join("\n"), /required automatic-continuation safety state/i);

	const aborted = autoHarness();
	await aborted.start();
	await aborted.turn();
	const abortedResponse = {
		role: "assistant",
		content: [{ type: "toolCall", id: "aborted", name: "bash", arguments: { command: "echo aborted" } }],
	};
	assert.deepEqual(await aborted.finalizeMessage(abortedResponse), { ...abortedResponse, content: [] });
	await aborted.settle(true);
	assert.equal(aborted.sent.length, 0);
	assert.match(aborted.notifications.join("\n"), /checkpoint turn was aborted/i);

	const drifted = autoHarness();
	await drifted.start();
	await drifted.turn();
	drifted.setSessionId("other-session");
	await drifted.settle();
	assert.equal(drifted.sent.length, 0);
	assert.ok(drifted.busEvents.some((event) => event.kind === "cancel" && event.reason === "source-drift"));

	const shutdown = autoHarness();
	await shutdown.start();
	await shutdown.turn();
	await shutdown.fire("session_shutdown", { reason: "quit" });
	await shutdown.settle();
	assert.equal(shutdown.sent.length, 0);
	assert.ok(shutdown.busEvents.some((event) => event.kind === "cancel" && event.reason === "shutdown"));
});

test("shutdown only skips cancellation for the active controller's native replacement", async () => {
	const targetSessionFile = "/sessions/child.jsonl";
	for (const options of [
		{ label: "exact replacement", phase: "replacing", reason: "new", targetSessionFile, cancels: false },
		{ label: "already cancelled", phase: "replacing", reason: "new", targetSessionFile, off: true, cancels: false },
		{ label: "unrelated request", phase: "replacing", reason: "new", targetSessionFile, wrongRequest: true, cancels: true },
		{ label: "source drift", phase: "replacing", reason: "new", targetSessionFile, sourceDrift: true, cancels: true },
		{ label: "before replacement", phase: "composing", reason: "new", targetSessionFile, cancels: true },
		{ label: "reload", phase: "replacing", reason: "reload", targetSessionFile, cancels: true },
		{ label: "unknown target", phase: "replacing", reason: "new", cancels: true },
		{ label: "same file", phase: "replacing", reason: "new", targetSessionFile: "/sessions/source.jsonl", cancels: true },
	]) {
		const h = autoHarness();
		await h.start();
		await h.turn();
		await h.settle();
		const [requestId, sourceSessionId] = h.sent[0].text.split(" ").slice(2);
		h.emit({ kind: "lifecycle", owner: "automatic", active: true, phase: "accepted", requestId, sourceSessionId });
		h.emit({ kind: "lifecycle", owner: "automatic", active: true, phase: options.phase,
			requestId: options.wrongRequest ? "wrong-request" : requestId, sourceSessionId });
		if (options.sourceDrift) h.setSessionId("different-source");
		if (options.off) await h.run("off");
		await h.fire("session_shutdown", { reason: options.reason, targetSessionFile: options.targetSessionFile });
		const cancellations = h.busEvents.filter(e => e.kind === "cancel");
		const expected = options.off ? ["disabled"] : options.cancels ? ["shutdown"] : [];
		assert.deepEqual(cancellations.map(e => e.reason), expected, options.label);
		assert.ok(cancellations.every(e => e.requestId === requestId && e.sourceSessionId === sourceSessionId));
		assert.equal(h.statuses.at(-1), undefined);
	}
});

test("missing or ambiguous continue registration pauses instead of sending model input", async () => {
	for (const commands of [
		[],
		[{ name: "continue", source: "extension" }, { name: "continue:2", source: "extension" }],
	]) {
		const h = autoHarness({ commands });
		await h.start();
		await h.run("now");
		assert.equal(h.sent.length, 0);
		assert.match(h.notifications.join("\n"), /could not find|more than one/i);
		assert.equal(h.statuses.at(-1), "AUTO paused");
	}
});

test("off, threshold reset and manual ownership invalidate the current attempt", async () => {
	const toggled = autoHarness();
	await toggled.start();
	await toggled.turn();
	await toggled.run("off");
	const oldCancel = toggled.busEvents.find((event) => event.kind === "cancel" && event.reason === "disabled");
	assert.ok(oldCancel);
	await toggled.run("on");
	assert.equal(toggled.sent.length, 0, "turning on above threshold queues a checkpoint before dispatch");
	assert.equal(toggled.checkpoints.length, 1);
	const { message } = toggled.checkpoints[0];
	assert.notEqual(message.details, oldCancel.requestId, "off then on does not revive the cancelled id");
	await toggled.fire("message_start", { message: { ...message, role: "custom" } });
	await toggled.settle();
	assert.equal(toggled.sent.length, 1);

	const reset = autoHarness();
	await reset.start();
	await reset.turn();
	await reset.run("threshold 80");
	await reset.settle();
	assert.equal(reset.sent.length, 0);
	assert.ok(reset.busEvents.some((event) => event.kind === "cancel" && event.reason === "threshold-reset"));

	const superseded = autoHarness();
	await superseded.start();
	await superseded.turn();
	superseded.setPending(true);
	await superseded.settle();
	const manual = {
		kind: "lifecycle", active: true, owner: "manual", requestId: "manual-id", sourceSessionId: "source-session",
	};
	for (const phase of ["accepted", "waiting", "handover", "composing", "replacing"]) {
		superseded.emit({ ...manual, phase });
	}
	superseded.setPending(false);
	await superseded.settle();
	assert.equal(superseded.sent.length, 0);
	assert.equal(superseded.statuses.at(-1), "AUTO paused");
	assert.equal(superseded.notifications.filter((text) => text.includes("Manual /continue superseded")).length, 1);
	const cancellations = superseded.busEvents.filter((event) => event.kind === "cancel" && event.reason === "superseded");
	assert.equal(cancellations.length, 1);
	assert.equal(cancellations[0].active, true);
});

for (const owner of ["manual", "rig"] as const) {
	test(`${owner} continuation owns the handover turn until its correlated exit`, async () => {
		const h = autoHarness();
		await h.start();
		const lifecycle = { kind: "lifecycle", owner, requestId: "owner", sourceSessionId: "source-session" };
		h.emit({ ...lifecycle, active: true, phase: "accepted" });
		h.emit({ ...lifecycle, active: true, phase: "handover" });
		h.emit({ ...lifecycle, active: false, phase: "completed", requestId: "stale-request" });
		h.emit({ ...lifecycle, active: false, phase: "completed", sourceSessionId: "previous-session" });
		assert.equal(await h.turn(), undefined, "do not append a threshold checkpoint during handover");
		await h.settle();
		assert.equal(h.sent.length, 0);
		h.emit({ ...lifecycle, active: false, phase: "completed" });
		assert.equal((await h.turn())?.continue, true, "an ordinary turn can cross the threshold after handover ends");
		await h.settle();
		assert.equal(h.sent.length, 1);
	});
}

test("unknown or missing active owners cannot suppress a threshold checkpoint", async () => {
	for (const owner of ["other", undefined]) {
		const h = autoHarness();
		await h.start();
		h.emit({
			kind: "lifecycle", owner, active: true, phase: "accepted", requestId: "unknown-owner",
			sourceSessionId: "source-session",
		});
		assert.equal((await h.turn())?.continue, true, `owner ${owner} cannot claim ownership`);
	}
});

test("active events without a valid active phase cannot claim ownership", async () => {
	for (const phase of [undefined, "unknown", "paused", "completed"]) {
		const h = autoHarness();
		await h.start();
		h.emit({
			kind: "lifecycle", owner: "rig", active: true, phase, requestId: "invalid-phase",
			sourceSessionId: "source-session",
		});
		assert.equal((await h.turn())?.continue, true, `active phase ${phase} cannot claim ownership`);
	}
});

test("only a correlated terminal event releases its external owner", async () => {
	const h = autoHarness();
	await h.start();
	const source = { kind: "lifecycle", sourceSessionId: "source-session" };
	const manual = { ...source, requestId: "manual-id", owner: "manual" };
	const rig = { ...source, requestId: "rig-id", owner: "rig" };
	h.emit({ ...manual, active: true, phase: "accepted" });
	h.emit({ ...rig, active: true, phase: "handover" });
	h.emit({ ...manual, active: false, phase: "completed" });
	assert.equal(await h.turn(), undefined, "rig still owns its distinct request");
	h.emit({ ...rig, owner: "manual", active: false, phase: "paused" });
	assert.equal(await h.turn(), undefined, "wrong owner cannot release rig ownership");
	h.emit({ ...rig, active: false, phase: "handover" });
	assert.equal(await h.turn(), undefined, "inactive handover is not a terminal event");
	h.emit({ ...rig, active: false, phase: "paused" });
	assert.equal((await h.turn())?.continue, true, "matching paused releases the remaining owner");
});

test("session start clears external ownership and ignores late old-session events", async () => {
	const h = autoHarness();
	await h.start();
	const rig = { kind: "lifecycle", requestId: "rig-id", owner: "rig", sourceSessionId: "source-session" };
	h.emit({ ...rig, active: true, phase: "accepted" });
	assert.equal(await h.turn(), undefined);
	h.setSessionId("replacement-session");
	await h.start();
	h.emit({ ...rig, active: true, phase: "handover" });
	assert.equal((await h.turn())?.continue, true);
});

test("one automatic busy refusal pauses auto and renders one warning", async () => {
	const h = autoHarness({ withContinuation: true });
	await h.start();
	await h.run("now");
	const sent = h.sent[0]?.text;
	assert.ok(sent);
	assert.match(sent, /^\/continue --auto /);
	h.setIdle(false);
	const manual = h.continue("");
	await h.continue(sent.slice("/continue ".length));
	await manual;
	assert.equal(h.statuses.at(-1), "AUTO paused");
	assert.equal(h.notifications.filter(text => text.includes("Automatic continuation was not queued.")).length, 1);
});

test("a correlated inactive controller exit pauses and permits an explicit retry", async () => {
	const h = autoHarness();
	await h.start();
	await h.run("now");
	const match = h.sent[0].text.match(/^\/continue --auto (\S+) (\S+)$/);
	assert.ok(match);
	h.emit({
		kind: "lifecycle", active: true, owner: "automatic", requestId: match[1],
		sourceSessionId: match[2], phase: "accepted",
	});
	h.emit({
		kind: "lifecycle", active: false, owner: "automatic", requestId: match[1],
		sourceSessionId: match[2], phase: "completed",
	});
	assert.equal(h.statuses.at(-1), "AUTO paused");
	await h.run("now");
	assert.equal(h.sent.length, 2, "the inactive controller must release automatic ownership");
	assert.notEqual(h.sent[1].text.split(" ")[2], match[1]);
});

test("paused outcomes survive trailing completion and stale lifecycle events", async () => {
	const h = autoHarness();
	await h.start();
	await h.run("now");
	const match = h.sent[0].text.match(/^\/continue --auto (\S+) (\S+)$/);
	assert.ok(match);
	h.emit({
		kind: "lifecycle", active: false, owner: "automatic", requestId: match[1],
		sourceSessionId: match[2], phase: "paused", outcome: "replacement-failed", detail: "replacement exploded",
	});
	const notificationCount = h.notifications.length;
	h.emit({
		kind: "lifecycle", active: false, owner: "automatic", requestId: match[1],
		sourceSessionId: match[2], phase: "completed",
	});
	h.emit({
		kind: "lifecycle", active: false, owner: "automatic", requestId: "stale-request",
		sourceSessionId: match[2], phase: "completed",
	});
	assert.equal(h.notifications.length, notificationCount);
	assert.equal(h.notifications.at(-1), "replacement exploded");
	assert.equal(h.statuses.at(-1), "AUTO paused");
});

test("only the current dispatched attempt answers controller validation", async () => {
	const h = autoHarness();
	await h.start();
	await h.run("now");
	const match = h.sent[0].text.match(/^\/continue --auto (\S+) (\S+)$/);
	assert.ok(match);
	const validation = {
		kind: "validation", active: true, owner: "automatic", requestId: match[1],
		sourceSessionId: match[2], responses: [] as any[],
	};
	h.emit(validation);
	assert.deepEqual(validation.responses, [{ kind: "valid" }]);
	await h.run("off");
	const stale = { ...validation, responses: [] as any[] };
	h.emit(stale);
	assert.deepEqual(stale.responses, []);
});
