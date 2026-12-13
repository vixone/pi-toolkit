import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { getCapabilities } from '@earendil-works/pi-tui';
import { rewriteLinks } from './links.ts';

export function localWezTerm(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): boolean {
  if (platform !== 'darwin' || env.SSH_CLIENT || env.SSH_CONNECTION || env.SSH_TTY || env.MOSH_CONNECTION) return false;
  const program = env.TERM_PROGRAM?.toLowerCase();
  return program === 'wezterm' || Boolean(env.TMUX && env.WEZTERM_PANE && (!program || program === 'tmux'));
}

interface FinderAPI extends Pick<ExtensionAPI, 'registerMarkdownTransformer'> {
  on(event: 'session_start', handler: (event: unknown, ctx: { cwd: string }) => void): void;
  on(event: 'session_shutdown', handler: () => void): void;
}

export function registerFinderLinks(pi: FinderAPI, enabled: () => boolean): void {
  let cwd = '';
  pi.on('session_start', (_, ctx) => { cwd = ctx.cwd; });
  pi.on('session_shutdown', () => { cwd = ''; });
  pi.registerMarkdownTransformer((markdown, context) => {
    if (!cwd || context.messageType !== 'assistant' || context.isStreaming) return markdown;
    try {
      return rewriteLinks(markdown, { ...context, cwd, tmux: Boolean(process.env.TMUX), enabled: enabled() });
    } catch {
      return markdown;
    }
  });
}

export default function finderLinks(pi: ExtensionAPI): void {
  registerFinderLinks(pi, () => localWezTerm(process.platform, process.env) && getCapabilities().hyperlinks);
}
