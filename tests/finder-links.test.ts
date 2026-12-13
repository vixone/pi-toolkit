import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { Markdown, getCapabilities, setCapabilities } from '@earendil-works/pi-tui';
import type { MarkdownTransformer } from '@earendil-works/pi-coding-agent';
import { localWezTerm, registerFinderLinks } from '../modules/harness/extensions/finder-links/index.ts';
import { rewriteLinks } from '../modules/harness/extensions/finder-links/links.ts';

const ctx = { cwd: '/tmp/P', messageType: 'assistant', isStreaming: false, enabled: true };

test('rewrite only local assistant link destinations', () => {
  const md = '[Gallery](A%20B%23C.txt)';
  const out = '[Gallery](/dev/null/pi-reveal/v1/%2Ftmp%2FP%2FA%20B%23C.txt)';
  assert.equal(rewriteLinks(md, ctx), out);
  assert.equal(rewriteLinks(out, ctx), out);
  for (const role of ['user', 'assistant-thinking', 'custom', 'summary', 'changelog']) {
    assert.equal(rewriteLinks(md, { ...ctx, messageType: role }), md);
  }
  for (const s of ['[web](https://example.com/a)', '[host](file://host/a)', '[anchor](#a)',
    '[network](//host/path)', '[mail](mailto:a@example.com)', '[bad](a%00b)', '![image](a.png)',
    '`[x](a.txt)`', '~~~\n[x](a.txt)\n~~~']) assert.equal(rewriteLinks(s, ctx), s);
  assert.equal(rewriteLinks(md, { ...ctx, enabled: false }), md);
  assert.equal(rewriteLinks(md, { ...ctx, isStreaming: true }), md);
});

const tag = '/dev/null/pi-reveal/v1/';
const prefix = tag + '%2Ftmp%2FP%2F';

test('resolve without probing files, decode once, drop only unescaped URL suffixes', () => {
  for (const [source, payload] of [
    ['/tmp/P/A%20B%23C.txt', 'A%20B%23C.txt'],
    ['file:///tmp/P/A%20B%23C.txt?view#f', 'A%20B%23C.txt'],
    ['file://localhost/tmp/P/a%2520%25', 'a%2520%25'],
    ['../P/δ🙂.png', '%CE%B4%F0%9F%99%82.png'],
    ['./a(b).pdf', 'a%28b%29.pdf'],
    ['a\\(b\\).pdf', 'a%28b%29.pdf'],
    ['name%23x#fragment', 'name%23x'],
    ['q%3f?x=3', 'q%3F'],
    ['p\\#x\\?n#anchor', 'p%23x%3Fn'],
    ["a!'()*-._~;%26", 'a%21%27%28%29%2A-._~%3B%26'],
  ]) assert.equal(rewriteLinks('[x](' + source + ')', ctx), '[x](' + prefix + payload + ')', source);

  assert.equal(rewriteLinks('[x](../new)', { ...ctx, cwd: '/other/project' }), '[x](' + tag + '%2Fother%2Fnew)');
  assert.equal(rewriteLinks('[x](a)', { ...ctx, cwd: 'relative' }), '[x](a)');
});

test('reject ambiguous paths, controls, reserved markers and non-local URLs', () => {
  for (const href of [
    '', '?q', 'a%', 'bad%0', 'a%zz', '%ff', 'a%0Ab', 'a%1B', '%C2%85', 'a\x7fb', '\u0001',
    'file:///tmp/%00/../a', 'file:///tmp/bad%zz/../a', '<file:///tmp/a >', 'file:///tmp/a%2Fb/../c',
    'file:relative', 'file://localhost:2/a', 'file:////remote/a', 'file:///a%2fb', 'file:///a%ff',
    'https://host', 'data:x', 'vscode:abc', 'a%3Ab', '%2f%2fhost/path', '\\\\server\\a',
    '/dev/null/pi-reveal/v1/../../../foo', 'file:///dev/null/pi-reveal/v1/../../../foo',
    '/dev/null/pi-reveal/v2/x', 'file:///dev/null/pi-reveal/v1/x', '/dev/null/pi-reveal/v1/%2Ftmp',
  ]) {
    const md = '[x](' + href + ')';
    assert.equal(rewriteLinks(md, ctx), md, href);
  }
});

test('preserve source bytes around real links even next to identical examples', () => {
  const x = '[x](a)';
  const linked = '[x](' + prefix + 'a)';
  const unchanged = ['`' + x + '`', '!' + x, 'escaped \\' + x, '![inside [x](a)](b)', '~~~md\r\n' + x + '\r\n~~~',
    '    ' + x, '<!-- ' + x + ' -->'].join('\r\n\r\n');
  const layout = (link: string) => unchanged + '\r\n\r\n' + link + link + '\r\n\r\n> `' + x +
    '`\r\n> **' + link + '**\r\n\r\n- [ ] ' + link + '\r\n  - ' + link +
    '\r\n\r\n| file | sample |\r\n|---|---|\r\n| ' + link + ' | `' + x + '` |';
  assert.equal(rewriteLinks(layout(x), ctx), layout(linked));
  const nested = '[a `]` **[nested]** \\]](  <a b> "title a b"  )';
  assert.equal(rewriteLinks(nested, ctx), nested.replace('<a b>', '<' + prefix + 'a%20b>'));
});

test('inline reference links without changing definitions, images, titles or code', () => {
  const duplicate = '[id]: b\n[id]: c\n[id]';
  assert.equal(rewriteLinks(duplicate, ctx), duplicate + '(' + prefix + 'b)');
  for (const label of ['> [long\n> label]', '[long\r\nlabel]']) {
    assert.equal(rewriteLinks(label + '[id]\n\n[id]: a', ctx), label + '(' + prefix + 'a)\n\n[id]: a');
  }
  const rest = ' ![alt][id] `[id]`\n\n[id]: <A B> "title"\n';
  const inline = '(' + prefix + 'A%20B "title")';
  assert.equal(rewriteLinks('[label][ID] [id][] [id]' + rest, ctx),
    '[label]' + inline + ' [id]' + inline + ' [id]' + inline + rest);
});

test('never introduce visible markers into math, tab-indented fences or unsafe reference expansions', () => {
  for (const sample of [
    'text\n\n\t~~~\n[x](a)\n\t~~~', '$[x](a)$', 'math $$[x](a)$$', '\\[x](a)\n\n[x](a)', '$$[x](a)$$ [x](a)', '$$\n\n[x](a)\n\n$$', '\\([x](a)\\)',
    '| File |\n|---|\n| [x][id] |\n\n[id]: a "a | b"', '[x][id]\n\n[id]: a "multi\n# heading"',
  ]) assert.equal(rewriteLinks(sample, ctx), sample);
});

test('Pi renderer never displays internal targets in pending or escaped math', () => {
  const identity = (text: string) => text;
  const theme = {
    heading: identity, link: identity, linkUrl: identity, code: identity, codeBlock: identity,
    codeBlockBorder: identity, quote: identity, quoteBorder: identity, hr: identity, listBullet: identity,
    bold: identity, italic: identity, strikethrough: identity, underline: identity,
  };
  const caps = getCapabilities();
  try {
    setCapabilities({ ...caps, hyperlinks: true });
    const display = (s: string) => new Markdown(s, 0, 0, theme).render(120).join('\n')
      .replace(/\x1b\]8;[^\x07\x1b]*(?:\x1b\\|\x07)/g, '');
    for (const input of ['Cost: $5 or $10. [x](a)', 'Cost: $5\n[x](a)', 'math $x\\$[x](a)$', '\\([x](a)\\)', '$$\n[x](a)\n$$', '[x](a)']) {
      assert.equal(display(rewriteLinks(input, ctx)), display(input));
    }
  } finally { setCapabilities(caps); }
});

test('reject controls even when Pi expands tabs before parsing definitions', () => {
  const raw = '[x][ref]\n\n[ref]: <file:///tmp/a\tb>';
  assert.equal(rewriteLinks(raw, ctx), raw);
});

test('match destinations across normalized labels and discarded Markdown', () => {
  const duplicate = '[x](foo)\n\n[id]: b\n[id]: c\n[y](bar)';
  assert.equal(rewriteLinks(duplicate, ctx), duplicate.replace('(foo)', '(' + prefix + 'foo)').replace('(bar)', '(' + prefix + 'bar)'));
  assert.equal(rewriteLinks('[a](a)\u00a0\n\n[b](b)', ctx),
    '[a](' + prefix + 'a)\u00a0\n\n[b](' + prefix + 'b)');
  const quoted = '> [x](\n> file.txt)';
  assert.equal(rewriteLinks(quoted, ctx), quoted.replace('file.txt', prefix + 'file.txt'));
  for (const md of [
    '[a\r\nb](foo)', '> [a\n> b](foo)', '[x](foo)\n\n[id]: b\n[id]: c',
    '[id]: b\n[id]: c\n\n[x](foo)', '| File |\n|---|\n| a | [x](a) |\n\n[x](foo)',
    '[x](foo) and $[x](foo)$', 'text\n\n\t~~~\n[x](a)\n\t~~~\n\n[x](foo)',
  ]) assert.equal(rewriteLinks(md, ctx), md.replace('(foo)', '(' + prefix + 'foo)'));
});

test('factory gates the current session by workspace, shutdown, reload and hyperlink availability', () => {
  let start: (event: unknown, ctx: { cwd: string }) => void = () => assert.fail();
  let stop: () => void = () => assert.fail();
  let render: MarkdownTransformer = () => assert.fail();
  let hyperlinks = false;
  registerFinderLinks({
    on(event, handler) {
      if (event === 'session_start') start = handler;
      else stop = () => handler(undefined, { cwd: '' });
    },
    registerMarkdownTransformer(transform) { render = transform; },
  }, () => hyperlinks);
  const md = '[x](a)';
  const display = () => render(md, { messageType: 'assistant', isStreaming: false, availableWidth: 80 });
  assert.equal(display(), md);
  start({}, ctx);
  assert.equal(display(), md);
  hyperlinks = true;
  assert.equal(display(), '[x](' + prefix + 'a)');
  start({ reason: 'resume' }, { cwd: '/next' });
  assert.equal(display(), '[x](' + tag + '%2Fnext%2Fa)');
  stop();
  assert.equal(display(), md);
  start({ reason: 'reload' }, ctx);
  assert.equal(display(), '[x](' + prefix + 'a)');
});

test('apply the transport limit to the complete ASCII marker', () => {
  for (const tmux of [true, false]) {
    const text = 'a'.repeat((tmux ? 1024 : 8192) - prefix.length);
    assert.equal(rewriteLinks('[x](' + text + ')', { ...ctx, tmux }), '[x](' + prefix + text + ')');
    const tooLong = '[x](' + text + 'b)';
    assert.equal(rewriteLinks(tooLong, { ...ctx, tmux }), tooLong);
  }
});

test('require local macOS WezTerm, directly or through tmux', () => {
  const direct = { TERM_PROGRAM: 'WezTerm' };
  const tmux = { TERM_PROGRAM: 'tmux', TMUX: 'socket', WEZTERM_PANE: '0' };
  assert.ok(localWezTerm('darwin', direct));
  assert.ok(localWezTerm('darwin', tmux));
  assert.ok(!localWezTerm('linux', direct));
  for (const env of [{}, { ...direct, SSH_CONNECTION: 'remote' }, { ...tmux, SSH_TTY: 'tty' },
    { TERM_PROGRAM: 'tmux', TMUX: 'socket' }, { TERM_PROGRAM: 'vscode', WEZTERM_PANE: '3' }]) {
    assert.ok(!localWezTerm('darwin', env));
  }
});
