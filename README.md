# pi-toolkit

A collection of Pi extensions and skills. It runs without a mission-stack checkout, `mx`, or a memory server. It is not published to npm.

## What's included

- `/auto` uses the `/continue` provider at a context threshold. Automatic handover is off until enabled.
- `/sessions` and `/sidebar` search and resume recent sessions in the TUI. The separate [pi-sessions CLI](modules/sessions/README.md) can also search sessions from a terminal.
- `/pibar` controls the status HUD. Context budget warns, compacts, and caps long tool output.
- [Guards](modules/guards/extensions/guards/README.md) confirm protected Git pushes and mutating Terraform commands. Finder links support local macOS WezTerm sessions with hyperlink support.
- `/lens <path[:line]>` previews a local file, and `/lens <url>` previews a web page. `/lens pick` lists recent references. In fullscreen Pi, clicking a file link tries a preview first; web links still open normally.
- Pi discovers the skills in `modules/harness/skills/`.

With the Mission Stack Pi adapter and an existing mx store, `/sessions` includes the mission tab and `/auto mission` can read mission plans. Without the adapter, `/sessions` shows recent sessions. There is no overlay keyboard shortcut.

## Install from a checkout

Use Node.js 22.19 or newer and Pi 1.4 or newer. From the repository root:

```sh
npm ci
./install.sh                 # Preview only
./install.sh --install       # Register this checkout
```

The installer appends the absolute checkout path to `packages` in `~/.pi/agent/settings.json`, or in `PI_CODING_AGENT_DIR/settings.json` if set. It preserves other settings and existing package filters. Re-running it does not add a duplicate. It refuses invalid or symlinked settings rather than replacing them. It does not install binaries or copy, move, or delete your extensions or skills.

Use the split Mission Stack adapter for `/continue` and `/handover`. If you only use this toolkit, load the standalone provider with `pi -e ./modules/harness/extensions/continuation/standalone.ts` instead. Do not register both providers or the old combined checkout.

To try the toolkit in a separate profile:

```sh
profile=$(mktemp -d)
PI_CODING_AGENT_DIR="$profile" ./install.sh --install
PI_CODING_AGENT_DIR="$profile" pi
```

Restart Pi after registering, or use `/reload`. Pi loads files straight from this checkout, so keep it at the registered path. To remove it, run `pi remove /absolute/path/to/pi-toolkit` with the same profile or remove that entry from `packages`.

## Verify

```sh
npm test
npm run typecheck
```

The tests cover the toolkit extensions, the session CLI, and installer safety in temporary home directories. They do not need Pi credentials, `mx`, or an adjacent checkout.
