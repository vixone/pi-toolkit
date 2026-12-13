import { posix as path } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Marked, type Token } from '@earendil-works/pi-tui';

interface Context {
  cwd: string;
  messageType: string;
  isStreaming: boolean;
  enabled: boolean;
  tmux?: boolean;
}

// Pi adds math to Marked. Treat potential math as opaque, including unfinished
// display equations: links parsed there by vanilla Marked would print as text.
const parser = new Marked({ extensions: [
  {
    name: 'displayMath', level: 'block',
    start: src => src.search(/(?:^|\n) {0,3}(?:\$\$|\\\[)/),
    tokenizer(src) {
      const raw = /^ {0,3}(?:\$\$[\s\S]*?(?:\$\$ *(?:\n|$)|$)|\\\[[\s\S]*?(?:\\\] *(?:\n|$)|$))/.exec(src)?.[0];
      if (raw) return { type: 'displayMath', raw };
    },
  },
  {
    name: 'inlineMath', level: 'inline',
    start: src => src.search(/\$|\\[([]/),
    tokenizer(src) {
      const open = /^(?:\$\$|\$(?!\s)|\\\(|\\\[)/.exec(src)?.[0];
      if (!open) return;
      const close = open === '\\(' ? '\\)' : open === '\\[' ? '\\]' : open;
      let end = open.length;
      while ((end = src.indexOf(close, end)) !== -1) {
        let i = end;
        while (i > 0 && src[i - 1] === '\\') i--;
        if ((end - i) % 2 === 0) break;
        end += close.length;
      }
      if (end < 0) return { type: 'inlineMath', raw: src };
      const body = src.slice(open.length, end);
      if (!body || body.includes('\n')) return;
      if (open === '$') {
        // A rejected closing dollar can itself start Pi's next (possibly
        // unfinished) expression. Don't consume it, e.g. "$5 or $10".
        const rest = src.slice(end + 1);
        if (/\s$/.test(body) || /^\d/.test(rest) || body.includes('`') ||
            (/^[A-Z_][A-Z0-9_]*(?:[^A-Za-z0-9_\s])?$/.test(body) && /^[A-Za-z_]/.test(rest))) return;
      }
      return { type: 'inlineMath', raw: src.slice(0, end + close.length) };
    },
  },
] });
const { inline, block } = parser.Lexer.rules;
const namespace = '/dev/null/pi-reveal/';
const scheme = /^[a-z][a-z\d+.-]*:/i;
const unsafe = /[\p{Cc}\p{Cs}\\]/u;

function marker(raw: string, context: Context): string | undefined {
  // Marked removes Markdown escapes from href, including the distinction between # and \#.
  const href = raw.replace(inline.gfm.anyPunctuation, (_, char: string) =>
    char === '#' ? '%23' : char === '?' ? '%3F' : char);
  if (!href || unsafe.test(href)) return;
  try {
    const pathname = href.split(/[?#]/, 1)[0];
    const decoded = decodeURIComponent(pathname.replace(/^file:\/\/(?:localhost)?/i, ''));
    if (unsafe.test(decoded) || decoded.startsWith(namespace)) return;
    let local = decoded;
    if (scheme.test(href)) {
      // Validate before URL normalization can discard bad segments or trailing spaces.
      if (!/^file:\/\/(?:localhost)?\/(?!\/)/i.test(href) || href.endsWith(' ') ||
          /%2f/i.test(pathname)) return;
      local = fileURLToPath(new URL(href));
    }
    if (!local || unsafe.test(local) || scheme.test(local) || local.startsWith('//') || /(?:^|\/)\.{0,2}$/.test(local)) return;
    const absolute = path.resolve(context.cwd, local);
    if (absolute.startsWith(namespace)) return;
    const encoded = encodeURIComponent(absolute).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
    const uri = namespace + 'v1/' + encoded;
    if (uri.length <= (context.tmux ? 1024 : 8192)) return uri;
  } catch {
    // Invalid URL, percent escape or UTF-8. Leave just this link alone.
  }
}

// Keep links and images whole. In particular, image alt text can contain link tokens.
function* leaves(tokens: Token[]): Generator<Token> {
  for (const token of tokens) {
    if (token.type === 'list') {
      yield* leaves(token.items);
    } else if (token.type === 'table') {
      for (const row of [token.header, ...token.rows]) {
        for (const cell of row) yield* leaves(cell.tokens);
      }
    } else if (token.type !== 'link' && token.type !== 'image' && 'tokens' in token && token.tokens?.length) {
      yield* leaves(token.tokens);
    } else {
      yield token;
    }
  }
}

function destination(raw: string): string {
  return raw.startsWith('<') ? raw.slice(1, -1) : raw;
}

function references(tokens: Token[], context: Context): Map<string, string> {
  const definitions = new Map<string, string>();
  for (const token of leaves(tokens)) {
    if (token.type !== 'def') continue;
    const def = block.gfm.def.exec(token.raw);
    // A definition title isn't safe in every inline context (e.g. a table cell).
    if (!def || /[|\n]/.test(def[3] ?? '')) continue;
    const uri = marker(destination(def[2]), context);
    if (uri) definitions.set(token.tag, uri + (def[3] ? ' ' + def[3] : ''));
  }
  return definitions;
}

function rewrite(raw: string, original: string, definitions: Map<string, string>, context: Context): string | undefined {
  const match = inline.gfm.link.exec(raw);
  if (match) {
    const dest = destination(match[2]);
    const uri = marker(dest, context);
    if (!uri) return;
    const start = raw.indexOf(match[2], match[1].length + 3);
    const before = originalLink(original, 0, raw.slice(0, start));
    if (before === undefined || !original.startsWith(match[2], before.length)) return;
    const offset = before.length + Number(match[2].startsWith('<'));
    return original.slice(0, offset) + uri + original.slice(offset + dest.length);
  }

  // Inline only the reference use. Its definition can also supply an image.
  const ref = inline.gfm.reflink.exec(raw) ?? inline.gfm.nolink.exec(raw);
  if (!ref || ref[0] !== raw) return;
  const key = (ref[2] ?? ref[1]).toLowerCase().replace(/\s+/g, ' ');
  const target = definitions.get(key);
  const label = originalLink(original, 0, `[${ref[1]}]`);
  if (target && label) return `${label}(${target})`;
}

// Match a token back to the original source, retaining CRLF and list/quote prefixes.
function originalLink(source: string, start: number, raw: string): string | undefined {
  if (!raw.includes('\n') && source.startsWith(raw, start)) return raw;
  let end = start;
  for (const line of raw.split('\n')) {
    if (end !== start) {
      const prefix = /(?:\r\n?|\n)[ >\t]*/y;
      prefix.lastIndex = end;
      if (!prefix.test(source)) return;
      end = prefix.lastIndex;
    }
    const content = line.trimStart();
    if (!source.startsWith(content, end)) return;
    end += content.length;
  }
  return source.slice(start, end);
}

// Only gap Marked can leave between nonempty top-level blocks besides
// whitespace: a discarded reference definition. Never search inside that gap.
function blockStart(source: string, cursor: number, content: string, isDefinition: boolean): number {
  while (cursor < source.length) {
    const blank = /^ *(?:\n|$)/.exec(source.slice(cursor));
    if (blank) { cursor += blank[0].length; continue; }
    const def = block.gfm.def.exec(source.slice(cursor));
    if (!def || (isDefinition && def[0].replace(/\n+$/, '') === content)) {
      return source.startsWith(content, cursor) ? cursor : -1;
    }
    cursor += def[0].length;
  }
  return -1;
}

export function rewriteLinks(markdown: string, context: Context): string {
  if (!context.enabled || context.messageType !== 'assistant' || context.isStreaming || !markdown.includes('[') ||
      !path.isAbsolute(context.cwd) || context.cwd.startsWith('//') || unsafe.test(context.cwd)) return markdown;

  try {
    const source = markdown.replace(/\t/g, '   ').replace(/\r\n?/g, '\n');
    const blocks = parser.lexer(source);
    const definitions = references(blocks, context);
    if (definitions.size && markdown.includes('\t')) {
      const original = references(parser.lexer(markdown), context);
      for (const [key, value] of definitions) if (original.get(key) !== value) definitions.delete(key);
    }
    // Marked has no offsets. Anchor each block separately (duplicate definitions
    // disappear), then match '[' in source order, counting code and image leaves too.
    const brackets = [...markdown.matchAll(/\[/g)].map(match => match.index);
    let next = 0;
    let cursor = 0;
    let copied = 0;
    let result = '';
    for (const token of blocks) {
      // Marked can append a discarded definition's newline to the preceding token.
      const content = token.raw.replace(/\n+$/, '');
      if (!content || token.type === 'space') continue;
      const start = blockStart(source, cursor, content, token.type === 'def');
      if (start < 0) return markdown;
      next += source.slice(cursor, start).match(/\[/g)?.length ?? 0;
      cursor = start + content.length;
      const end = next + (token.raw.match(/\[/g)?.length ?? 0);
      const children = [...leaves([token])];
      const count = children.reduce((n, child) => n + (child.raw.match(/\[/g)?.length ?? 0), 0);
      if (next + count !== end) { next = end; continue; }
      for (const child of children) {
        const offset = brackets[next];
        next += child.raw.match(/\[/g)?.length ?? 0;
        if (child.type !== 'link' || !child.raw.startsWith('[')) continue;
        const raw = originalLink(markdown, offset, child.raw);
        if (!raw) continue;
        const replacement = rewrite(child.raw, raw, definitions, context);
        if (replacement) {
          result += markdown.slice(copied, offset) + replacement;
          copied = offset + raw.length;
        }
      }
    }
    return result + markdown.slice(copied);
  } catch {
    return markdown;
  }
}
