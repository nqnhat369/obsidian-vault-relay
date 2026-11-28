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
  json: any;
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
  new Promise((resolve) => setTimeout(resolve, ms));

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
    !parsed.pathname.includes("..") &&
    !/%2e/i.test(parsed.pathname) &&
    !/%2f/i.test(parsed.pathname.slice(0, expectedPrefix.length));

  if (
    parsed.protocol !== "https:" ||
    parsed.hostname !== "api.github.com" ||
    parsed.port !== "" ||
    parsed.username !== "" ||
    parsed.password !== "" ||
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

  private async request(
    method: HttpRequestOptions["method"],
    url: string,
    bodyObj?: unknown
  ): Promise<HttpResponseResult> {
    assertPinnedRepoUrl(url, this.owner, this.repo);

    let rateRetries = 0;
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
          "Connection paused (progress saved) — tap Sync Now to resume"
        );
      }

      if (res.status === 401) {
        throw new VaultRelayError("auth", "Invalid or revoked Single-Repo Token", 401);
      }

      const retryAfterRaw = this.headerValue(res.headers, "retry-after");
      const msgText = String(res.json?.message || res.text || "");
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
          "GitHub burst limit reached — wait a minute and click Sync Now (progress saved)",
          res.status
        );
      }

      if (res.status === 403) {
        const remaining = this.headerValue(res.headers, "x-ratelimit-remaining");
        if (remaining === "0") {
          throw new VaultRelayError("rate-limit", "GitHub hourly limit reached — try again shortly", 403);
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

  private headerValue(headers: Record<string, string>, lowerKey: string): string | null {
    for (const [k, v] of Object.entries(headers || {})) {
      if (k.toLowerCase() === lowerKey) return v;
    }
    return null;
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

    const data = res.json || {};
    if (data.private !== true) {
      throw new VaultRelayError(
        "public-repo-blocked",
        `Zero-Trust Lock: '${this.owner}/${this.repo}' is NOT Private. Syncing to public repositories is permanently disabled.`
      );
    }

    const rem = this.headerValue(res.headers, "x-ratelimit-remaining");
    const lim = this.headerValue(res.headers, "x-ratelimit-limit");

    return {
      fullName: data.full_name || `${this.owner}/${this.repo}`,
      isPrivate: true,
      defaultBranch: data.defaultBranch || data.default_branch || "main",
      canPush: data.permissions ? Boolean(data.permissions.push) : true,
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

    const repoInfo = repoRes.json || {};
    if (repoInfo.private !== true) {
      throw new VaultRelayError(
        "public-repo-blocked",
        `Zero-Trust Lock: '${this.owner}/${this.repo}' is NOT Private. Syncing to public repositories is permanently disabled.`
      );
    }

    if (!this.customBranchLocked && typeof repoInfo.default_branch === "string" && repoInfo.default_branch.trim()) {
      this.branch = repoInfo.default_branch.trim();
    }

    // Authoritative empty-repo detection via HTTP 409 / 404 on /git/ref/heads/<branch> (never repoInfo.size === 0 KB).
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
      const defBranch = repoInfo.default_branch || "main";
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

    const headCommitSha: string = refRes.json?.object?.sha;
    if (!headCommitSha) {
      throw new VaultRelayError("api", "Incomplete branch response from GitHub");
    }

    const commitRes = await this.request("GET", `${this.repoBase}/git/commits/${headCommitSha}`);
    if (commitRes.status >= 400) {
      throw new VaultRelayError("api", `Could not read cloud state (HTTP ${commitRes.status})`);
    }
    const baseTreeSha: string = commitRes.json?.tree?.sha;

    const treeRes = await this.request("GET", `${this.repoBase}/git/trees/${baseTreeSha}?recursive=1`);
    if (treeRes.status >= 400) {
      throw new VaultRelayError("api", `Could not list cloud files (HTTP ${treeRes.status})`);
    }
    if (treeRes.json?.truncated) {
      // shortcut: GitHub recursive tree caps at 100,000 entries / 7 MB, upgrade to sub-tree walking if vault exceeds 100k files
      throw new VaultRelayError("tree-truncated", "Vault exceeds 100,000 files — stopped safely");
    }

    const files = new Map<string, string>();
    for (const entry of treeRes.json?.tree || []) {
      if (entry && entry.type === "blob" && typeof entry.path === "string" && typeof entry.sha === "string") {
        files.set(entry.path, entry.sha);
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
    if (res.status >= 400 || typeof res.json?.content !== "string") {
      throw new VaultRelayError("api", "Could not download cloud file", res.status);
    }
    return base64ToBytes(res.json.content);
  }

  async uploadBlob(bytes: Uint8Array): Promise<string> {
    const res = await this.request("POST", `${this.repoBase}/git/blobs`, {
      content: bytesToBase64(bytes),
      encoding: "base64"
    });
    if (res.status >= 400 || typeof res.json?.sha !== "string") {
      throw new VaultRelayError("api", `Could not upload file (HTTP ${res.status})`, res.status);
    }
    return res.json.sha;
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
    const commitSha: string = res.json?.commit?.sha;
    const blobSha: string = res.json?.content?.sha;
    let treeSha: string | undefined = res.json?.commit?.tree?.sha;

    if (!treeSha && commitSha) {
      const cRes = await this.request("GET", `${this.repoBase}/git/commits/${commitSha}`);
      treeSha = cRes.json?.tree?.sha;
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
    if (treeRes.status === 422) {
      throw new VaultRelayError("stale-blob", "Temporary upload cache expired", 422);
    }
    if (treeRes.status >= 400 || typeof treeRes.json?.sha !== "string") {
      throw new VaultRelayError("api", `Could not save cloud snapshot (HTTP ${treeRes.status})`, treeRes.status);
    }

    const commitRes = await this.request("POST", `${this.repoBase}/git/commits`, {
      message: params.message,
      tree: treeRes.json.sha,
      parents: [params.headCommitSha]
    });
    if (commitRes.status >= 400 || typeof commitRes.json?.sha !== "string") {
      throw new VaultRelayError("api", `Could not finalize cloud snapshot (HTTP ${commitRes.status})`, commitRes.status);
    }

    const newCommitSha: string = commitRes.json.sha;
    const encodedBranch = this.branch.split("/").map(encodeURIComponent).join("/");
    const refRes = await this.request("PATCH", `${this.repoBase}/git/refs/heads/${encodedBranch}`, {
      sha: newCommitSha,
      force: false
    });

    if (refRes.status === 422) {
      throw new VaultRelayError("non-fast-forward", "Another device synced at the same moment", 422);
    }
    if (refRes.status >= 400) {
      throw new VaultRelayError("api", `Could not update cloud branch (HTTP ${refRes.status})`, refRes.status);
    }

    return newCommitSha;
  }
}
