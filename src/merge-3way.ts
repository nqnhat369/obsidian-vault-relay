/**
 * Pure zero-dependency 3-way Markdown line merger using Myers O(ND) diff + sync anchors.
 * Designed for mobile WebView safety: bounded memory/edit distance, CRLF/LF normalization,
 * Excalidraw/Canvas/JSON exclusion, and post-merge YAML frontmatter validation.
 */

const MAX_MERGE_CHARS = 512 * 1024;
const MAX_MERGE_LINES = 15_000;
const MAX_MYERS_EDIT_DIST = 2_000;

export interface DiffHunk {
  baseStart: number;
  baseEnd: number;
  replacement: string[];
}

export type ThreeWayMergeResult =
  | {
      ok: true;
      mergedText: string;
      identicalAfterNormalize: boolean;
    }
  | {
      ok: false;
      reason: "non-markdown" | "overlapping-edit" | "yaml-invalid";
    };

export function isAutoMergeEligiblePath(rawPath: string): boolean {
  const lower = rawPath.trim().toLowerCase();
  if (!lower.endsWith(".md")) return false;
  if (lower.endsWith(".excalidraw.md")) return false;
  return true;
}

export function normalizeLineEndings(text: string): {
  normalized: string;
  eol: "\r\n" | "\n";
} {
  const crlfCount = (text.match(/\r\n/g) || []).length;
  const totalLfCount = (text.match(/\n/g) || []).length;
  const lfOnlyCount = Math.max(0, totalLfCount - crlfCount);
  const eol: "\r\n" | "\n" = crlfCount > lfOnlyCount ? "\r\n" : "\n";
  const normalized = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  return { normalized, eol };
}

function restoreLineEndings(normalized: string, eol: "\r\n" | "\n"): string {
  return eol === "\r\n" ? normalized.replace(/\n/g, "\r\n") : normalized;
}

function extractFrontmatterBlock(normalizedText: string): {
  hasStart: boolean;
  closed: boolean;
  lines: string[];
} {
  if (!normalizedText.startsWith("---\n") && normalizedText !== "---") {
    return { hasStart: false, closed: true, lines: [] };
  }
  const allLines = normalizedText.split("\n");
  for (let i = 1; i < allLines.length; i++) {
    if (allLines[i] === "---" || allLines[i] === "...") {
      return { hasStart: true, closed: true, lines: allLines.slice(1, i) };
    }
  }
  return { hasStart: true, closed: false, lines: allLines.slice(1) };
}

export function hasExcalidrawFrontmatter(text: string): boolean {
  const { normalized } = normalizeLineEndings(text);
  const fm = extractFrontmatterBlock(normalized);
  if (!fm.hasStart) return false;
  return fm.lines.some((line) => /^excalidraw-plugin\s*:/i.test(line));
}

/**
 * Verifies YAML frontmatter structural integrity after a 3-way merge:
 * - Closing `---` delimiter must be intact if frontmatter exists.
 * - Top-level keys must not be duplicated (e.g. both devices adding `tags:`).
 */
export function validateYamlFrontmatter(normalizedText: string): boolean {
  const fm = extractFrontmatterBlock(normalizedText);
  if (!fm.hasStart) return true;
  if (!fm.closed) return false;

  const seenTopKeys = new Set<string>();
  for (const line of fm.lines) {
    if (!line.trim() || line.trim().startsWith("#")) continue;
    // Top-level YAML key starts at column 0 (no leading whitespace or list marker)
    const match = line.match(/^([A-Za-z0-9_.-]+)\s*:/);
    if (match?.[1]) {
      const key = match[1].toLowerCase();
      if (seenTopKeys.has(key)) {
        return false;
      }
      seenTopKeys.add(key);
    }
  }
  return true;
}

function splitPreservingFinalNewline(text: string): string[] {
  if (text.length === 0) return [];
  return text.split("\n");
}

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * Computes minimal edit hunks from `base` to `target` using Myers O(ND) shortest edit script.
 * Returns `null` if edit distance exceeds mobile safety ceiling (`maxEditDist`).
 */
export function computeMyersHunks(
  base: readonly string[],
  target: readonly string[],
  maxEditDist = MAX_MYERS_EDIT_DIST
): DiffHunk[] | null {
  const n = base.length;
  const m = target.length;
  if (n + m > MAX_MERGE_LINES * 2) return null;

  const maxD = Math.min(maxEditDist, n + m);
  const offset = maxD;
  const vSize = 2 * maxD + 1;
  let v = new Int32Array(vSize);
  const trace: Int32Array[] = [];

  let foundD = -1;
  for (let d = 0; d <= maxD; d++) {
    const nextV = new Int32Array(v);
    for (let k = -d; k <= d; k += 2) {
      const idx = k + offset;
      let x: number;
      if (k === -d || (k !== d && v[idx - 1] < v[idx + 1])) {
        x = v[idx + 1]; // insertion from target
      } else {
        x = v[idx - 1] + 1; // deletion from base
      }
      let y = x - k;
      while (x < n && y < m && base[x] === target[y]) {
        x++;
        y++;
      }
      nextV[idx] = x;
      if (x >= n && y >= m) {
        trace.push(nextV);
        foundD = d;
        break;
      }
    }
    if (foundD !== -1) break;
    trace.push(nextV);
    v = nextV;
  }

  if (foundD === -1) return null;

  // Backtrack edit operations from (n, m) to (0, 0)
  type Op = { kind: "eq" | "del" | "ins"; baseIdx: number; targetIdx: number };
  const opsReversed: Op[] = [];
  let x = n;
  let y = m;

  for (let d = foundD; d > 0; d--) {
    const prevV = trace[d - 1];
    const k = x - y;
    const idx = k + offset;

    let prevK: number;
    if (k === -d || (k !== d && prevV[idx - 1] < prevV[idx + 1])) {
      prevK = k + 1;
    } else {
      prevK = k - 1;
    }

    const prevX = prevV[prevK + offset];
    const prevY = prevX - prevK;

    while (x > prevX && y > prevY) {
      x--;
      y--;
      opsReversed.push({ kind: "eq", baseIdx: x, targetIdx: y });
    }

    if (x === prevX) {
      y--;
      opsReversed.push({ kind: "ins", baseIdx: x, targetIdx: y });
    } else {
      x--;
      opsReversed.push({ kind: "del", baseIdx: x, targetIdx: y });
    }
  }

  while (x > 0 && y > 0) {
    x--;
    y--;
    opsReversed.push({ kind: "eq", baseIdx: x, targetIdx: y });
  }

  opsReversed.reverse();

  // Coalesce contiguous del/ins operations into base-indexed hunks
  const hunks: DiffHunk[] = [];
  let cur: DiffHunk | null = null;
  for (const op of opsReversed) {
    if (op.kind === "eq") {
      if (cur) {
        hunks.push(cur);
        cur = null;
      }
      continue;
    }
    if (!cur) {
      cur = { baseStart: op.baseIdx, baseEnd: op.baseIdx, replacement: [] };
    }
    if (op.kind === "del") {
      cur.baseEnd = op.baseIdx + 1;
    } else {
      cur.replacement.push(target[op.targetIdx]);
    }
  }
  if (cur) {
    hunks.push(cur);
  }
  return hunks;
}

function hunksConflict(a: DiffHunk, b: DiffHunk): boolean {
  // Identical change at the exact same anchor never conflicts (deduplicated)
  if (
    a.baseStart === b.baseStart &&
    a.baseEnd === b.baseEnd &&
    sameStringArray(a.replacement, b.replacement)
  ) {
    return false;
  }
  // Two different pure insertions at the exact same line anchor conflict
  if (a.baseStart === a.baseEnd && b.baseStart === b.baseEnd) {
    return a.baseStart === b.baseStart;
  }
  // Pure insertion strictly inside or at the boundary of a replaced/deleted range conflicts
  if (a.baseStart === a.baseEnd) {
    return a.baseStart >= b.baseStart && a.baseStart <= b.baseEnd;
  }
  if (b.baseStart === b.baseEnd) {
    return b.baseStart >= a.baseStart && b.baseStart <= a.baseEnd;
  }
  // Two non-empty ranges overlap iff startA < endB && startB < endA
  return a.baseStart < b.baseEnd && b.baseStart < a.baseEnd;
}

/**
 * Performs a safe 3-way line merge for standard Markdown notes.
 * Falls back cleanly to Tier 3 conflict handling whenever edits overlap, exceed mobile bounds,
 * touch Excalidraw/non-Markdown files, or produce broken/duplicate YAML frontmatter.
 */
export function threeWayMergeMarkdown(params: {
  path: string;
  baseText: string;
  localText: string;
  remoteText: string;
}): ThreeWayMergeResult {
  if (!isAutoMergeEligiblePath(params.path)) {
    return { ok: false, reason: "non-markdown" };
  }

  if (
    params.baseText.length > MAX_MERGE_CHARS ||
    params.localText.length > MAX_MERGE_CHARS ||
    params.remoteText.length > MAX_MERGE_CHARS
  ) {
    return { ok: false, reason: "overlapping-edit" };
  }

  if (
    hasExcalidrawFrontmatter(params.baseText) ||
    hasExcalidrawFrontmatter(params.localText) ||
    hasExcalidrawFrontmatter(params.remoteText)
  ) {
    return { ok: false, reason: "non-markdown" };
  }

  const baseNorm = normalizeLineEndings(params.baseText);
  const localNorm = normalizeLineEndings(params.localText);
  const remoteNorm = normalizeLineEndings(params.remoteText);

  if (localNorm.normalized === remoteNorm.normalized) {
    return {
      ok: true,
      mergedText: restoreLineEndings(localNorm.normalized, localNorm.eol),
      identicalAfterNormalize: true
    };
  }

  if (baseNorm.normalized === localNorm.normalized) {
    return {
      ok: true,
      mergedText: restoreLineEndings(remoteNorm.normalized, localNorm.eol),
      identicalAfterNormalize: false
    };
  }

  if (baseNorm.normalized === remoteNorm.normalized) {
    return {
      ok: true,
      mergedText: restoreLineEndings(localNorm.normalized, localNorm.eol),
      identicalAfterNormalize: false
    };
  }

  const baseLines = splitPreservingFinalNewline(baseNorm.normalized);
  const localLines = splitPreservingFinalNewline(localNorm.normalized);
  const remoteLines = splitPreservingFinalNewline(remoteNorm.normalized);

  if (
    baseLines.length > MAX_MERGE_LINES ||
    localLines.length > MAX_MERGE_LINES ||
    remoteLines.length > MAX_MERGE_LINES
  ) {
    return { ok: false, reason: "overlapping-edit" };
  }

  const localHunks = computeMyersHunks(baseLines, localLines);
  const remoteHunks = computeMyersHunks(baseLines, remoteLines);
  if (localHunks === null || remoteHunks === null) {
    return { ok: false, reason: "overlapping-edit" };
  }

  const mergedLines: string[] = [];
  let cursor = 0;
  let li = 0;
  let ri = 0;

  while (li < localHunks.length || ri < remoteHunks.length) {
    const lh = li < localHunks.length ? localHunks[li] : null;
    const rh = ri < remoteHunks.length ? remoteHunks[ri] : null;

    if (lh && rh) {
      if (hunksConflict(lh, rh)) {
        return { ok: false, reason: "overlapping-edit" };
      }

      // Identical edit on both sides -> apply once and advance both pointers
      if (
        lh.baseStart === rh.baseStart &&
        lh.baseEnd === rh.baseEnd &&
        sameStringArray(lh.replacement, rh.replacement)
      ) {
        while (cursor < lh.baseStart) mergedLines.push(baseLines[cursor++]);
        mergedLines.push(...lh.replacement);
        cursor = lh.baseEnd;
        li++;
        ri++;
        continue;
      }

      // Pick whichever hunk starts earlier (pure insertion at cursor runs before deletion starting at cursor)
      const pickLocal =
        lh.baseStart < rh.baseStart ||
        (lh.baseStart === rh.baseStart && lh.baseEnd < rh.baseEnd);
      const chosen = pickLocal ? lh : rh;
      while (cursor < chosen.baseStart) mergedLines.push(baseLines[cursor++]);
      mergedLines.push(...chosen.replacement);
      cursor = chosen.baseEnd;
      if (pickLocal) li++;
      else ri++;
    } else if (lh) {
      while (cursor < lh.baseStart) mergedLines.push(baseLines[cursor++]);
      mergedLines.push(...lh.replacement);
      cursor = lh.baseEnd;
      li++;
    } else if (rh) {
      while (cursor < rh.baseStart) mergedLines.push(baseLines[cursor++]);
      mergedLines.push(...rh.replacement);
      cursor = rh.baseEnd;
      ri++;
    }
  }

  while (cursor < baseLines.length) {
    mergedLines.push(baseLines[cursor++]);
  }

  const mergedNormalized = mergedLines.join("\n");
  if (!validateYamlFrontmatter(mergedNormalized)) {
    return { ok: false, reason: "yaml-invalid" };
  }

  return {
    ok: true,
    mergedText: restoreLineEndings(mergedNormalized, localNorm.eol),
    identicalAfterNormalize: false
  };
}
