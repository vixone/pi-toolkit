import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import type {
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";

import {
	CONTINUE_EVENT,
	isContinueControllerEvent,
	type ContinueCancelReason,
	type ContinueControllerEvent,
	type ContinueLifecycleEvent,
} from "../../contracts/continue-controller.ts";

import { registerWorkflow, workflowBusy } from "../../contracts/workflow.ts";
import { registerMissionLoop, type MissionDispatch, type PlanReader } from "./mission-loop.ts";

const STATUS_KEY = "auto-handover";
const STATE_ENTRY = "auto-handover-state";
const CHECKPOINT_MESSAGE_TYPE = "auto-handover-checkpoint";
const DEFAULT_THRESHOLD_PERCENT = 70;
const MIN_THRESHOLD_PERCENT = 50;
const MAX_THRESHOLD_PERCENT = 90;
const PREFERENCE_FILE = "auto-handover.json";

type Threshold = { thresholdTokens: number } | { thresholdPercent: number };
export type PersistedState = { enabled: boolean } & Threshold;
const checkpoint = { customType: CHECKPOINT_MESSAGE_TYPE, content: "Finish the current step and briefly note what remains. Start no new work. End this turn so /continue can run.", display: true };

export const DEFAULT_STATE: PersistedState = {
	enabled: false,
	thresholdTokens: 150_000,
};

type AttemptBase = {
	id: string;
	sourceSessionId: string;
	trigger: "threshold" | "explicit";
};

type Attempt =
	| AttemptBase & { phase: "checkpoint-queued" | "checkpoint" }
	| AttemptBase & { phase: "ready" }
	| AttemptBase & { phase: "blocked"; reason: string }
	| AttemptBase & { phase: "continuing"; controllerPhase?: ContinueLifecycleEvent["phase"] }
	| AttemptBase & { phase: "paused"; reason: string };

type GateResult =
	| { kind: "safe" }
	| { kind: "blocked"; reason: string }
	| { kind: "failed"; reason: string; cancelReason?: ContinueCancelReason };

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function normalizeThreshold(value: unknown): number {
	if (typeof value !== "number" || !Number.isFinite(value)) {
		return DEFAULT_THRESHOLD_PERCENT;
	}
	return Math.min(MAX_THRESHOLD_PERCENT, Math.max(MIN_THRESHOLD_PERCENT, Math.round(value)));
}

export function checkpointMessagePatch<T extends { type: string }>(
	content: readonly T[],
	stopReason: string,
): { content: T[]; stopReason?: "stop" } | undefined {
	const filtered = content.filter((block) => block.type !== "toolCall");
	if (filtered.length === content.length) return;
	return stopReason === "length"
		? { content: filtered, stopReason: "stop" }
		: { content: filtered };
}

function processAutoHandoverEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const configured = env.PI_AUTO_HANDOVER_ENABLED?.trim();
	if (!configured || configured === "1") return true;
	if (configured === "0") return false;
	throw new Error('PI_AUTO_HANDOVER_ENABLED must be "0", "1", or empty.');
}

export function preferencePath(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string {
	const override = env.PI_AUTO_HANDOVER_PREFERENCE_FILE?.trim();
	if (override) {
		if (!isAbsolute(override)) {
			throw new Error("PI_AUTO_HANDOVER_PREFERENCE_FILE must be an absolute path.");
		}
		return override;
	}
	const configured = env.PI_CODING_AGENT_DIR?.trim();
	return join(configured || join(home, ".pi", "agent"), PREFERENCE_FILE);
}

export function parsePersistedState(value: unknown, fallback: PersistedState = DEFAULT_STATE): PersistedState {
	if (!isRecord(value) || typeof value.enabled !== "boolean") return fallback;
	if ("thresholdTokens" in value) {
		const tokens = value.thresholdTokens;
		return !("thresholdPercent" in value) && typeof tokens === "number" && Number.isSafeInteger(tokens) && tokens > 0
			? { enabled: value.enabled, thresholdTokens: tokens } : fallback;
	}
	return typeof value.thresholdPercent === "number" && Number.isFinite(value.thresholdPercent)
		? { enabled: value.enabled, thresholdPercent: normalizeThreshold(value.thresholdPercent) } : fallback;
}

export function readPreference(path: string): PersistedState {
	try {
		return parsePersistedState(JSON.parse(readFileSync(path, "utf8")));
	} catch {
		return DEFAULT_STATE;
	}
}

export function writePreference(path: string, state: PersistedState): void {
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	const temporary = `${path}.tmp`;
	writeFileSync(temporary, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
	renameSync(temporary, path);
}

export function restoreState(entries: readonly unknown[], preferred: PersistedState): PersistedState {
	let restored = preferred;

	for (const entry of entries) {
		if (!isRecord(entry)) continue;
		if (entry.type !== "custom" || entry.customType !== STATE_ENTRY || !isRecord(entry.data)) {
			continue;
		}
		if (typeof entry.data.enabled !== "boolean") continue;
		restored = parsePersistedState(entry.data, restored);
	}

	return restored;
}

function sessionId(ctx: ExtensionContext): string | undefined {
	try {
		const value = ctx.sessionManager.getSessionId();
		return typeof value === "string" && value.length > 0 ? value : undefined;
	} catch {
		return undefined;
	}
}

export default function autoHandover(pi: ExtensionAPI, reader?: PlanReader, dispatchMission?: MissionDispatch) {
	if (!processAutoHandoverEnabled()) return;
	const preference = preferencePath();
	let enabled = DEFAULT_STATE.enabled;
	let threshold: Threshold = DEFAULT_STATE;
	const label = () => "thresholdTokens" in threshold ? `${threshold.thresholdTokens / 1000}k tokens` : `${threshold.thresholdPercent}%`;
	const reached = (ctx: ExtensionContext) => {
		const usage = ctx.getContextUsage();
		return "thresholdTokens" in threshold ? (usage?.tokens ?? -1) >= threshold.thresholdTokens
			: (usage?.percent ?? -1) >= threshold.thresholdPercent;
	};
	let attempt: Attempt | null = null;
	// Settlement must reach agent_settled before we can dispatch /continue.
	pi.events.on("mission-stack:handover-pending", reply => {
		if (attempt && typeof reply === "function") reply(attempt.phase);
	});
	const externalOwners = new Map<string, "manual" | "rig">();
	let promptDepth = 0;
	let questionDepth = 0;
	let lastContext: ExtensionContext | undefined;

	const mission = reader ? registerMissionLoop(pi, reader, ctx => !enabled ? "Use /auto on first." :
		attempt || externalOwners.size || reached(ctx) ? "Continuation owns the source." :
		promptDepth || questionDepth ? "An operator prompt is open." : undefined, dispatchMission) : undefined;

	if (mission) registerWorkflow(pi, () => mission.busy() ? lastContext : undefined);

	const persistedState = (): PersistedState => ({ ...threshold, enabled });

	const persistState = () => {
		const state = persistedState();
		pi.appendEntry(STATE_ENTRY, state);
		writePreference(preference, state);
	};

	const renderStatus = (ctx: ExtensionContext) => {
		lastContext = ctx;
		if (!enabled) {
			ctx.ui.setStatus(STATUS_KEY, undefined);
			return;
		}
		const theme = ctx.ui.theme;
		let text: string;
		switch (attempt?.phase) {
			case "checkpoint-queued":
			case "checkpoint":
				text = theme.fg("warning", "AUTO checkpoint");
				break;
			case "ready":
			case "blocked":
				text = theme.fg("warning", "AUTO blocked");
				break;
			case "continuing":
				text = theme.fg("warning", "AUTO continuing");
				break;
			case "paused":
				text = theme.fg("error", "AUTO paused");
				break;
			default:
				text = theme.fg("accent", `AUTO→${label()}`);
		}
		ctx.ui.setStatus(STATUS_KEY, text);
	};

	const notify = (ctx: ExtensionContext, message: string, level: "info" | "warning" | "error") => {
		if (ctx.hasUI) ctx.ui.notify(message, level);
	};

	const emitCancellation = (current: Attempt, reason: ContinueCancelReason, activeOverride?: boolean) => {
		const event: ContinueControllerEvent = {
			kind: "cancel",
			active: activeOverride ?? (current.phase === "continuing" && current.controllerPhase !== undefined),
			owner: "automatic",
			requestId: current.id,
			sourceSessionId: current.sourceSessionId,
			reason,
		};
		if (reason !== "shutdown") mission?.release(current.id);
		pi.events.emit(CONTINUE_EVENT, event);
	};

	const pause = (ctx: ExtensionContext, reason: string, level: "warning" | "error" | null = "warning") => {
		if (!attempt) return;
		attempt = { ...attempt, phase: "paused", reason };
		pi.events.emit("mission-stack:handover-paused", attempt.sourceSessionId);
		renderStatus(ctx);
		if (level !== null) notify(ctx, reason, level);
	};

	const cancelAttempt = (ctx: ExtensionContext, reason: ContinueCancelReason, message?: string, activeOverride?: boolean) => {
		if (!attempt) return;
		const current = attempt;
		emitCancellation(current, reason, activeOverride);
		attempt = { ...current, phase: "paused", reason: message ?? reason };
		if (reason === "source-drift") pi.events.emit("mission-stack:handover-paused", current.sourceSessionId);
		renderStatus(ctx);
		if (message) notify(ctx, message, "warning");
	};

	const gate = (ctx: ExtensionContext, current: Attempt): GateResult => {
		lastContext = ctx;
		if (!enabled) return { kind: "failed", reason: "Auto continuation is disabled.", cancelReason: "disabled" };
		if (!attempt || attempt.id !== current.id || attempt.phase === "paused") {
			return { kind: "failed", reason: "The automatic continuation attempt is no longer current." };
		}
		const currentSessionId = sessionId(ctx);
		if (!currentSessionId) return { kind: "failed", reason: "Pi did not expose the current session id." };
		if (currentSessionId !== current.sourceSessionId) {
			return { kind: "failed", reason: "The source session changed before automatic continuation.", cancelReason: "source-drift" };
		}
		let idle: boolean;
		let pending: boolean;
		let editor: string;
		try {
			idle = ctx.isIdle();
			pending = ctx.hasPendingMessages();
			editor = ctx.ui.getEditorText();
		} catch {
			return { kind: "failed", reason: "Pi did not expose all required automatic-continuation safety state." };
		}
		if (typeof idle !== "boolean" || typeof pending !== "boolean" || typeof editor !== "string") {
			return { kind: "failed", reason: "Pi returned unknown automatic-continuation safety state." };
		}
		if (!idle) return { kind: "blocked", reason: "Pi is still running." };
		if (pending) return { kind: "blocked", reason: "Pending messages must finish first." };
		if (promptDepth > 0 || questionDepth > 0) return { kind: "blocked", reason: "A user question or prompt is open." };
		if (editor.length > 0) return { kind: "blocked", reason: "The editor contains an unsent draft." };
		return { kind: "safe" };
	};

	const resolveContinueCommand = (): { kind: "ok"; name: string } | { kind: "error"; message: string } => {
		const matches = pi.getCommands().filter((candidate) =>
			candidate.source === "extension" && /^continue(?::\d+)?$/.test(candidate.name));
		if (matches.length === 0) {
			return { kind: "error", message: "Auto continuation could not find the /continue extension command. Run /reload and try /auto now." };
		}
		if (matches.length > 1) {
			return { kind: "error", message: "Auto continuation found more than one /continue command. Remove the duplicate and try /auto now." };
		}
		return { kind: "ok", name: matches[0].name };
	};

	const dispatch = (ctx: ExtensionContext) => {
		if (!attempt || (attempt.phase !== "ready" && attempt.phase !== "blocked")) return;
		const current = attempt;
		const result = gate(ctx, current);
		if (result.kind === "blocked") {
			attempt = { ...current, phase: "blocked", reason: result.reason };
			renderStatus(ctx);
			return;
		}
		if (result.kind === "failed") {
			if (result.cancelReason) cancelAttempt(ctx, result.cancelReason, result.reason);
			else pause(ctx, result.reason, "error");
			return;
		}
		const command = resolveContinueCommand();
		if (command.kind === "error") {
			pause(ctx, command.message, "error");
			return;
		}
		attempt = { ...current, phase: "continuing" };
		renderStatus(ctx);
		try {
			pi.sendUserMessage(`/${command.name} --auto ${current.id} ${current.sourceSessionId}`, {
				expandPromptTemplates: true,
			});
		} catch (error) {
			pause(ctx, `Could not dispatch automatic continuation: ${error instanceof Error ? error.message : String(error)}`, "error");
		}
	};

	const startAttempt = (ctx: ExtensionContext, trigger: AttemptBase["trigger"]): Attempt | null => {
		const sourceSessionId = sessionId(ctx);
		if (!sourceSessionId) {
			notify(ctx, "Auto continuation paused because Pi did not expose the current session id.", "error");
			return null;
		}
		const id = randomUUID();
		mission?.reserve(ctx, id);
		return { id, sourceSessionId, trigger, phase: trigger === "threshold" ? "checkpoint" : "ready" };
	};

	const startExplicitAttempt = (ctx: ExtensionContext) => {
		if (attempt && attempt.phase === "continuing" && attempt.controllerPhase !== undefined) {
			notify(ctx, "Automatic continuation is already running.", "warning");
			return;
		}
		if (attempt) emitCancellation(attempt, "superseded");
		attempt = startAttempt(ctx, "explicit");
		renderStatus(ctx);
		dispatch(ctx);
	};

	pi.events.on(CONTINUE_EVENT, (value) => {
		if (!isContinueControllerEvent(value)) return;
		if (value.kind === "validation") {
			if (!attempt || attempt.phase !== "continuing") return;
			if (attempt.id !== value.requestId || attempt.sourceSessionId !== value.sourceSessionId) return;
			if (!lastContext) {
				value.responses.push({ kind: "invalid", reason: "The auto controller has no current session context." });
				return;
			}
			const result = gate(lastContext, attempt);
			value.responses.push(result.kind === "safe"
				? { kind: "valid" }
				: { kind: "invalid", reason: result.reason });
			return;
		}
		if (value.kind !== "lifecycle") return;
		if (value.owner !== "automatic") {
			const { owner, active, phase, requestId, sourceSessionId } = value;
			if (owner !== "manual" && owner !== "rig") return;
			const ctx = lastContext;
			if (!ctx || sessionId(ctx) !== sourceSessionId) return;
			if (active) {
				if (phase !== "accepted" && phase !== "waiting" && phase !== "handover"
					&& phase !== "composing" && phase !== "replacing") return;
				if (mission && !externalOwners.has(requestId)) {
					if (owner === "manual" && phase === "accepted") mission.reserve(ctx, requestId);
					else mission.stop();
				}
				externalOwners.set(requestId, owner);
				if (owner === "manual" && attempt && attempt.phase !== "continuing" && attempt.phase !== "paused") {
					cancelAttempt(ctx, "superseded", "Manual /continue superseded the pending automatic attempt.", true);
				}
			} else if ((phase === "paused" || phase === "completed") && externalOwners.get(requestId) === owner) {
				mission?.release(requestId);
				externalOwners.delete(requestId);
			}
			return;
		}
		if (!attempt) return;
		if (attempt.id !== value.requestId || attempt.sourceSessionId !== value.sourceSessionId) return;
		if (value.active) {
			attempt = { ...attempt, phase: "continuing", controllerPhase: value.phase };
			if (lastContext) renderStatus(lastContext);
		}
		const terminalFailure = value.phase === "paused"
			|| (value.outcome !== undefined && value.outcome !== "completed");
		if (terminalFailure) {
			mission?.release(value.requestId);
			const ctx = lastContext;
			if (ctx && attempt.phase !== "paused") {
				// The continuation command reports busy and unsafe refusals itself.
				const reported = value.detail && (value.outcome === "busy" || value.outcome === "unsafe");
				const level = reported ? null : "warning";
				pause(ctx, value.detail ?? `Automatic continuation paused (${value.outcome ?? "controller failure"}).`, level);
			}
			return;
		}
		if (!value.active && value.phase === "completed") {
			const ctx = lastContext;
			if (ctx && attempt.phase !== "paused") {
				pause(ctx, value.detail ?? "Automatic continuation stopped before session replacement. Run /auto now to retry.", "warning");
			}
		}
	});

	pi.on("session_start", (event, ctx) => {
		mission?.startChild(ctx, event.reason, event.previousSessionFile);
		lastContext = ctx;
		const restored = restoreState(ctx.sessionManager.getBranch(), readPreference(preference));
		enabled = restored.enabled;
		threshold = restored;
		attempt = null;
		externalOwners.clear();
		promptDepth = 0;
		questionDepth = 0;
		renderStatus(ctx);
	});

	pi.on("turn_end", (event, ctx) => {
		lastContext = ctx;
		if (event.outcome !== "completed") { mission?.stop(); return; }
		if (!enabled || attempt || externalOwners.size > 0) return;
		if (!reached(ctx)) return;
		attempt = startAttempt(ctx, "threshold");
		if (!attempt) return;
		renderStatus(ctx);
		notify(ctx, `Context reached the ${label()} automatic-continuation threshold.`, "info");
		return {
			entries: [
				...event.entries,
				{
					type: "custom_message" as const,
					...checkpoint,
				},
			],
			continue: true,
		};
	});

	// A command can queue its steer during an active response. Do not filter that
	// response or dispatch on settlement until Pi actually delivers our checkpoint.
	pi.on("message_start", (event, ctx) => {
		if (attempt?.phase !== "checkpoint-queued" || event.message.role !== "custom"
			|| event.message.customType !== CHECKPOINT_MESSAGE_TYPE || event.message.details !== attempt.id
			|| sessionId(ctx) !== attempt.sourceSessionId) return;
		attempt = { ...attempt, phase: "checkpoint" };
	});

	pi.on("message_end", (event) => {
		if (attempt?.phase !== "checkpoint" || event.message.role !== "assistant") return;
		const patch = checkpointMessagePatch(event.message.content, event.message.stopReason);
		if (!patch) return;
		return { message: { ...event.message, ...patch } };
	});

	pi.on("agent_settled", (event, ctx) => {
		lastContext = ctx;
		if (!attempt || attempt.phase === "continuing" || attempt.phase === "paused") return;
		if (event.aborted) {
			if (attempt.phase === "checkpoint" || attempt.phase === "checkpoint-queued") {
				pause(ctx, "The checkpoint turn was aborted. Automatic continuation did not start.", "warning");
			}
			return;
		}
		if (attempt.phase === "checkpoint-queued") return;
		if (attempt.phase === "checkpoint") attempt = { ...attempt, phase: "ready" };
		dispatch(ctx);
	});

	pi.on("ui_prompt_start", (_event, ctx) => {
		lastContext = ctx;
		promptDepth++;
	});
	pi.on("ui_prompt_end", (_event, ctx) => {
		lastContext = ctx;
		promptDepth = Math.max(0, promptDepth - 1);
		dispatch(ctx);
	});
	pi.on("tool_execution_start", (event, ctx) => {
		lastContext = ctx;
		if (event.toolName === "ask_user_question") questionDepth++;
	});
	pi.on("tool_execution_end", (event, ctx) => {
		lastContext = ctx;
		if (event.toolName === "ask_user_question") questionDepth = Math.max(0, questionDepth - 1);
		dispatch(ctx);
	});
	pi.on("model_select", (_event, ctx) => renderStatus(ctx));

	pi.on("session_shutdown", (event, ctx) => {
		lastContext = ctx;
		mission?.stop();
		if (attempt && attempt.phase !== "paused") {
			// Pi runs this after before-switch vetoes and before the child's setup.
			// Cancel other shutdowns, but let exact-target transfer finish here.
			const replacing = attempt.phase === "continuing" && attempt.controllerPhase === "replacing"
				&& event.reason === "new" && sessionId(ctx) === attempt.sourceSessionId;
			const sourceFile = replacing ? ctx.sessionManager.getSessionFile() : undefined;
			if (!sourceFile || !event.targetSessionFile || event.targetSessionFile === sourceFile) {
				emitCancellation(attempt, "shutdown");
			}
		}
		attempt = null;
		ctx.ui.setStatus(STATUS_KEY, undefined);
	});

	const setEnabled = (value: boolean, ctx: ExtensionCommandContext) => {
		if (!value) mission?.stop();
		if (!value && attempt) emitCancellation(attempt, "disabled");
		enabled = value;
		if (!value) attempt = null;
		persistState();
		renderStatus(ctx);
		if (!value) {
			notify(ctx, "Auto continuation disabled", "info");
			return;
		}
		notify(ctx, `Auto continuation enabled at ${label()}`, "info");
		if (!attempt && !externalOwners.size && reached(ctx)) {
			const current = startAttempt(ctx, "threshold");
			if (!current) return;
			attempt = { ...current, phase: "checkpoint-queued" };
			renderStatus(ctx);
			try {
				pi.sendMessage({ ...checkpoint, details: current.id }, { triggerTurn: true, deliverAs: "steer" });
			} catch (error) {
				pause(ctx, `Could not send automatic continuation checkpoint: ${error instanceof Error ? error.message : String(error)}`, "error");
			}
		}
	};

	pi.registerCommand("auto", {
		description: "Configure automatic /continue",
		handler: async (rawArgs, ctx) => {
			lastContext = ctx;
			const args = rawArgs.trim();
			if (!args) {
				setEnabled(!enabled, ctx);
				return;
			}
			if (/^[1-9]\d*$/.test(args) && Number.isSafeInteger(Number(args) * 1000)) {
				if (attempt && attempt.phase !== "paused") {
					notify(ctx, "A continuation is pending. Use /auto off before changing the threshold.", "warning");
					return;
				}
				attempt = null;
				threshold = { thresholdTokens: Number(args) * 1000 };
				setEnabled(true, ctx);
				return;
			}
			const [action, value, ...extra] = args.split(/\s+/);
			switch (action.toLowerCase()) {
				case "mission": {
					if (!mission) return notify(ctx, "Mission mode requires a mission integration.", "warning");
					if (!mission.busy() && workflowBusy(pi, ctx)) return notify(ctx, "Stop the active goal before selecting tickets.", "warning");
					await mission.arm(ctx, value ? [value, ...extra] : []);
					return;
				}
				case "on":
					setEnabled(true, ctx);
					return;
				case "off":
					setEnabled(false, ctx);
					return;
				case "status": {
					const usage = ctx.getContextUsage();
					const current = "thresholdTokens" in threshold
						? usage?.tokens == null ? "unknown" : `${usage.tokens} tokens`
						: usage?.percent == null ? "unknown" : `${usage.percent.toFixed(1)}%`;
					ctx.ui.notify(
						`Auto continuation is ${enabled ? "enabled" : "disabled"}; context ${current}; threshold ${label()}; phase ${attempt?.phase ?? "idle"}`,
						"info",
					);
					return;
				}
				case "now":
					if (!enabled) {
						enabled = true;
						persistState();
					}
					startExplicitAttempt(ctx);
					return;
				case "threshold": {
					if (!value || extra.length > 0) break;
					const parsed = Number(value.replace(/%$/, ""));
					if (!Number.isFinite(parsed) || parsed < MIN_THRESHOLD_PERCENT || parsed > MAX_THRESHOLD_PERCENT) {
						ctx.ui.notify(`Threshold must be between ${MIN_THRESHOLD_PERCENT}% and ${MAX_THRESHOLD_PERCENT}%`, "warning");
						return;
					}
					if (attempt) emitCancellation(attempt, "threshold-reset");
					attempt = null;
					threshold = { thresholdPercent: Math.round(parsed) };
					persistState();
					renderStatus(ctx);
					ctx.ui.notify(`Auto continuation threshold set to ${label()}`, "info");
					return;
				}
			}
			ctx.ui.notify("Usage: /auto [<thousands of tokens>|on|off|status|now|threshold 50-90]", "warning");
		},
	});
}
