import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { registerContinuation, type ContinueRegistrationOptions } from "./core.ts";

export * from "./core.ts";
export * from "../../contracts/continue-controller.ts";

export function registerStandaloneContinuation(
	pi: ExtensionAPI,
	options: ContinueRegistrationOptions = {},
): void {
	registerContinuation(pi, options);
}

export default function standaloneContinuation(pi: ExtensionAPI): void {
	registerStandaloneContinuation(pi);
}
