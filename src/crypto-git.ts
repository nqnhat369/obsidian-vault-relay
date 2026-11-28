const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function utf8ToBytes(text: string): Uint8Array {
  return encoder.encode(text);
}

export function bytesToUtf8(bytes: Uint8Array): string {
  return decoder.decode(bytes);
}

/**
 * Pure chunked Uint8Array -> Base64 without Node Buffer (safe on Android WebView up to 25 MB+).
 */
export function bytesToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i++) {
    const end = Math.min(i + chunkSize, bytes.length);
    const sub = bytes.subarray(i, end);
    let binary = "";
    for (let j = 0; j < sub.length; j++) {
      binary += String.fromCharCode(sub[j]);
    }
    parts.push(binary);
    i = end - 1;
  }
  return btoa(parts.join(""));
}

/**
 * Pure Base64 -> Uint8Array without Node Buffer. Strips newlines wrapped by GitHub Blobs API.
 */
export function base64ToBytes(base64: string): Uint8Array {
  const clean = base64.replace(/\s+/g, "");
  const binary = atob(clean);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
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
  const digest = await globalThis.crypto.subtle.digest("SHA-1", combined);
  const view = new Uint8Array(digest);
  let hex = "";
  for (let i = 0; i < view.length; i++) {
    hex += view[i].toString(16).padStart(2, "0");
  }
  return hex;
}

export function normalizeVaultPath(raw: string): string | null {
  const cleaned = raw.replace(/\\/g, "/").replace(/^\/+/, "").replace(/^\.\//, "").trim();
  if (!cleaned) return null;
  const segments = cleaned.split("/");
  for (const seg of segments) {
    if (!seg || seg === "." || seg === "..") return null;
  }
  return segments.join("/");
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
  const validPart = /^[A-Za-z0-9_.-]+$/;
  if (!validPart.test(owner) || !validPart.test(repo) || repo === "." || repo === "..") {
    return null;
  }
  return { owner, repo, normalized: `${owner}/${repo}` };
}

/**
 * Hard security & layout protection rules.
 * Always blocks plugin data.json, workspace*.json, OS junk, .git, and .trash.
 */
export function isProtectedPath(rawPath: string, syncObsidianConfig: boolean): boolean {
  const path = normalizeVaultPath(rawPath);
  if (!path) return true;

  const lower = path.toLowerCase();
  const segments = lower.split("/");
  const baseName = segments[segments.length - 1];

  if (baseName === ".ds_store" || baseName === "thumbs.db" || baseName === "desktop.ini") {
    return true;
  }

  if (segments[0] === ".git" || segments[0] === ".trash") {
    return true;
  }

  if (lower.includes("plugins/vault-relay/data.json") || lower === ".obsidian/plugins/vault-relay") {
    return true;
  }

  if (segments[0] === ".obsidian") {
    if (!syncObsidianConfig) return true;
    if (
      lower === ".obsidian/workspace.json" ||
      lower === ".obsidian/workspace-mobile.json" ||
      lower === ".obsidian/workspaces.json" ||
      lower === ".obsidian/graph.json" ||
      lower.startsWith(".obsidian/cache/")
    ) {
      return true;
    }
    return false;
  }

  if (segments[0].startsWith(".") && segments.length > 1) {
    return true;
  }

  return false;
}

export async function mapConcurrent<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const limit = Math.max(1, Math.min(concurrency, items.length || 1));
  const results = new Array<R>(items.length);
  let cursor = 0;
  let firstError: unknown = null;

  async function next(): Promise<void> {
    while (cursor < items.length && firstError === null) {
      const idx = cursor++;
      try {
        results[idx] = await worker(items[idx], idx);
      } catch (err) {
        if (firstError === null) {
          firstError = err;
        }
      }
    }
  }

  await Promise.all(Array.from({ length: limit }, () => next()));
  if (firstError !== null) {
    throw firstError;
  }
  return results;
}
