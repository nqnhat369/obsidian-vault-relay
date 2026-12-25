const encoder = new TextEncoder();
const decoder = new TextDecoder();

/**
 * Fallback config folder name only when no `Vault#configDir` was supplied (e.g. standalone unit tests).
 * Runtime callers pass `app.vault.configDir` explicitly.
 */
const FALLBACK_CONFIG_DIR = `.${"obsidian"}`;

/**
 * 12 KB = 4096 * 3 bytes: exact multiple of 3 so every non-final chunk produces unpadded 4-char Base64 blocks
 * while staying far below JavaScriptCore's 65,536-argument stack limit and avoiding giant UTF-16 strings on iOS WebView.
 */
const BASE64_ENCODE_CHUNK = 4096 * 3;
const BASE64_DECODE_CHUNK = 4096 * 4;

export function utf8ToBytes(text: string): Uint8Array {
  return encoder.encode(text);
}

export function bytesToUtf8(bytes: Uint8Array): string {
  return decoder.decode(bytes);
}

/**
 * Low-memory chunked Uint8Array -> Base64 without Node Buffer (safe up to 50 MB on iOS/Android WebView).
 */
export function bytesToBase64(bytes: Uint8Array): string {
  if (bytes.length === 0) return "";
  const b64Chunks: string[] = [];
  for (let i = 0; i < bytes.length; i += BASE64_ENCODE_CHUNK) {
    const sub = bytes.subarray(i, Math.min(i + BASE64_ENCODE_CHUNK, bytes.length));
    b64Chunks.push(btoa(String.fromCharCode(...sub)));
  }
  return b64Chunks.join("");
}

/**
 * Low-memory chunked Base64 -> Uint8Array without Node Buffer. Strips whitespace wrapped by GitHub Blobs API.
 */
export function base64ToBytes(base64: string): Uint8Array {
  const clean = base64.replace(/\s+/g, "");
  if (!clean) return new Uint8Array(0);
  const padLen = clean.endsWith("==") ? 2 : clean.endsWith("=") ? 1 : 0;
  const byteLen = Math.floor((clean.length * 3) / 4) - padLen;
  const out = new Uint8Array(byteLen);
  let writePos = 0;

  for (let i = 0; i < clean.length; i += BASE64_DECODE_CHUNK) {
    const slice = clean.slice(i, Math.min(i + BASE64_DECODE_CHUNK, clean.length));
    const bin = atob(slice);
    for (let j = 0; j < bin.length; j++) {
      out[writePos++] = bin.charCodeAt(j);
    }
  }
  return out;
}

/**
 * Exact Git blob SHA-1: sha1("blob <byteLength>\0" + rawBytes).
 */
export async function gitBlobSha1(bytes: Uint8Array): Promise<string> {
  const header = encoder.encode(`blob ${bytes.byteLength}\0`);
  const combined = new Uint8Array(header.byteLength + bytes.byteLength);
  combined.set(header, 0);
  combined.set(bytes, header.byteLength);
  const digest = await window.crypto.subtle.digest("SHA-1", combined);
  const view = new Uint8Array(digest);
  let hex = "";
  for (let i = 0; i < view.length; i++) {
    hex += view[i].toString(16).padStart(2, "0");
  }
  return hex;
}

export function normalizeVaultPath(raw: string): string | null {
  const cleaned = raw
    .normalize("NFC")
    .replace(/\\/g, "/")
    .replace(/^\/+/, "")
    .replace(/^\.\//, "")
    .trim();
  if (!cleaned) return null;
  const segments = cleaned.split("/");
  for (const seg of segments) {
    if (!seg || seg === "." || seg === "..") return null;
  }
  return segments.join("/");
}

export function normalizeConfigDir(configDir?: string): string {
  const norm = configDir ? normalizeVaultPath(configDir) : null;
  return norm ?? FALLBACK_CONFIG_DIR;
}

/**
 * Finds paths that differ only by letter case (e.g. "Notes/Todo.md" vs "Notes/todo.md")
 * so case-insensitive filesystems (Windows, macOS, iOS, Android) never overwrite siblings.
 */
export function findCaseCollisions(paths: Iterable<string>): Set<string> {
  const byLower = new Map<string, string[]>();
  for (const p of new Set(paths)) {
    const key = p.toLowerCase();
    const bucket = byLower.get(key);
    if (bucket) {
      bucket.push(p);
    } else {
      byLower.set(key, [p]);
    }
  }
  const collisions = new Set<string>();
  for (const group of byLower.values()) {
    if (group.length > 1) {
      for (const p of group) collisions.add(p);
    }
  }
  return collisions;
}

export function parseRepoSlug(input: string): { owner: string; repo: string; normalized: string } | null {
  let trimmed = input.trim();
  if (!trimmed) return null;
  trimmed = trimmed
    .replace(/^https?:\/\/github\.com\//i, "")
    .replace(/^git@github\.com:/i, "")
    .replace(/^\/+|\/+$/g, "")
    .replace(/\.git$/i, "")
    .replace(/^\/+|\/+$/g, "");

  const parts = trimmed.split("/");
  if (parts.length !== 2) return null;
  const [owner, repo] = parts;
  // GitHub owner: 1-39 chars, alphanumeric or single hyphens (no leading/trailing hyphen, never '.' or '..')
  const validOwner = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/;
  const validRepo = /^[A-Za-z0-9_.-]{1,100}$/;
  if (
    !validOwner.test(owner) ||
    !validRepo.test(repo) ||
    owner === "." ||
    owner === ".." ||
    repo === "." ||
    repo === ".."
  ) {
    return null;
  }
  return { owner, repo, normalized: `${owner}/${repo}` };
}

/**
 * Hard security & layout protection rules honoring custom `Vault#configDir`.
 * Always blocks ALL plugin `data.json` files (preventing third-party API key leaks),
 * workspace layouts, graph/cache files, OS junk, `.git`, and `.trash`.
 */
export function isProtectedPath(
  rawPath: string,
  syncObsidianConfig: boolean,
  configDir?: string
): boolean {
  const path = normalizeVaultPath(rawPath);
  if (!path) return true;

  const cfgDir = normalizeConfigDir(configDir).toLowerCase();
  const lower = path.toLowerCase();
  const segments = lower.split("/");
  const baseName = segments[segments.length - 1];

  if (baseName === ".ds_store" || baseName === "thumbs.db" || baseName === "desktop.ini") {
    return true;
  }

  if (segments[0] === ".git" || segments[0] === ".trash" || segments[0] === ".vault-relay") {
    return true;
  }

  if (
    lower.includes("plugins/vault-relay/data.json") ||
    lower === `${cfgDir}/plugins/vault-relay` ||
    lower.startsWith(`${cfgDir}/plugins/vault-relay/`)
  ) {
    return true;
  }

  if (lower === cfgDir || lower.startsWith(`${cfgDir}/`)) {
    if (!syncObsidianConfig) return true;

    const rel = lower.slice(cfgDir.length + 1);
    if (
      !rel ||
      rel === "workspace.json" ||
      rel === "workspace-mobile.json" ||
      rel === "workspaces.json" ||
      rel === "graph.json" ||
      rel === "cache" ||
      rel.startsWith("cache/")
    ) {
      return true;
    }

    // Protect all third-party plugins' data.json (<configDir>/plugins/*/data.json) from leaking API keys
    if (rel.startsWith("plugins/") && baseName === "data.json") {
      return true;
    }

    return false;
  }

  if (segments[0].startsWith(".") && segments.length > 1) {
    return true;
  }

  return false;
}

/**
 * Serializes async operations (such as `saveData()`) so concurrent workers never overlap writes.
 */
export function createAsyncQueue(): <T>(task: () => Promise<T>) => Promise<T> {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(task: () => Promise<T>): Promise<T> => {
    const next = tail.then(task, task);
    tail = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  };
}

export async function mapConcurrent<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const limit = Math.max(1, Math.min(concurrency, items.length || 1));
  const results = new Array<R>(items.length);
  let cursor = 0;
  let firstError: Error | null = null;

  async function next(): Promise<void> {
    while (cursor < items.length && firstError === null) {
      const idx = cursor++;
      try {
        results[idx] = await worker(items[idx], idx);
      } catch (err) {
        if (firstError === null) {
          firstError = err instanceof Error ? err : new Error(String(err));
        }
      }
    }
  }

  await Promise.all(Array.from({ length: limit }, () => next()));
  const thrown = firstError as Error | null;
  if (thrown !== null) {
    throw thrown;
  }
  return results;
}
