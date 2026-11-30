// Converts a JS object literal (as embedded in window.__INITIAL_STATE__) to JSON text
// without executing it. Rewrites, outside string literals only:
//   undefined / NaN / Infinity / -Infinity -> null
//   new Map([...]) / new Set([...])       -> {"__map__": [...]} / {"__set__": [...]}
//   'single-quoted'                        -> "double-quoted"
// Anything else unexpected (identifiers, template strings, regex literals) throws.

const NULL_TOKENS = ['undefined', 'NaN', '-Infinity', 'Infinity'];
const IDENT = /[A-Za-z_$][A-Za-z0-9_$]*/y;

function isIdentChar(c: string | undefined) {
  return c !== undefined && /[A-Za-z0-9_$]/.test(c);
}

export function jsLiteralToJson(src: string): string {
  const out: string[] = [];
  const closers: string[] = [];
  let i = 0;
  const n = src.length;

  while (i < n) {
    const c = src[i];

    if (c === '"' || c === "'") {
      let j = i + 1;
      let buf = '';
      while (j < n && src[j] !== c) {
        if (src[j] === '\\') {
          const next = src[j + 1];
          // \' is valid JS but not JSON; everything else passes through unchanged.
          buf += next === "'" ? "'" : src[j] + next;
          j += 2;
          continue;
        }
        if (c === "'" && src[j] === '"') buf += '\\"';
        else buf += src[j];
        j++;
      }
      if (j >= n) throw new Error(`unterminated string at ${i}`);
      out.push('"', buf, '"');
      i = j + 1;
      continue;
    }

    if (c === '`') throw new Error(`template literal at ${i}`);

    const nullTok = NULL_TOKENS.find(t => src.startsWith(t, i) && !isIdentChar(src[i - 1]) && !isIdentChar(src[i + t.length]));
    if (nullTok) {
      out.push('null');
      i += nullTok.length;
      continue;
    }

    const m = /^new\s+(Map|Set)\s*\(/.exec(src.slice(i, i + 16));
    if (m && !isIdentChar(src[i - 1])) {
      out.push(`{"__${m[1].toLowerCase()}__":`);
      closers.push('}');
      i += m[0].length;
      continue;
    }

    const num = /^-?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/.exec(src.slice(i, i + 40));
    if (num && (/\d|\./.test(c) || (c === '-' && num[0].length > 1))) {
      out.push(num[0]);
      i += num[0].length;
      continue;
    }

    if (c === '(') {
      closers.push(')');
    } else if (c === ')') {
      const closer = closers.pop();
      if (closer === undefined) throw new Error(`unbalanced ) at ${i}`);
      out.push(closer);
      i++;
      continue;
    } else if (/[A-Za-z_$]/.test(c)) {
      IDENT.lastIndex = i;
      const word = IDENT.exec(src)![0];
      if (word !== 'true' && word !== 'false' && word !== 'null') throw new Error(`unexpected identifier "${word}" at ${i}`);
      out.push(word);
      i += word.length;
      continue;
    }

    out.push(c);
    i++;
  }
  // `new Map([...])` with nothing inside should still be an object.
  return out.join('').replace(/\{"__(map|set)__":\}/g, '{"__$1__":[]}');
}

/** Index just past the object literal starting at `start` ('{'), skipping string contents. */
function matchBrace(src: string, start: number): number {
  let depth = 0;
  for (let i = start; i < src.length; i++) {
    const c = src[i];
    if (c === '"' || c === "'") {
      for (i++; i < src.length && src[i] !== c; i++) if (src[i] === '\\') i++;
    } else if (c === '{') depth++;
    else if (c === '}' && --depth === 0) return i + 1;
  }
  throw new Error('unterminated __INITIAL_STATE__ literal');
}

export function extractInitialState(html: string): unknown {
  const m = /window\.__INITIAL_STATE__\s*=\s*\{/.exec(html);
  if (!m) throw new Error('no __INITIAL_STATE__ assignment in document');
  const open = m.index + m[0].length - 1;
  return JSON.parse(jsLiteralToJson(html.slice(open, matchBrace(html, open))));
}
