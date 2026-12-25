import { base64ToBytes, bytesToBase64, parseRepoSlug } from "./crypto-git.ts";

export interface HttpRequestOptions {
  url: string;
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  headers: Record<string, string>;
  body?: string;
}

export interface HttpResponseResult {
  status: number;
  headers: Record<string, string>;
  text: string;
  json: unknown;
}

export type HttpTransport = (req: HttpRequestOptions) => Promise<HttpResponseResult>;

export type RelayErrorKind =
  | "offline"
  | "auth"
  | "forbidden"
  | "rate-limit"
  | "not-found"
  | "branch-missing"
  | "public-repo-blocked"
  | "untrusted-url"
  | "first-sync-gate"
  | "mass-conflict-gate"
  | "mass-delete-gate"
  | "stale-blob"
  | "non-fast-forward"
  | "tree-truncated"
  | "api";

export class VaultRelayError extends Error {
  readonly kind: RelayErrorKind;
  readonly status?: number;

  constructor(kind: RelayErrorKind, message: string, status?: number) {
    super(message);
    this.name = "VaultRelayError";
    this.kind = kind;
    this.status = status;
  }
}

export interface RepoAccessReport {
  fullName: string;
  isPrivate: boolean;
  defaultBranch: string;
  canPush: boolean;
  rateRemaining: number | null;
  rateLimit: number | null;
}

export interface RemoteTreeSnapshot {
  isEmptyRepo: boolean;
  isPrivate: boolean;
  resolvedBranch: string;
  headCommitSha: string | null;
  baseTreeSha: string | null;
  files: Map<string, string>;
}

export interface GitHubRelayClientConfig {
  owner: string;
  repo: string;
  branch: string;
  customBranchLocked?: boolean;
  pat: string;
  transport: HttpTransport;
  onRateLimitWait?: (waitSec: number) => void;
  sleepFn?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => window.setTimeout(resolve, ms));

function asRecord(val: unknown): Record<string, unknown> {
  return typeof val === "object" && val !== null && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : {};
}

function getHeaderValue(headers: Record<string, string>, lowerKey: string): string | null {
  for (const [k, v] of Object.entries(headers || {})) {
    if (k.toLowerCase() === lowerKey) return v;
  }
  return null;
}

function hasUnsafePathSegments(pathname: string): boolean {
  if (/%25(?:2e|2f|5c)/i.test(pathname) || /%5c/i.test(pathname) || pathname.includes("\\")) {
    return true;
  }
  const segments = pathname.split("/");
  for (let i = 1; i < segments.length; i++) {
    const seg = segments[i];
    if (seg === "." || seg === "..") {
      return true;
    }
    let decoded: string;
    try {
      decoded = decodeURIComponent(seg);
    } catch {
      return true;
    }
    if (
      decoded === "." ||
      decoded === ".." ||
      decoded.includes("/") ||
      decoded.includes("\\")
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Hard Outbound Firewall: guarantees that credentials can NEVER be transmitted
 * anywhere outside https://api.github.com/repos/<owner>/<repo>.
 */
export function assertPinnedRepoUrl(rawUrl: string, owner: string, repo: string): void {
  const validSlug = parseRepoSlug(`${owner}/${repo}`);
  if (!validSlug) {
    throw new VaultRelayError("untrusted-url", "Invalid repository target.");
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new VaultRelayError("untrusted-url", "Blocked malformed outbound URL.");
  }

  const expectedPrefix = `/repos/${encodeURIComponent(validSlug.owner)}/${encodeURIComponent(validSlug.repo)}`;
  const pathOk =
    (parsed.pathname === expectedPrefix || parsed.pathname.startsWith(`${expectedPrefix}/`)) &&
    !hasUnsafePathSegments(parsed.pathname) &&
    !/%2f/i.test(parsed.pathname.slice(0, expectedPrefix.length));

  if (
    parsed.protocol !== "https:" ||
    parsed.hostname !== "api.github.com" ||
    parsed.port !== "" ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.hash !== "" ||
    !pathOk
  ) {
    throw new VaultRelayError(
      "untrusted-url",
      `Zero-Trust Firewall blocked outbound request outside ${expectedPrefix}`
    );
  }
}

let cacheBustSeq = 0;

export function withFreshGetUrl(url: string): string {
  if (/\/git\/(?:blobs|commits|trees)\/[0-9a-f]{40}(?:\?|$)/i.test(url)) {
    return url;
  }
  const sep = url.includes("?") ? "&" : "?";
  cacheBustSeq = (cacheBustSeq + 1) % 1_000_000;
  return `${url}${sep}_t=${Date.now()}_${cacheBustSeq}`;
}

export class GitHubRelayClient {
  readonly owner: string;
  readonly repo: string;
  branch: string;
  readonly customBranchLocked: boolean;
  private readonly pat: string;
  private readonly transport: HttpTransport;
  onRateLimitWait?: (waitSec: number) => void;
  private readonly sleepFn: (ms: number) => Promise<void>;

  constructor(cfg: GitHubRelayClientConfig) {
    const slug = parseRepoSlug(`${cfg.owner}/${cfg.repo}`);
    if (!slug) {
      throw new VaultRelayError("not-found", "Enter a valid owner/repo repository slug.");
    }
    this.owner = slug.owner;
    this.repo = slug.repo;
    this.branch = cfg.branch.trim() || "main";
    this.customBranchLocked = Boolean(cfg.customBranchLocked);
    this.pat = cfg.pat.trim();
    this.transport = cfg.transport;
    this.onRateLimitWait = cfg.onRateLimitWait;
    this.sleepFn = cfg.sleepFn ?? defaultSleep;
  }

  private get repoBase(): string {
    return `https://api.github.com/repos/${encodeURIComponent(this.owner)}/${encodeURIComponent(this.repo)}`;
  }

  private isIdempotentForTransientRetry(method: HttpRequestOptions["method"], url: string): boolean {
    return method === "GET" || url.endsWith("/git/blobs") || url.endsWith("/git/trees");
  }

  private async request(
    method: HttpRequestOptions["method"],
    url: string,
    bodyObj?: unknown
  ): Promise<HttpResponseResult> {
    assertPinnedRepoUrl(url, this.owner, this.repo);

    let rateRetries = 0;
    let serverErrorRetries = 0;

    while (true) {
      const targetUrl = method === "GET" ? withFreshGetUrl(url) : url;
      assertPinnedRepoUrl(targetUrl, this.owner, this.repo);

      const reqHeaders: Record<string, string> = {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${this.pat}`,
        "X-GitHub-Api-Version": "2022-11-28"
      };
      if (method === "GET") {
        reqHeaders["Cache-Control"] = "no-cache";
        reqHeaders["Pragma"] = "no-cache";
      } else {
        reqHeaders["Content-Type"] = "application/json";
      }

      let res: HttpResponseResult;
      try {
        res = await this.transport({
          url: targetUrl,
          method,
          headers: reqHeaders,
          body: bodyObj !== undefined ? JSON.stringify(bodyObj) : undefined
        });
      } catch (err) {
        if (err instanceof VaultRelayError && err.kind === "untrusted-url") {
          throw err;
        }
        throw new VaultRelayError(
          "offline",
          "Connection paused (progress saved) — tap Sync now to resume"
        );
      }

      if (res.status === 401) {
        throw new VaultRelayError("auth", "Invalid or revoked single-repo token", 401);
      }

      if (
        (res.status === 500 || res.status === 502 || res.status === 503 || res.status === 504) &&
        serverErrorRetries < 2 &&
        this.isIdempotentForTransientRetry(method, url)
      ) {
        serverErrorRetries++;
        await this.sleepFn(1000 * 2 ** (serverErrorRetries - 1));
        continue;
      }

      const retryAfterRaw = getHeaderValue(res.headers, "retry-after");
      const jsonObj = asRecord(res.json);
      const msgText = typeof jsonObj.message === "string" ? jsonObj.message : res.text || "";
      const isSecondaryRateLimit =
        res.status === 429 ||
        (res.status === 403 &&
          (retryAfterRaw !== null || /secondary rate limit|abuse detection/i.test(msgText)));

      if (isSecondaryRateLimit) {
        if (rateRetries < 2) {
          rateRetries++;
          const parsedSec = retryAfterRaw !== null ? Number(retryAfterRaw) : NaN;
          const waitSec = Math.min(
            30,
            Math.max(1, Number.isFinite(parsedSec) ? parsedSec : 3 * rateRetries)
          );
          this.onRateLimitWait?.(waitSec);
          await this.sleepFn(waitSec * 1000);
          continue;
        }
        throw new VaultRelayError(
          "rate-limit",
          "GitHub burst limit reached — wait a minute and click Sync now (progress saved)",
          res.status
        );
      }

      if (res.status === 403) {
        const remaining = getHeaderValue(res.headers, "x-ratelimit-remaining");
        if (remaining === "0") {
          const resetRaw = getHeaderValue(res.headers, "x-ratelimit-reset");
          const resetEpochSec = resetRaw !== null ? Number(resetRaw) : NaN;
          let waitHint = "try again shortly";
          if (Number.isFinite(resetEpochSec) && resetEpochSec > 0) {
            const waitMin = Math.max(1, Math.ceil((resetEpochSec * 1000 - Date.now()) / 60_000));
            waitHint = `resets in ~${waitMin} min`;
          }
          throw new VaultRelayError("rate-limit", `GitHub hourly limit reached — ${waitHint}`, 403);
        }
        throw new VaultRelayError(
          "forbidden",
          method === "GET"
            ? "Access denied — grant 'Contents: Read and write' for this private repository"
            : "Write access denied (Read-only token) — set 'Contents: Read and write' on GitHub",
          403
        );
      }

      return res;
    }
  }

  async verifyRepoAccess(): Promise<RepoAccessReport> {
    const res = await this.request("GET", this.repoBase);
    if (res.status === 404) {
      throw new VaultRelayError(
        "not-found",
        `Repository '${this.owner}/${this.repo}' not found or token not scoped to it`,
        404
      );
    }
    if (res.status >= 400) {
      throw new VaultRelayError("api", `GitHub HTTP ${res.status}`, res.status);
    }

    const data = asRecord(res.json);
    if (data.private !== true) {
      throw new VaultRelayError(
        "public-repo-blocked",
        `Zero-Trust Lock: '${this.owner}/${this.repo}' is not private. Syncing to public repositories is permanently disabled.`
      );
    }

    const perms = asRecord(data.permissions);
    const rem = getHeaderValue(res.headers, "x-ratelimit-remaining");
    const lim = getHeaderValue(res.headers, "x-ratelimit-limit");

    return {
      fullName: typeof data.full_name === "string" && data.full_name ? data.full_name : `${this.owner}/${this.repo}`,
      isPrivate: true,
      defaultBranch:
        typeof data.default_branch === "string" && data.default_branch ? data.default_branch : "main",
      canPush: "permissions" in data && typeof data.permissions === "object" && data.permissions !== null
        ? Boolean(perms.push)
        : true,
      rateRemaining: rem !== null ? Number(rem) : null,
      rateLimit: lim !== null ? Number(lim) : null
    };
  }

  async fetchRemoteSnapshot(): Promise<RemoteTreeSnapshot> {
    const repoRes = await this.request("GET", this.repoBase);
    if (repoRes.status === 404) {
      throw new VaultRelayError(
        "not-found",
        `Repository '${this.owner}/${this.repo}' not found or token not scoped to it`,
        404
      );
    }
    if (repoRes.status >= 400) {
      throw new VaultRelayError("api", `GitHub HTTP ${repoRes.status}`, repoRes.status);
    }

    const repoInfo = asRecord(repoRes.json);
    if (repoInfo.private !== true) {
      throw new VaultRelayError(
        "public-repo-blocked",
        `Zero-Trust Lock: '${this.owner}/${this.repo}' is not private. Syncing to public repositories is permanently disabled.`
      );
    }

    const defBranch =
      typeof repoInfo.default_branch === "string" && repoInfo.default_branch.trim()
        ? repoInfo.default_branch.trim()
        : "main";
    if (!this.customBranchLocked) {
      this.branch = defBranch;
    }

    const encodedBranch = this.branch.split("/").map(encodeURIComponent).join("/");
    const refRes = await this.request("GET", `${this.repoBase}/git/ref/heads/${encodedBranch}`);

    if (refRes.status === 409) {
      return {
        isEmptyRepo: true,
        isPrivate: true,
        resolvedBranch: this.branch,
        headCommitSha: null,
        baseTreeSha: null,
        files: new Map()
      };
    }

    if (refRes.status === 404) {
      if (this.customBranchLocked && defBranch !== this.branch) {
        throw new VaultRelayError(
          "branch-missing",
          `Branch '${this.branch}' not found (default branch is '${defBranch}')`,
          404
        );
      }
      return {
        isEmptyRepo: true,
        isPrivate: true,
        resolvedBranch: this.branch,
        headCommitSha: null,
        baseTreeSha: null,
        files: new Map()
      };
    }

    if (refRes.status >= 400) {
      throw new VaultRelayError("api", `Could not read branch (HTTP ${refRes.status})`, refRes.status);
    }

    const refObj = asRecord(asRecord(refRes.json).object);
    const headCommitSha = typeof refObj.sha === "string" ? refObj.sha : "";
    if (!headCommitSha) {
      throw new VaultRelayError("api", "Incomplete branch response from GitHub");
    }

    const commitRes = await this.request("GET", `${this.repoBase}/git/commits/${headCommitSha}`);
    if (commitRes.status >= 400) {
      throw new VaultRelayError("api", `Could not read cloud state (HTTP ${commitRes.status})`);
    }
    const commitTree = asRecord(asRecord(commitRes.json).tree);
    const baseTreeSha = typeof commitTree.sha === "string" ? commitTree.sha : "";
    if (!baseTreeSha) {
      throw new VaultRelayError("api", "Incomplete commit tree response from GitHub");
    }

    const treeRes = await this.request("GET", `${this.repoBase}/git/trees/${baseTreeSha}?recursive=1`);
    if (treeRes.status >= 400) {
      throw new VaultRelayError("api", `Could not list cloud files (HTTP ${treeRes.status})`);
    }
    const treeBody = asRecord(treeRes.json);
    if (treeBody.truncated) {
      // shortcut: GitHub recursive tree caps at 100,000 entries / 7 MB, upgrade to sub-tree walking if vault exceeds 100k files
      throw new VaultRelayError("tree-truncated", "Vault exceeds 100,000 files — stopped safely");
    }

    const files = new Map<string, string>();
    if (Array.isArray(treeBody.tree)) {
      for (const rawEntry of treeBody.tree) {
        const entry = asRecord(rawEntry);
        if (entry.type === "blob" && typeof entry.path === "string" && typeof entry.sha === "string") {
          files.set(entry.path, entry.sha);
        }
      }
    }

    return {
      isEmptyRepo: false,
      isPrivate: true,
      resolvedBranch: this.branch,
      headCommitSha,
      baseTreeSha,
      files
    };
  }

  async downloadBlob(sha: string): Promise<Uint8Array> {
    const res = await this.request("GET", `${this.repoBase}/git/blobs/${sha}`);
    const body = asRecord(res.json);
    if (res.status >= 400 || typeof body.content !== "string") {
      throw new VaultRelayError("api", "Could not download cloud file", res.status);
    }
    return base64ToBytes(body.content);
  }

  async uploadBlob(bytes: Uint8Array): Promise<string> {
    const res = await this.request("POST", `${this.repoBase}/git/blobs`, {
      content: bytesToBase64(bytes),
      encoding: "base64"
    });
    const body = asRecord(res.json);
    if (res.status >= 400 || typeof body.sha !== "string") {
      throw new VaultRelayError("api", `Could not upload file (HTTP ${res.status})`, res.status);
    }
    return body.sha;
  }

  async bootstrapEmptyRepoFirstFile(
    path: string,
    bytes: Uint8Array,
    message: string
  ): Promise<{ commitSha: string; treeSha: string; blobSha: string }> {
    const encodedPath = path.split("/").map(encodeURIComponent).join("/");
    const res = await this.request("PUT", `${this.repoBase}/contents/${encodedPath}`, {
      message,
      content: bytesToBase64(bytes),
      branch: this.branch
    });
    if (res.status >= 400) {
      throw new VaultRelayError("api", `Could not initialize empty repository (HTTP ${res.status})`, res.status);
    }
    const body = asRecord(res.json);
    const commitObj = asRecord(body.commit);
    const contentObj = asRecord(body.content);
    const commitTreeObj = asRecord(commitObj.tree);

    const commitSha = typeof commitObj.sha === "string" ? commitObj.sha : "";
    const blobSha = typeof contentObj.sha === "string" ? contentObj.sha : "";
    let treeSha = typeof commitTreeObj.sha === "string" ? commitTreeObj.sha : "";

    if (!treeSha && commitSha) {
      const cRes = await this.request("GET", `${this.repoBase}/git/commits/${commitSha}`);
      const cTree = asRecord(asRecord(cRes.json).tree);
      treeSha = typeof cTree.sha === "string" ? cTree.sha : "";
    }

    if (!commitSha || !treeSha || !blobSha) {
      throw new VaultRelayError("api", "Incomplete initial sync response from GitHub");
    }
    return { commitSha, treeSha, blobSha };
  }

  async commitTreeAtomically(params: {
    headCommitSha: string;
    baseTreeSha: string;
    upserts: ReadonlyArray<{ path: string; sha: string }>;
    deletions: readonly string[];
    message: string;
  }): Promise<string> {
    const treeEntries: Array<{ path: string; mode: string; type: string; sha: string | null }> = [];
    for (const u of params.upserts) {
      treeEntries.push({ path: u.path, mode: "100644", type: "blob", sha: u.sha });
    }
    for (const delPath of params.deletions) {
      treeEntries.push({ path: delPath, mode: "100644", type: "blob", sha: null });
    }

    const treeRes = await this.request("POST", `${this.repoBase}/git/trees`, {
      base_tree: params.baseTreeSha,
      tree: treeEntries
    });
    const treeBody = asRecord(treeRes.json);
    const treeErrMsg = typeof treeBody.message === "string" ? treeBody.message : treeRes.text || "";
    if (
      treeRes.status === 422 &&
      (!treeErrMsg || /blob|sha|object|missing|not found|invalid deletion/i.test(treeErrMsg))
    ) {
      throw new VaultRelayError("stale-blob", "Temporary upload cache expired", 422);
    }
    if (treeRes.status >= 400 || typeof treeBody.sha !== "string") {
      throw new VaultRelayError(
        "api",
        treeErrMsg
          ? `Could not save cloud snapshot (HTTP ${treeRes.status}): ${treeErrMsg}`
          : `Could not save cloud snapshot (HTTP ${treeRes.status})`,
        treeRes.status
      );
    }

    const commitRes = await this.request("POST", `${this.repoBase}/git/commits`, {
      message: params.message,
      tree: treeBody.sha,
      parents: [params.headCommitSha]
    });
    const commitBody = asRecord(commitRes.json);
    if (commitRes.status >= 400 || typeof commitBody.sha !== "string") {
      throw new VaultRelayError("api", `Could not finalize cloud snapshot (HTTP ${commitRes.status})`, commitRes.status);
    }

    const newCommitSha = commitBody.sha;
    const encodedBranch = this.branch.split("/").map(encodeURIComponent).join("/");
    const refRes = await this.request("PATCH", `${this.repoBase}/git/refs/heads/${encodedBranch}`, {
      sha: newCommitSha,
      force: false
    });

    if (refRes.status === 422 || refRes.status === 409) {
      throw new VaultRelayError(
        "non-fast-forward",
        "Another device synced at the same moment",
        refRes.status
      );
    }
    if (refRes.status >= 400) {
      throw new VaultRelayError("api", `Could not update cloud branch (HTTP ${refRes.status})`, refRes.status);
    }

    return newCommitSha;
  }
}
