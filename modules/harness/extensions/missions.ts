import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import autoHandover from "./auto-handover/index.ts";
import { readMissionPlan } from "./auto-handover/mission-plan.ts";
import { registerSidebar, type SidebarMissions } from "../../sessions/extensions/sidebar/index.ts";
import { openDescendants, type Epic, type IssueLink } from "../../sessions/extensions/sidebar/tree.ts";

type Reader = {
	binary: string;
	listEpics: (includeClosed: boolean) => Epic[];
	listUnclosed: () => IssueLink[];
};

// Probe on command invocation, not at extension load. Package order is arbitrary.
export function missionReader(pi: ExtensionAPI): Reader | undefined {
	let reader: Reader | undefined;
	pi.events.emit("mission-stack:reader:v1", (value: Reader) => { reader = value; });
	return reader;
}

export default function integrate(pi: ExtensionAPI) {
	async function mx(reader: Reader, args: string[], timeout = 30000) {
		const result = await pi.exec(reader.binary, args, { timeout });
		if (result.code !== 0 || result.killed) throw new Error(`mx ${args[0]} failed: ${result.stderr.trim()}`);
		return result.stdout;
	}
	autoHandover(pi, async (id, selected) => {
		const reader = missionReader(pi);
		if (!reader) return { kind: "blocked", reason: "Load Mission Stack and initialize mx first." };
		return readMissionPlan(id, selected, args => mx(reader, args, 5000));
	});
	registerSidebar(pi, (): SidebarMissions | undefined => {
		const reader = missionReader(pi);
		if (!reader) return undefined;
		const reason = "Closed from /sessions";
		return {
			listEpics: reader.listEpics,
			actions: {
				openChildren: async id => openDescendants(reader.listUnclosed(), id),
				close: async (id, children) => {
					if (children.length) await mx(reader, ["close", ...children, "--force", "--reason", `${reason} with ${id}`]);
					await mx(reader, ["close", id, "--reason", reason]);
				},
				reopen: async id => { await mx(reader, ["reopen", id, "--reason", "Reopened from /sessions"]); },
			},
		};
	});
}
