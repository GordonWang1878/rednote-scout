// LLM-Wiki vault: the crawler writes only under raw/, commits only raw/.
import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execAsync = promisify(execFile);
// launchd/Finder launches may lack a git identity; commits must not depend on global config.
const run = (cmd: string, args: string[], opts: { cwd: string }) =>
  execAsync(cmd, cmd === 'git' ? ['-c', 'user.name=RedNote', '-c', 'user.email=rednote@localhost', ...args] : args, opts);

const SCHEMA = `# RedNote LLM Wiki

- \`raw/\`：爬虫产出的原始资料，按来源和任务分目录。写入后只有爬虫的刷新会改 frontmatter，LLM 只读不改。
- \`wiki/\`：由 LLM 编译和维护的知识页。
- 本文件是 schema：规定 LLM 如何从 raw/ 编译 wiki/、如何回答问题、如何做 lint。
`;

/** Leading YAML frontmatter block, or '' when the file has none. */
function frontmatter(text: string): string {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  return m ? m[1] : '';
}

export class Vault {
  constructor(readonly root: string) {}

  get rawDir() {
    return path.join(this.root, 'raw', 'xhs');
  }

  async ensure() {
    fs.mkdirSync(this.rawDir, { recursive: true });
    fs.mkdirSync(path.join(this.root, 'wiki'), { recursive: true });
    const schema = path.join(this.root, 'CLAUDE.md');
    if (!fs.existsSync(schema)) fs.writeFileSync(schema, SCHEMA);
    const keep = path.join(this.root, 'wiki', '.gitkeep');
    if (!fs.existsSync(keep)) fs.writeFileSync(keep, '');
    if (!fs.existsSync(path.join(this.root, '.git'))) {
      await run('git', ['init', '-q'], { cwd: this.root });
      fs.writeFileSync(path.join(this.root, '.gitignore'), '.obsidian/workspace*.json\n.DS_Store\n.rednote-tmp/\n');
      // Only our own scaffolding goes into the first commit, even if the folder already had files.
      await run('git', ['add', '--', '.gitignore', 'CLAUDE.md', 'wiki/.gitkeep'], { cwd: this.root });
      await run('git', ['commit', '-q', '-m', 'init vault'], { cwd: this.root });
    }
  }

  abs(rel: string) {
    return path.join(this.root, rel);
  }

  /** Relative path (from vault root) for a note file in a task folder. */
  relFor(taskFolder: string, fileName: string) {
    return path.join('raw', 'xhs', taskFolder, fileName);
  }

  read(rel: string): string | null {
    try {
      return fs.readFileSync(this.abs(rel), 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw e;
    }
  }

  /**
   * Finds an exported note by the id in its file name anywhere under raw/xhs, then (for files the user
   * renamed or moved) by the note_id in its frontmatter. Recovery must not depend on the file still
   * sitting where the crawler left it. wiki/ is excluded: those pages are the LLM's, and patching a
   * crawler-owned frontmatter into one would be wrong.
   */
  findByNoteId(noteId: string): string | null {
    const byName = this.walk(this.rawDir, p => path.basename(p).endsWith(`-${noteId}.md`));
    if (byName) return byName;
    const marker = new RegExp(`^note_id:\\s*["']?${noteId}["']?\\s*$`, 'm');
    const skip = new Set(['.git', '.rednote-tmp', 'node_modules', '.obsidian', 'wiki']);
    return this.walk(this.root, p => p.endsWith('.md') && marker.test(frontmatter(this.head(p))), { skip });
  }

  /** First few KB of a file, enough for the frontmatter. */
  private head(file: string): string {
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.alloc(4096);
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      return buf.subarray(0, n).toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  }

  private walk(dir: string, match: (absFile: string) => boolean, opts: { skip?: Set<string> } = {}): string | null {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw e;
    }
    for (const e of entries) {
      if (opts.skip?.has(e.name)) continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        const r = this.walk(p, match, opts);
        if (r) return r;
      } else if (e.isFile() && match(p)) return path.relative(this.root, p);
    }
    return null;
  }

  write(rel: string, content: string) {
    const file = this.abs(rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    // Temp files live outside raw/ (and are git-ignored) so a crash never leaves them to be committed.
    const tmpDir = path.join(this.root, '.rednote-tmp');
    fs.mkdirSync(tmpDir, { recursive: true });
    const tmp = path.join(tmpDir, `${process.pid}-${Date.now()}-${path.basename(file)}`);
    fs.writeFileSync(tmp, content);
    fs.renameSync(tmp, file);
  }

  /** Atomic create without replacing an existing file. */
  writeNew(rel: string, content: string) {
    const file = this.abs(rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmpDir = path.join(this.root, '.rednote-tmp');
    fs.mkdirSync(tmpDir, { recursive: true });
    const tmp = path.join(tmpDir, `${process.pid}-${crypto.randomUUID()}`);
    try {
      fs.writeFileSync(tmp, content, { flag: 'wx' });
      fs.linkSync(tmp, file);
    } finally {
      try { fs.unlinkSync(tmp); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
    }
  }

  /** Commits changes under raw/ only; never sweeps in staged wiki/ edits. Returns false if nothing to commit. */
  async commitRaw(message: string): Promise<boolean> {
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        await run('git', ['add', '--', 'raw/'], { cwd: this.root });
        const { stdout } = await run('git', ['diff', '--cached', '--name-only', '--', 'raw/'], { cwd: this.root });
        if (!stdout.trim()) return false;
        await run('git', ['commit', '-q', '-m', message, '--', 'raw/'], { cwd: this.root });
        return true;
      } catch (e) {
        if (!String(e).includes('index.lock') || attempt === 4) throw e;
        await new Promise(r => setTimeout(r, 500 * 2 ** attempt));
      }
    }
    return false;
  }
}

/** Replaces scalar/list values of top-level frontmatter keys, leaving the body untouched. */
export function patchFrontmatter(md: string, patch: Record<string, string>): string {
  const m = /^---\n([\s\S]*?)\n---\n/.exec(md);
  if (!m) throw new Error('no frontmatter');
  const lines = m[1].split('\n');
  const seen = new Set<string>();
  const out: string[] = [];
  let skipping = false;
  for (const l of lines) {
    // Obsidian may rewrite inline lists as block lists; drop a patched key's continuation lines.
    if (skipping && /^(\s+|-\s)/.test(l)) continue;
    skipping = false;
    const k = /^([A-Za-z_][\w-]*):/.exec(l)?.[1];
    if (k && k in patch) {
      seen.add(k);
      out.push(`${k}: ${patch[k]}`);
      skipping = true;
      continue;
    }
    out.push(l);
  }
  for (const [k, v] of Object.entries(patch)) if (!seen.has(k)) out.push(`${k}: ${v}`);
  return `---\n${out.join('\n')}\n---\n${md.slice(m[0].length)}`;
}
