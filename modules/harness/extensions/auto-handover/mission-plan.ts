import { createHash } from "node:crypto";
import Type, { type Static } from "typebox";
import Value from "typebox/value";

export type MissionPlanResult =
	| { kind: "work"; ticket: string; fingerprint: string }
	| { kind: "complete" | "blocked"; reason: string };

const MAX_SELECTED = 128;
const MAX_STDOUT = 8 * 1024 * 1024;
const MX_ID = /^[a-z0-9]+(?:-[a-z0-9]+)+(?:\.[1-9][0-9]*)*$/;

export function isMissionPlanId(value: unknown): value is string {
	return typeof value === "string" && value.length <= 128 && value === value.trim() && MX_ID.test(value);
}

const Status = Type.Union([
	Type.Literal("open"), Type.Literal("in_progress"), Type.Literal("blocked"),
	Type.Literal("deferred"), Type.Literal("closed"),
]);
const Dependency = Type.Object({
	id: Type.String(),
	status: Status,
	dependency_type: Type.Union([Type.Literal("parent-child"), Type.Literal("blocks"), Type.Literal("relates_to")]),
});
const ShowRows = Type.Array(Type.Object({
	id: Type.String(),
	status: Status,
	issue_type: Type.Optional(Type.String()),
	parent: Type.Optional(Type.Union([Type.String(), Type.Null()])),
	notes: Type.Optional(Type.String()),
	dependency_count: Type.Integer({ minimum: 0 }),
	dependencies: Type.Optional(Type.Array(Dependency)),
}));
type Issue = Static<typeof ShowRows>[number];

function blocked(reason: string): MissionPlanResult {
	return { kind: "blocked", reason };
}

function validatedRows(payload: unknown, requested: ReadonlySet<string>): Map<string, Issue> | undefined {
	if (!Value.Check(ShowRows, payload) || payload.length !== requested.size) return;
	const issues = new Map<string, Issue>();
	for (const row of payload) {
		if (!requested.has(row.id) || issues.has(row.id)) return;
		issues.set(row.id, row);
	}

	// Compact show drops missing dependency targets but retains dependency_count.
	// Verify the edge count and reject contradictions across rows from the same read.
	const statuses = new Map(payload.map((row) => [row.id, row.status]));
	for (const row of payload) {
		const deps = row.dependencies ?? [];
		if (deps.length !== row.dependency_count) return;
		let parentEdge: string | undefined;
		const edges = new Set<string>();
		for (const dep of deps) {
			if (!isMissionPlanId(dep.id) || dep.id === row.id) return;
			const key = `${dep.dependency_type}:${dep.id}`;
			if (edges.has(key)) return;
			edges.add(key);
			if (dep.dependency_type === "parent-child") {
				if (parentEdge !== undefined) return;
				parentEdge = dep.id;
			}
			const observed = statuses.get(dep.id);
			if (observed !== undefined && observed !== dep.status) return;
			statuses.set(dep.id, dep.status);
		}
		if (parentEdge !== (row.parent ?? undefined)) return;
	}
	return issues;
}

function blockers(issue: Issue) {
	return (issue.dependencies ?? []).filter((dep) => dep.dependency_type === "blocks");
}

function runnable(issue: Issue): boolean {
	return (issue.status === "open" || issue.status === "in_progress") &&
		blockers(issue).every((dep) => dep.status === "closed");
}

function noteProgress(notes: string): string {
	// mx joins writes with a newline and doesn't expose write boundaries in show.
	// Keep the first occurrence of each exact nonblank line. A new combination
	// of lines that are already present is not evidence of progress.
	return [...new Set(notes.split("\n").filter((line) => line.trim() !== ""))].join("\n");
}

function progressFingerprint(scope: readonly Issue[]): string {
	const hash = createHash("sha256");
	for (const issue of scope) {
		const gates = blockers(issue).sort((a, b) => a.id.localeCompare(b.id))
			.map((dep) => [dep.id, dep.status === "closed"]);
		// Timestamps, comments, assignees and other issues' work are not progress.
		hash.update(JSON.stringify([issue.id, issue.status, noteProgress(issue.notes ?? ""), gates])).update("\n");
	}
	return hash.digest("hex");
}

export async function readMissionPlan(
	missionId: string,
	selected: readonly string[],
	exec: (args: string[]) => Promise<string>,
): Promise<MissionPlanResult> {
	if (!isMissionPlanId(missionId) || !Array.isArray(selected) || selected.length < 1 || selected.length > MAX_SELECTED) {
		return blocked("An explicit mission scope of 1 to 128 ticket IDs is required.");
	}
	const requested = new Set([missionId]);
	for (const id of selected) {
		if (!isMissionPlanId(id) || requested.has(id)) return blocked("The approved scope contains an invalid or repeated ID.");
		requested.add(id);
	}

	let payload: unknown;
	try {
		const stdout = await exec(["show", "--json", "--compact-deps", ...requested]);
		if (stdout.length > MAX_STDOUT || Buffer.byteLength(stdout) > MAX_STDOUT) return blocked("The mx response exceeded the size limit.");
		payload = JSON.parse(stdout);
	} catch {
		return blocked("Could not read the approved scope from mx.");
	}
	const issues = validatedRows(payload, requested);
	const mission = issues?.get(missionId);
	if (!issues || !mission) return blocked("mx returned incomplete or inconsistent issue data.");

	const scope: Issue[] = [];
	for (const id of requested) {
		if (id === missionId) continue;
		const issue = issues.get(id);
		if (!issue || issue.parent !== missionId) return blocked("An approved ticket is no longer a direct child of the mission.");
		scope.push(issue);
	}
	if (scope.every((issue) => issue.status === "closed")) return { kind: "complete", reason: "All approved tickets are closed." };
	if (!runnable(mission)) return blocked("The selected mission is not runnable.");

	const eligible = scope.filter(runnable);
	const next = eligible.find((issue) => issue.status === "in_progress") ?? eligible[0];
	if (!next) return blocked("No approved ticket is in progress or ready without a blocker.");
	return { kind: "work", ticket: next.id, fingerprint: progressFingerprint(scope) };
}
