import { base64ToBytes, bytesToBase64 } from "./crypto-git.ts";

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
  headCommitSha: string | null;
  baseTreeSha: string | null;
  files: Map<string, string>;
}

export interface GitHubRelayClientConfig {
  owner: string;
  repo: string;
  branch: string;
  pat: string;
  transport: HttpTransport;
}

export class GitHubRelayClient {
  readonly owner: string;
  readonly repo: string;
  readonly branch: string;
  private readonly pat: string;
  private readonly transport: HttpTransport;

  constructor(cfg: GitHubRelayClientConfig) {
    this.owner = cfg.owner;
    this.repo = cfg.repo;
    this.branch = cfg.branch.trim() || "main";
    this.pat = cfg.pat.trim();
    this.transport = cfg.transport;
  }

  buildCommitUrl(commitSha: string): string {
    return `https://github.com/${encodeURIComponent(this.owner)}/${encodeURIComponent(this.repo)}/commit/${encodeURIComponent(commitSha)}`;
  }

  private get repoBase(): string {
    return `https://api.github.com/repos/${encodeURIComponent(this.owner)}/${encodeURIComponent(this.repo)}`;
  }

  private async request(
    method: HttpRequestOptions["method"],
    url: string,
    bodyObj?: unknown
  ): Promise<HttpResponseResult> {
    let res: HttpResponseResult;
    try {
      res = await this.transport({
        url,
        method,
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${this.pat}`,
          "X-GitHub-Api-Version": "2022-11-28",
          "Content-Type": "application/json"
        },
        body: bodyObj !== undefined ? JSON.stringify(bodyObj) : undefined
      });
    } catch {
      throw new VaultRelayError("offline", "Offline — check your 4G or Hotspot connection");
    }

    if (res.status === 401) {
      throw new VaultRelayError("auth", "Invalid or expired Access Token", 401);
    }

    if (res.status === 403) {
      const remaining = this.headerValue(res.headers, "x-ratelimit-remaining");
      if (remaining === "0") {
        throw new VaultRelayError("rate-limit", "GitHub API rate limit reached (5,000 req/hr)", 403);
      }
      throw new VaultRelayError("forbidden", "Token lacks 'Contents: Read and write' permission", 403);
    }

    return res;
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
      throw new VaultRelayError("not-found", `Repository '${this.owner}/${this.repo}' not found`, 404);
    }
    if (res.status >= 400) {
      throw new VaultRelayError("api", `GitHub HTTP ${res.status}`, res.status);
    }

    const data = res.json || {};
    const rem = this.headerValue(res.headers, "x-ratelimit-remaining");
    const lim = this.headerValue(res.headers, "x-ratelimit-limit");

    return {
      fullName: data.full_name || `${this.owner}/${this.repo}`,
      isPrivate: Boolean(data.private),
      defaultBranch: data.default_branch || "main",
      canPush: data.permissions ? Boolean(data.permissions.push) : true,
      rateRemaining: rem !== null ? Number(rem) : null,
      rateLimit: lim !== null ? Number(lim) : null
    };
  }

  async fetchRemoteSnapshot(): Promise<RemoteTreeSnapshot> {
    const encodedBranch = this.branch.split("/").map(encodeURIComponent).join("/");
    const refRes = await this.request("GET", `${this.repoBase}/git/ref/heads/${encodedBranch}`);

    if (refRes.status === 409) {
      return { isEmptyRepo: true, headCommitSha: null, baseTreeSha: null, files: new Map() };
    }

    if (refRes.status === 404) {
      const repoRes = await this.request("GET", this.repoBase);
      if (repoRes.status === 404) {
        throw new VaultRelayError("not-found", `Repository '${this.owner}/${this.repo}' not found`, 404);
      }
      if (repoRes.status >= 400) {
        throw new VaultRelayError("api", `GitHub HTTP ${repoRes.status}`, repoRes.status);
      }
      const repoInfo = repoRes.json || {};
      if (!repoInfo.size || Number(repoInfo.size) === 0) {
        return { isEmptyRepo: true, headCommitSha: null, baseTreeSha: null, files: new Map() };
      }
      const defBranch = repoInfo.default_branch || "main";
      if (defBranch !== this.branch) {
        throw new VaultRelayError(
          "branch-missing",
          `Branch '${this.branch}' not found (default branch is '${defBranch}')`,
          404
        );
      }
      return { isEmptyRepo: true, headCommitSha: null, baseTreeSha: null, files: new Map() };
    }

    if (refRes.status >= 400) {
      throw new VaultRelayError("api", `Failed to read branch (HTTP ${refRes.status})`, refRes.status);
    }

    const headCommitSha: string = refRes.json?.object?.sha;
    if (!headCommitSha) {
      throw new VaultRelayError("api", "Missing head commit SHA from GitHub");
    }

    const commitRes = await this.request("GET", `${this.repoBase}/git/commits/${headCommitSha}`);
    if (commitRes.status >= 400) {
      throw new VaultRelayError("api", `Failed to read commit (HTTP ${commitRes.status})`);
    }
    const baseTreeSha: string = commitRes.json?.tree?.sha;

    const treeRes = await this.request("GET", `${this.repoBase}/git/trees/${baseTreeSha}?recursive=1`);
    if (treeRes.status >= 400) {
      throw new VaultRelayError("api", `Failed to read tree (HTTP ${treeRes.status})`);
    }
    if (treeRes.json?.truncated) {
      // shortcut: GitHub recursive tree caps at 100,000 entries / 7 MB, upgrade to sub-tree walking if vault exceeds 100k files
      throw new VaultRelayError("tree-truncated", "Repository exceeds 100,000 files — aborted safely");
    }

    const files = new Map<string, string>();
    for (const entry of treeRes.json?.tree || []) {
      if (entry && entry.type === "blob" && typeof entry.path === "string" && typeof entry.sha === "string") {
        files.set(entry.path, entry.sha);
      }
    }

    return { isEmptyRepo: false, headCommitSha, baseTreeSha, files };
  }

  async downloadBlob(sha: string): Promise<Uint8Array> {
    const res = await this.request("GET", `${this.repoBase}/git/blobs/${sha}`);
    if (res.status >= 400 || typeof res.json?.content !== "string") {
      throw new VaultRelayError("api", `Failed to download blob ${sha.slice(0, 7)}`, res.status);
    }
    return base64ToBytes(res.json.content);
  }

  async uploadBlob(bytes: Uint8Array): Promise<string> {
    const res = await this.request("POST", `${this.repoBase}/git/blobs`, {
      content: bytesToBase64(bytes),
      encoding: "base64"
    });
    if (res.status >= 400 || typeof res.json?.sha !== "string") {
      throw new VaultRelayError("api", `Failed to upload blob (HTTP ${res.status})`, res.status);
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
      throw new VaultRelayError("api", `Failed to initialize empty repository (HTTP ${res.status})`, res.status);
    }
    const commitSha: string = res.json?.commit?.sha;
    const blobSha: string = res.json?.content?.sha;
    let treeSha: string | undefined = res.json?.commit?.tree?.sha;

    if (!treeSha && commitSha) {
      const cRes = await this.request("GET", `${this.repoBase}/git/commits/${commitSha}`);
      treeSha = cRes.json?.tree?.sha;
    }

    if (!commitSha || !treeSha || !blobSha) {
      throw new VaultRelayError("api", "Incomplete initial commit response from GitHub");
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
      throw new VaultRelayError("stale-blob", "Cached blob expired", 422);
    }
    if (treeRes.status >= 400 || typeof treeRes.json?.sha !== "string") {
      throw new VaultRelayError("api", `Failed to create Git tree (HTTP ${treeRes.status})`, treeRes.status);
    }

    const commitRes = await this.request("POST", `${this.repoBase}/git/commits`, {
      message: params.message,
      tree: treeRes.json.sha,
      parents: [params.headCommitSha]
    });
    if (commitRes.status >= 400 || typeof commitRes.json?.sha !== "string") {
      throw new VaultRelayError("api", `Failed to create commit (HTTP ${commitRes.status})`, commitRes.status);
    }

    const newCommitSha: string = commitRes.json.sha;
    const encodedBranch = this.branch.split("/").map(encodeURIComponent).join("/");
    const refRes = await this.request("PATCH", `${this.repoBase}/git/refs/heads/${encodedBranch}`, {
      sha: newCommitSha,
      force: false
    });

    if (refRes.status === 422) {
      throw new VaultRelayError("non-fast-forward", "Another device pushed concurrently", 422);
    }
    if (refRes.status >= 400) {
      throw new VaultRelayError("api", `Failed to update branch ref (HTTP ${refRes.status})`, refRes.status);
    }

    return newCommitSha;
  }
}
