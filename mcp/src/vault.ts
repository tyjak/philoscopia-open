// Read-only access to the user's Obsidian vault (markdown notes): list,
// search and read, with wikilink context. Local only, never writes: the
// carnet stays the place where the user's own material is recorded.

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, extname, join, resolve, sep } from "node:path";
import { homedir } from "node:os";

export interface VaultNoteLine {
  path: string;
  title: string;
  bytes: number;
  modified: string;
}

const SKIP_HIDDEN = true;

/** Resolve the vault root from --vault, $PHILOSCOPIA_VAULT, then
 * $OBSIDIAN_VAULT_PATH (the convention of the vault tooling). Null when none
 * is configured — the vault tools then answer with an actionable error. */
export function resolveVaultDir(cliValue?: string): string | null {
  const raw = (cliValue ?? process.env.PHILOSCOPIA_VAULT ?? process.env.OBSIDIAN_VAULT_PATH ?? "").trim();
  if (!raw) return null;
  const expanded = raw.startsWith("~/") ? join(homedir(), raw.slice(2)) : raw;
  return resolve(expanded);
}

const fold = (s: string) =>
  s
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[\u2018\u2019\u201A\u201B\u2032]/g, "'")
    .replace(/[\u201C\u201D\u201E\u2033]/g, '"')
    .replace(/[\u2013\u2014]/g, "-")
    .toLowerCase();

const stripMd = (p: string) => p.replace(/\.md$/i, "");

/** Parse a leading YAML frontmatter block with cheap key/value reading (no
 * YAML dependency): scalars, inline [a, b] lists, quoted strings. Keys whose
 * shape it cannot read are kept as raw text. */
function parseFrontmatter(lines: string[]): { data: Record<string, unknown> | null; bodyStart: number } {
  if (lines.length === 0 || lines[0].trim() !== "---") return { data: null, bodyStart: 0 };
  let end = -1;
  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i].trim() === "---") {
      end = i;
      break;
    }
  }
  if (end === -1) return { data: null, bodyStart: 0 };
  const data: Record<string, unknown> = {};
  let current: string | null = null;
  for (let i = 1; i < end; i += 1) {
    const line = lines[i];
    const kv = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
    if (kv) {
      const key = kv[1];
      current = key;
      const raw = kv[2].trim();
      if (raw === "") data[key] = "";
      else if (/^\[.*\]$/.test(raw)) {
        data[key] = raw
          .slice(1, -1)
          .split(",")
          .map((v) => v.trim().replace(/^["']|["']$/g, ""))
          .filter(Boolean);
      } else data[key] = raw.replace(/^["']|["']$/g, "");
    } else if (current && /^\s*-\s+/.test(line)) {
      const list = Array.isArray(data[current]) ? (data[current] as unknown[]) : [];
      list.push(line.replace(/^\s*-\s+/, "").trim().replace(/^["']|["']$/g, ""));
      data[current] = list;
    }
  }
  return { data, bodyStart: end + 1 };
}

/** Wikilink targets in a markdown body: [[Target]], [[Target|alias]],
 * [[Target#heading]], ![[Target]] (embeds). Attachments are kept as-is. */
function wikilinkTargets(text: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const re = /!?\[\[([^\]|#^]+)(?:[|#^][^\]]*)?\]\]/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    const target = match[1].trim().replace(/\\/g, "/");
    if (!target || seen.has(target)) continue;
    seen.add(target);
    out.push(target);
  }
  return out;
}

export class Vault {
  readonly root: string | null;

  constructor(root: string | null) {
    this.root = root;
  }

  get configured(): boolean {
    return Boolean(this.root);
  }

  get available(): boolean {
    return Boolean(this.root && existsSync(this.root));
  }

  private requireRoot(): string {
    if (!this.root) {
      throw new Error(
        "No Obsidian vault configured: pass --vault <dir>, or set PHILOSCOPIA_VAULT / OBSIDIAN_VAULT_PATH in the environment.",
      );
    }
    if (!existsSync(this.root)) throw new Error(`Configured vault does not exist: ${this.root}`);
    return this.root;
  }

  /** Resolve a vault-relative path, refusing anything that escapes the root. */
  private abs(rel: string): string {
    const root = this.requireRoot();
    const clean = rel.replace(/\\/g, "/").replace(/^\.?\//, "");
    const full = resolve(root, clean);
    if (full !== root && !full.startsWith(root + sep)) {
      throw new Error(`Path escapes the vault: ${rel}`);
    }
    return full;
  }

  private relOf(full: string): string {
    const root = this.requireRoot();
    return full.slice(root.length).replace(/^[\\/]/, "").replace(/\\/g, "/");
  }

  /** All markdown notes under `folder` (vault-relative, "" = whole vault). */
  private notes(folder = ""): string[] {
    const base = this.abs(folder);
    if (!existsSync(base)) {
      throw new Error(`Folder not found in the vault: "${folder}". Call vault_list with no folder for the folder map.`);
    }
    if (!statSync(base).isDirectory()) throw new Error(`Not a folder: "${folder}".`);
    const out: string[] = [];
    const walk = (dir: string) => {
      let entries;
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (SKIP_HIDDEN && entry.name.startsWith(".")) continue;
        const full = join(dir, entry.name);
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) walk(full);
        else if (entry.isFile() && extname(entry.name).toLowerCase() === ".md") out.push(this.relOf(full));
      }
    };
    walk(base);
    out.sort((a, b) => fold(a).localeCompare(fold(b)));
    return out;
  }

  private meta(absPath: string, rel: string): VaultNoteLine {
    const st = statSync(absPath);
    return {
      path: rel,
      title: stripMd(basename(rel)),
      bytes: st.size,
      modified: new Date(st.mtimeMs).toISOString().slice(0, 10),
    };
  }

  /* ── vault_list ────────────────────────────────────────────────────── */

  list(folder?: string, recursive = false, limit = 100): unknown {
    const root = this.requireRoot();
    if (folder === undefined || folder.trim() === "") {
      // Folder map: top-level folders with their note counts.
      const entries = readdirSync(root, { withFileTypes: true })
        .filter((e) => e.isDirectory() && !(SKIP_HIDDEN && e.name.startsWith(".")))
        .map((e) => e.name)
        .sort((a, b) => a.localeCompare(b));
      const folders = entries.map((name) => ({
        folder: name,
        notes: this.notes(name).length,
      }));
      const topNotes = this.notes("")
        .filter((p) => !p.includes("/")).length;
      const total = this.notes("").length;
      return {
        vault: root,
        notes: total,
        folders,
        topLevelNotes: topNotes,
        note: 'Pass folder (e.g. "00-Inbox/iPhone") to list a folder\'s notes; recursive:true for nested notes; vault_search finds text across the vault.',
      };
    }
    const dirRel = folder.replace(/\\/g, "/").replace(/^\.?\//, "").replace(/\/+$/, "");
    const absDir = this.abs(dirRel);
    if (!existsSync(absDir) || !statSync(absDir).isDirectory()) {
      throw new Error(`Folder not found in the vault: "${folder}". Call vault_list with no folder for the folder map.`);
    }
    const subfolders: string[] = [];
    if (!recursive) {
      for (const entry of readdirSync(absDir, { withFileTypes: true })) {
        if (!entry.isDirectory() || (SKIP_HIDDEN && entry.name.startsWith("."))) continue;
        subfolders.push(`${dirRel}/${entry.name}`.replace(/^\//, ""));
      }
      subfolders.sort((a, b) => a.localeCompare(b));
    }
    const all = this.notes(dirRel);
    const direct = recursive ? all : all.filter((p) => !p.slice(dirRel.length + 1).includes("/"));
    const kept = direct.slice(0, limit);
    return {
      vault: root,
      folder: dirRel,
      total: direct.length,
      returned: kept.length,
      ...(subfolders.length > 0 ? { subfolders } : {}),
      ...(direct.length > kept.length ? { note: `Showing ${kept.length} of ${direct.length}; raise limit or narrow the folder.` } : {}),
      notes: kept.map((p) => this.meta(this.abs(p), p)),
    };
  }

  /* ── vault_search ──────────────────────────────────────────────────── */

  search(query: string, folder?: string, limit = 20): unknown {
    this.requireRoot();
    const needle = fold(query.trim());
    if (needle.length < 2) throw new Error("Query must be at least 2 characters.");
    const files = this.notes(folder ?? "");
    const hits: { path: string; line: number | null; heading?: string; snippet: string }[] = [];
    let titleHits = 0;
    let matchedFiles = 0;
    outer: for (const rel of files) {
      const text = readFileSync(this.abs(rel), "utf8");
      const lines = text.split(/\r?\n/);
      const title = stripMd(basename(rel));
      let heading: string | undefined;
      let fileHits = 0;
      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i];
        const h = /^#{1,6}\s+(.*)$/.exec(line.trim());
        if (h) heading = h[1].trim();
        if (fold(line).includes(needle)) {
          if (fileHits === 0) {
            matchedFiles += 1;
            if (fold(title).includes(needle)) titleHits += 1;
          }
          fileHits += 1;
          const folded = fold(line);
          const at = folded.indexOf(needle);
          const from = Math.max(0, at - 80);
          const to = Math.min(line.length, at + needle.length + 120);
          const snippet = `${from > 0 ? "…" : ""}${line.slice(from, to).trim()}${to < line.length ? "…" : ""}`;
          hits.push({
            path: rel,
            line: i + 1,
            ...(heading ? { heading } : {}),
            snippet,
          });
          if (hits.length >= limit) break outer;
          if (fileHits >= 3) break;
        }
      }
    }
    return {
      query,
      ...(folder ? { folder } : {}),
      scanned: files.length,
      matchedNotes: matchedFiles,
      hits,
      ...(hits.length >= limit
        ? { note: `Hit limit (${limit}) reached; narrow with folder or a rarer query.` }
        : {}),
      ...(titleHits > 0 ? { titleMatches: titleHits } : {}),
    };
  }

  /* ── vault_read ────────────────────────────────────────────────────── */

  read(
    pathOrTitle: string,
    opts: { fromLine?: number; lines?: number; links?: boolean } = {},
  ): unknown {
    this.requireRoot();
    const wanted = pathOrTitle.replace(/\\/g, "/").replace(/^\.?\//, "").trim();
    let rel: string | null = null;

    // 1. Exact relative path (with or without .md).
    for (const candidate of [wanted, `${wanted}.md`]) {
      try {
        const abs = this.abs(candidate);
        if (existsSync(abs) && statSync(abs).isFile()) {
          rel = this.relOf(abs);
          break;
        }
      } catch {
        // escapes the vault: let resolution by title report or fail below
      }
    }
    // 2. Resolve by title / basename when the path is not given.
    if (!rel) {
      const needle = fold(stripMd(wanted));
      const matches = this.notes("").filter((p) => {
        const title = fold(stripMd(basename(p)));
        return title === needle || fold(stripMd(p)) === needle;
      });
      if (matches.length === 1) rel = matches[0];
      else if (matches.length > 1) {
        throw new Error(
          `Several notes share the title "${pathOrTitle}": ${matches.join(", ")}. Call vault_read with the full path.`,
        );
      }
    }
    if (!rel) {
      throw new Error(
        `Note not found: "${pathOrTitle}". Use vault_list or vault_search to locate it (pass a vault-relative path, or an unambiguous note title).`,
      );
    }

    const absPath = this.abs(rel);
    const text = readFileSync(absPath, "utf8");
    const lines = text.split(/\r?\n/);
    const totalLines = lines.length;
    const { data: frontmatter, bodyStart } = parseFrontmatter(lines);
    const body = lines.slice(bodyStart).join("\n");

    const fromLine = Math.max(1, Math.floor(opts.fromLine ?? 1));
    const asked = Math.max(1, Math.floor(opts.lines ?? 200));
    const maxLines = Math.min(asked, 400);
    const startIdx = Math.min(fromLine - 1, totalLines);
    let slice = lines.slice(startIdx, startIdx + maxLines);
    // Char budget: never return more than ~24k chars in one read.
    const MAX_CHARS = 24000;
    let consumed = 0;
    let cut = slice.length;
    for (let i = 0; i < slice.length; i += 1) {
      if (consumed + slice[i].length + 1 > MAX_CHARS && i > 0) {
        cut = i;
        break;
      }
      consumed += slice[i].length + 1;
    }
    slice = slice.slice(0, cut);
    const endLine = startIdx + slice.length;
    const truncated = endLine < totalLines;
    const meta = this.meta(absPath, rel);

    const headings: string[] = [];
    for (let i = bodyStart; i < lines.length && headings.length < 40; i += 1) {
      const h = /^(#{1,6})\s+(.*)$/.exec(lines[i].trim());
      if (h) headings.push(`${h[1].length <= 2 ? "" : "  "}${h[2].trim()}`);
    }

    const links = opts.links !== false;
    let linksOut: { wikilinks?: string[]; backlinks?: { path: string; line: number }[] } = {};
    if (links) {
      const wikilinks = wikilinkTargets(body);
      const selfTitle = fold(stripMd(basename(rel)));
      const selfPath = fold(stripMd(rel));
      const backlinks: { path: string; line: number }[] = [];
      for (const other of this.notes("")) {
        if (other === rel) continue;
        const otherText = readFileSync(this.abs(other), "utf8");
        if (!otherText.includes("[[")) continue;
        const otherLines = otherText.split(/\r?\n/);
        for (const target of wikilinkTargets(otherText)) {
          const t = fold(stripMd(target));
          if (t === selfTitle || t === selfPath || t.endsWith(`/${selfTitle}`)) {
            const idx = otherLines.findIndex((l) => l.includes(`[[${target}`));
            backlinks.push({ path: other, line: (idx >= 0 ? idx : 0) + 1 });
            break;
          }
        }
        if (backlinks.length >= 25) break;
      }
      linksOut = { wikilinks, backlinks };
    }

    return {
      ...meta,
      totalLines,
      fromLine: startIdx + 1,
      toLine: endLine,
      ...(truncated ? { truncated: true, nextFromLine: endLine + 1 } : {}),
      ...(frontmatter ? { frontmatter } : {}),
      ...(headings.length > 0 ? { headings } : {}),
      ...linksOut,
      content: slice.join("\n"),
    };
  }
}
