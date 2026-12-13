import test from "node:test";
import assert from "node:assert/strict";

import { createEventBus } from "../node_modules/@earendil-works/pi-coding-agent/dist/core/event-bus.js";
import { createExtensionRuntime, loadExtensionFromFactory } from "../node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/loader.js";
import sessionsExtension from "../modules/sessions/extensions/sidebar/index.ts";

async function harness() {
	return loadExtensionFromFactory(
		sessionsExtension, process.cwd(), createEventBus(), createExtensionRuntime(),
	);
}

test("/sessions registers with /sidebar as an alias to the same handler", async () => {
	const extension = await harness();
	const command = extension.commands.get("sessions");
	const alias = extension.commands.get("sidebar");
	assert.ok(command);
	assert.ok(alias);
	assert.equal(alias.handler, command.handler);
	assert.match(alias.description ?? "", /Alias for \/sessions/);
});

test("/sessions registers no keyboard shortcut", async () => {
	const extension = await harness();
	assert.equal(extension.shortcuts.size, 0);
});
