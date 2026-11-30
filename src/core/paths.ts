// Directory identity helpers. Comparing strings is not enough: a symlink or a case-insensitive
// alias of the everyday data dir would still resolve to it, and "isolated" runs would then rewrite
// the real settings and skip the login migration.
//
// The rule here is deliberately asymmetric: folding two spellings that are actually different
// directories would let an isolated run write the real data, while failing to fold two spellings of
// the same directory only produces an extra label. So we fold only what we can prove, one
// filesystem at a time, and leave the rest alone.
import fs from 'node:fs';
import path from 'node:path';

/** realpath of the nearest existing ancestor plus the not-yet-created suffix. */
function identity(dir: string): { existing: string; suffix: string[] } {
  let cur = path.resolve(dir);
  const suffix: string[] = [];
  for (;;) {
    try {
      return { existing: fs.realpathSync(cur), suffix };
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return { existing: cur, suffix };
      suffix.unshift(path.basename(cur));
      cur = parent;
    }
  }
}

/** Topmost ancestor on the same filesystem, so components above it are never folded together. */
function volumeRoot(p: string): string {
  let cur = p;
  for (;;) {
    const parent = path.dirname(cur);
    if (parent === cur) return cur;
    try {
      if (fs.statSync(cur).dev !== fs.statSync(parent).dev) return cur;
    } catch {
      return cur;
    }
    cur = parent;
  }
}

const flipCase = (s: string) => s.replace(/[A-Za-z]/g, c => (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase()));

/**
 * Does the volume holding `existing` ignore letter case? Probed with a sibling from the same
 * directory; if no component on that volume has a letter there is nothing to prove, and we answer
 * false rather than guess (that only risks an extra label).
 */
function caseInsensitiveAt(existing: string, root: string): boolean {
  let cur = existing;
  for (;;) {
    const parent = path.dirname(cur);
    if (parent === cur) return false;
    const base = path.basename(cur);
    const flipped = flipCase(base);
    if (flipped !== base) {
      try {
        const a = fs.statSync(cur);
        const b = fs.statSync(path.join(parent, flipped));
        return a.dev === b.dev && a.ino === b.ino;
      } catch {
        return false;
      }
    }
    if (cur === root) return false;
    cur = parent;
  }
}

/**
 * Canonical spelling of a directory for hashing/labelling. `sameDir` is defined through this
 * function, so the two can never disagree: equal keys mean the same directory, and different keys
 * stay different.
 */
export function canonicalDir(dir: string): string {
  const { existing, suffix } = identity(dir);
  const root = volumeRoot(existing);
  const rel = path.relative(root, existing);
  const fold = caseInsensitiveAt(existing, root);
  const parts = [root === path.sep ? '' : root, ...rel.split(path.sep).filter(Boolean), ...suffix];
  const joined = parts.join(path.sep) || path.sep;
  return fold ? joined.toLowerCase() : joined;
}

/** True when both spellings designate the same on-disk directory. */
export function sameDir(a: string, b: string): boolean {
  return canonicalDir(a) === canonicalDir(b);
}
