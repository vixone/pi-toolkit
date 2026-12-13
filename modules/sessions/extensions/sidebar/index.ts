/** /sessions and /sidebar browse and resume saved sessions. */
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";

import { getAgentDir, type ExtensionAPI, type ExtensionCommandContext } from "@earendil-works/pi-coding-agent";

import { rigSessionRoots, SessionIndex } from "../../src/index.mjs";
import { resumeCommand } from "../../src/launch.mjs";
import { sessionSearchText } from "../../src/search.mjs";
import {
	buildMissionTree,
	DEFAULT_LIVE_WINDOW_MS,
	type Epic,
	type RecentRow,
	type SessionNode,
	type SessionRow,
} from "./tree.ts";
import { SidebarView, type MissionActions, type SidebarState } from "./view.ts";

export type SidebarMissions = {
	listEpics: (includeClosed: boolean) => Epic[];
	actions: MissionActions;
};

/**
 * n key: resume in a new WezTerm tab through an interactive login shell, so
 * PATH matches a normal tab and the shell stays after pi exits.
 */
export function weztermOpener(pi: ExtensionAPI, env: NodeJS.ProcessEnv = process.env) {
	if (!env.WEZTERM_PANE) return undefined;
	const bundled = env.WEZTERM_EXECUTABLE_DIR ? join(env.WEZTERM_EXECUTABLE_DIR, "wezterm") : "";
	const wezterm = bundled && existsSync(bundled) ? bundled : "wezterm";
	const shell = env.SHELL || "/bin/zsh";
	return async (session: SessionNode): Promise<void> => {
		const script = `${resumeCommand(session)}; exec ${shell} -il`;
		const res = await pi.exec(wezterm, ["cli", "spawn", "--cwd", session.cwd, "--", shell, "-lic", script], { timeout: 10000 });
		if (res.code !== 0) throw new Error(`wezterm cli spawn failed: ${(res.stderr || res.stdout).trim().split("\n").pop()}`);
	};
}

type Snapshot = { sessions: SessionRow[]; recent: RecentRow[]; currentPath?: string };

/** Session side of the state: ~150ms warm. */
async function loadSessions(ctx: ExtensionCommandContext, includeLinked: boolean): Promise<Snapshot> {
	const index = new SessionIndex();
	try {
		const standalone = join(getAgentDir(), "sessions");
		const rigs = await rigSessionRoots();
		await index.refresh(standalone);
		for (const root of rigs.keys()) await index.refresh(root, { flat: true });
		const sessions = index.list({ roots: [standalone, ...rigs.keys()], includeLinked: true })
			.map((row) => ({ ...row, rigSeat: rigs.get(dirname(row.path)) }));
		const currentPath = ctx.sessionManager.getSessionFile();
		// Only Recent-tab candidates need the (multi-MB) search text.
		const recent: RecentRow[] = sessions
			.filter((row) => row.path === currentPath || (!row.rigSeat && (includeLinked || row.linked.length === 0)))
			.map((row) => ({ ...row, searchText: sessionSearchText(row) }));
		return { sessions, recent, currentPath };
	} finally {
		index.close();
	}
}

function buildState(snap: Snapshot, epics: Epic[], includeClosed: boolean): SidebarState {
	const missions = buildMissionTree(snap.sessions, epics, { now: Date.now(), currentPath: snap.currentPath, includeClosed });
	return { kind: "ready", missions, recent: snap.recent, currentPath: snap.currentPath };
}

async function openSidebar(pi: ExtensionAPI, ctx: ExtensionCommandContext, missions?: SidebarMissions): Promise<void> {
	const picked = await ctx.ui.custom<SessionNode | undefined>(
		(tui, theme, keybindings, done) => {
			let generation = 0;
			let finished = false;
			const finish = (value: SessionNode | undefined) => {
				finished = true;
				done(value);
			};
			const view = new SidebarView({
				theme,
				keybindings,
				getRows: () => tui.terminal.rows,
				now: Date.now,
				onPick: finish,
				onCancel: () => finish(undefined),
				onToggleClosed: (includeClosed) => load(includeClosed),
				missionActions: missions?.actions,
				recentOnly: !missions,
				openInNewTab: weztermOpener(pi),
				requestRender: () => tui.requestRender(),
			});
			// Latest request wins, so a slow load never overwrites a newer toggle.
			const load = (includeClosed: boolean) => {
				const mine = ++generation;
				const live = () => !finished && mine === generation;
				if (!view.hasData) view.setState({ kind: "loading" });
				loadSessions(ctx, !missions)
					.then((snap) => buildState(snap, missions?.listEpics(includeClosed) ?? [], includeClosed))
					.then(
						(state) => live() && view.setState(state),
						(error: unknown) => {
							if (!live()) return;
							const message = error instanceof Error ? error.message : String(error);
							if (view.hasData) view.showError(message);
							else view.setState({ kind: "error", message });
						},
					);
			};
			load(false);
			return view;
		},
		{
			overlay: true,
			overlayOptions: { anchor: "right-center", width: "40%", minWidth: 44, maxHeight: "90%", margin: 1 },
		},
	);

	if (!picked) return;
	if (picked.current) {
		ctx.ui.notify("Already in this session", "info");
		return;
	}
	if (picked.live) {
		const minutes = Math.round(DEFAULT_LIVE_WINDOW_MS / 60000);
		const ok = await ctx.ui.confirm(
			"Session may be open elsewhere",
			`"${picked.title}" changed in the last ${minutes} minutes, maybe in another tab. Two pi processes writing one session can corrupt it. Open here anyway?`,
		);
		if (!ok) return;
	}
	await ctx.waitForIdle();
	const result = await ctx.switchSession(picked.path);
	if (result.cancelled) ctx.ui.notify("Session switch cancelled", "warning");
}

export function registerSidebar(pi: ExtensionAPI, missions?: () => SidebarMissions | undefined) {
	const handler = async (_args: string, ctx: ExtensionCommandContext) => {
		if (ctx.mode !== "tui") {
			ctx.ui.notify("/sessions needs the interactive TUI", "error");
			return;
		}
		await openSidebar(pi, ctx, missions?.());
	};
	pi.registerCommand("sessions", {
		description: missions ? "Browse missions or recent sessions" : "Browse and resume recent sessions",
		handler,
	});
	pi.registerCommand("sidebar", {
		description: "Alias for /sessions",
		handler,
	});
}

export default function sidebar(pi: ExtensionAPI) {
	registerSidebar(pi);
}
