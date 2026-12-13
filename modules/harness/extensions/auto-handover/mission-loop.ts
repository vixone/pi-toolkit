import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import { MAX_MISSION_STEPS, MISSION_CARRY, MISSION_KICKOFF, MISSION_TRANSFER, isChildCarry, isKickoffReceipt, isScopeRequest,
	sameBinding, hashNonce, type ChildCarry, type MissionScope } from "./mission-carry.ts";
import { isMissionPlanId, type MissionPlanResult } from "./mission-plan.ts";

const STEP = "auto-mission-step";
export type PlanReader = (id: string, selected: readonly string[]) => Promise<MissionPlanResult>;

function focus(ctx: ExtensionContext) {
	const entry = ctx.sessionManager.getBranch().findLast(e => e.type === "custom" && e.customType === "land-focus");
	const data: unknown = entry?.type === "custom" ? entry.data : null;
	return data && typeof data === "object" && "id" in data && typeof data.id === "string" ? data.id : undefined;
}

function isLead() {
	const seat = process.env.DEVRIG_RIG_SEAT;
	return !!seat && seat === process.env.OPENRIG_SESSION_NAME && /^dev-lead@[a-z0-9][a-z0-9-]*$/.test(seat);
}

// The host must refuse or enter the bound session's idle-to-running transition
// synchronously, without queuing. The promise covers that run through settlement.
export type MissionDispatch = (session: string, message: {
	customType: string; details: string; display: boolean; content: string;
}, authorized: () => boolean) => Promise<void> | undefined;

type Run = {
	remaining: number;
	completedLeaf?: string;
	mission: string;
	selected: readonly string[];
	session: string;
	step?: string;
	lastFingerprint?: string;
};

export function registerMissionLoop(pi: ExtensionAPI, read: PlanReader, gate: (ctx: ExtensionContext) => string | undefined, dispatch?: MissionDispatch) {
	let run: Run | undefined;
	let reading = false;
	let held: { scope: MissionScope; session: string; request: string; offer?: unknown[]; inputs: number } | undefined;
	let child: { marker: ChildCarry; ctx: ExtensionContext; inputs: number } | undefined;
	const stop = () => { run = undefined; held = undefined; child = undefined; };
	function reserve(ctx: ExtensionContext, request: string) {
		const active = run;
		stop();
		if (!active?.step || !active.lastFingerprint || !isLead() || active.session !== ctx.sessionManager.getSessionId() ||
			active.mission !== focus(ctx)) return;
		held = { scope: { mission: active.mission, selected: [...active.selected], remaining: active.remaining, lastFingerprint: active.lastFingerprint },
			session: active.session, request, inputs: 0 };
	}
	const pause = (ctx: ExtensionContext, why: string) => {
		stop();
		if (ctx.hasUI) ctx.ui.notify("Auto mission stopped: " + why, "warning");
	};
	function blocked(ctx: ExtensionContext, active: Run) {
		if (!ctx.hasUI || !isLead()) return "A verified lead seat is required.";
		if (ctx.sessionManager.getSessionId() !== active.session || focus(ctx) !== active.mission)
			return "Session or focused mission changed.";
		return gate(ctx) ?? (ctx.signal?.aborted || ctx.isIdle() !== true ||
			ctx.hasPendingMessages() !== false || ctx.ui.getEditorText() !== "" ? "Operator or pending work has priority." : undefined);
	}

	async function advance(ctx: ExtensionContext, active: Run) {
		if (reading || run !== active) return;
		reading = true;
		try {
			const denied = blocked(ctx, active);
			if (denied) { pause(ctx, denied); return; }
			if (!dispatch) { pause(ctx, "This Pi host cannot give operator input dispatch priority. Mission not armed."); return; }
			if (!active.remaining) { pause(ctx, "Step limit reached. Use /auto mission to arm again."); return; }
			const plan = await read(active.mission, active.selected);
			if (run !== active) return;
			const late = blocked(ctx, active);
			if (late) { pause(ctx, late); return; }
			if (plan.kind !== "work") { pause(ctx, plan.reason); return; }
			if (!active.selected.includes(plan.ticket) || !plan.fingerprint) { pause(ctx, "Invalid mx work selection."); return; }
			if (plan.fingerprint === active.lastFingerprint) { pause(ctx, "No mx progress on the approved scope."); return; }
			const message = { customType: STEP, details: randomUUID(), display: true,
				content: `Work one approved step on ${plan.ticket} in ${active.mission}. Read that ticket from mx; honor its limits and existing ownership. Record verified progress in mx. If blocked or waiting for approval, record the blocker in mx and stop. A repeated status note is not progress. Do not start another ticket.` };
			const settled = dispatch(active.session, message, () => run === active && !blocked(ctx, active) &&
				(!active.completedLeaf || active.completedLeaf === ctx.sessionManager.getLeafId()));
			if (!settled) { pause(ctx, "Host refused dispatch. Operator or pending work has priority."); return; }
			active.remaining--;
			active.lastFingerprint = plan.fingerprint;
			active.step = message.details;
			active.completedLeaf = undefined;
			void settled.then(() => {
				if (run !== active) return;
				if (!active.completedLeaf || ctx.sessionManager.getLeafId() !== active.completedLeaf) {
					pause(ctx, "The approved step did not settle alone."); return;
				}
				return advance(ctx, active);
			}).catch(() => { if (run === active) pause(ctx, "Mission dispatch failed. No retry."); });
		} catch {
			if (run === active) pause(ctx, "Could not verify the mx plan or current session state.");
		} finally {
			reading = false;
		}
	}

	// Host input ingress can revoke even when an earlier Pi input hook consumes it.
	pi.events.on("mission-stack:auto-mission-operator-input", stop);
	pi.events.on(MISSION_TRANSFER, value => {
		if (!held || !isScopeRequest(value) || held.session !== value.sourceSessionId ||
			held.request !== value.requestId || held.scope.mission !== value.mission) return;
		if (held.offer) { stop(); return; }
		held.offer = value.responses;
	});
	pi.on("session_shutdown", (event, ctx) => {
		if (held?.offer && event.reason === "new" && event.targetSessionFile && ctx.sessionManager.getSessionId() === held.session &&
			focus(ctx) === held.scope.mission && isLead() && ctx.isIdle() === true && ctx.hasPendingMessages() === false &&
			ctx.ui.getEditorText() === "") held.offer.push({ scope: held.scope, target: event.targetSessionFile });
		stop();
	});
	pi.on("input", (event, ctx) => {
		if (run) pause(ctx, "New input has priority.");
		// A single extension input is expected for the native handover or kickoff.
		// This can revoke permission but never proves which submission ran.
		if (held && (event.source !== "extension" || ++held.inputs > 1)) stop();
		if (child && (event.source !== "extension" || ++child.inputs > 1)) stop();
	});
	pi.on("ui_prompt_start", () => { if (run || held || child) stop(); });
	pi.on("session_before_tree", stop);
	pi.on("session_before_fork", stop);
	pi.events.on(MISSION_KICKOFF, async value => {
		const pending = child;
		child = undefined;
		if (!pending || !isKickoffReceipt(value) || !sameBinding(value, pending.marker) ||
			hashNonce(value.receiptNonce) !== pending.marker.receiptHash) return;
		const { ctx, marker } = pending;
		const branch = ctx.sessionManager.getBranch();
		const messages = branch.filter(e => e.type === "message");
		const users = messages.filter(e => e.message.role === "user");
		const reply = messages.at(-1);
		if (users.length !== 1 || users[0].id !== value.userEntryId || reply?.id !== value.assistantEntryId ||
			reply.message.role !== "assistant" || reply.message.stopReason !== "stop" ||
			ctx.sessionManager.getSessionFile() !== marker.childSessionFile ||
			ctx.sessionManager.getHeader()?.parentSession !== marker.sourceSessionFile ||
			run || held || reading) return;
		run = { ...marker.scope, session: marker.childSessionId };
		await advance(ctx, run);
	});
	pi.on("agent_before_settle", (event, ctx) => {
		const active = run;
		if (!active?.step) return;
		const lastInput = event.context.contextMessages.findLast(m => m.role === "user" || m.role === "custom");
		if (active.completedLeaf || event.outcome !== "completed" || event.continue || event.entries.length || event.context.pendingMessages.length ||
			lastInput?.role !== "custom" || lastInput.customType !== STEP || lastInput.details !== active.step) {
			pause(ctx, "The approved step did not finish alone."); return;
		}
		// Observe the step, never return a mission continuation proposal. Later
		// handlers and native /continue still own the rest of this boundary.
		active.completedLeaf = ctx.sessionManager.getLeafId() ?? undefined;
	});
	pi.on("agent_settled", (event) => {
		if (event.aborted) stop();
	});

	return { busy: () => Boolean(reading || run || held || child), stop, reserve, release: (id: string) => { if (held?.request === id) stop(); },
		startChild: (ctx: ExtensionContext, reason: string, previous?: string) => {
			stop();
			if (reason !== "new" || !previous || !isLead()) return;
			const markers = ctx.sessionManager.getBranch().filter(e => e.type === "custom" && e.customType === MISSION_CARRY);
			const marker: unknown = markers[0]?.type === "custom" ? markers[0].data : undefined;
			if (markers.length !== 1 || !isChildCarry(marker) || marker.editorOnly || previous !== marker.sourceSessionFile ||
				marker.sourceSessionFile !== ctx.sessionManager.getHeader()?.parentSession ||
				marker.childSessionId !== ctx.sessionManager.getSessionId() || marker.childSessionFile !== ctx.sessionManager.getSessionFile() ||
				marker.scope.mission !== focus(ctx)) return;
			child = { marker, ctx, inputs: 0 };
		},
		arm: async (ctx: ExtensionContext, selected: readonly string[]) => {
		if (reading || run) { ctx.ui.notify("A mission step is outstanding.", "warning"); return; }
		stop(); // Explicit operator selection supersedes any inert carry.
		const mission = focus(ctx);
		if (!mission || !/^mission-[a-z0-9]+$/.test(mission) || !selected.length || selected.length > 128 || new Set(selected).size !== selected.length ||
			!selected.every(id => id !== mission && isMissionPlanId(id))) {
			ctx.ui.notify("Select explicit ticket IDs within the focused mission.", "warning"); return;
		}
		const session = ctx.sessionManager.getSessionId();
		if (!session) { ctx.ui.notify("No current session ID.", "warning"); return; }
		run = { mission, selected, session, remaining: MAX_MISSION_STEPS };
		await advance(ctx, run);
	} };
}
