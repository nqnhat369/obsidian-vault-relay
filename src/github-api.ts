import { base64ToBytes, bytesToBase64 } from "./crypto-git.ts";

/**
 * Optional built-in GitHub App credentials for 0-config "Sign in with GitHub".
 * Can also be set or overridden in Settings -> Advanced -> GitHub App Client ID.
 */
export const DEFAULT_GITHUB_APP_CLIENT_ID = "";
export const DEFAULT_GITHUB_APP_SLUG = "vault-relay-sync";

export const PREFILLED_GITHUB_APP_NEW_URL =
  "https://github.com/settings/apps/new?name=vault-relay-sync&description=Zero-.git+Obsidian+to+Private+GitHub+Sync&url=https://github.com/alann5245-crypto/obsidian-vault-relay&webhook_active=false&public=true&contents=write";

export const GITHUB_SIGNUP_URL = "https://github.com/signup";
export const GITHUB_NEW_PRIVATE_REPO_URL =
  "https://github.com/new?visibility=private&name=my-obsidian-vault";
export const FINE_GRAINED_PAT_URL = "https://github.com/settings/personal-access-tokens/new";

export function buildGitHubAppInstallUrl(appSlug: string): string {
  const clean = (appSlug || DEFAULT_GITHUB_APP_SLUG).trim() || DEFAULT_GITHUB_APP_SLUG;
  return `https://github.com/apps/${encodeURIComponent(clean)}/installations/new`;
}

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

export interface UserRepoSummary {
  fullName: string;
  isPrivate: boolean;
  defaultBranch: string;
}

export interface DeviceFlowStart {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  expiresIn: number;
  interval: number;
}

export type DeviceFlowPollResult =
  | { status: "authorized"; accessToken: string }
  | { status: "pending" }
  | { status: "slow_down"; interval: number };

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
  allowPublicRepo?: boolean;
  pat: string;
  transport: HttpTransport;
}

/**
 * Starts RFC 8628 Device Flow for either a GitHub App (Iv...) or OAuth App (Ov...).
 * GitHub Apps automatically scope permissions to installed repositories without OAuth scopes.
 */
export async function startGitHubDeviceFlow(
  clientId: string,
  transport: HttpTransport
): Promise<DeviceFlowStart> {
  const cleanId = (clientId || DEFAULT_GITHUB_APP_CLIENT_ID).trim();
  if (!cleanId) {
    throw new VaultRelayError(
      "auth",
      "GitHub App Client ID is not configured yet. Paste your Iv... Client ID once under Advanced."
    );
  }

  const isGitHubApp = cleanId.startsWith("Iv");
  const payload = isGitHubApp ? { client_id: cleanId } : { client_id: cleanId, scope: "repo" };

  let res: HttpResponseResult;
  try {
    res = await transport({
      url: "https://github.com/login/device/code",
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json"
      },
      body: JSON.stringify(payload)
    });
  } catch {
    throw new VaultRelayError("offline", "Offline — check your internet connection");
  }

  const data = res.json || {};
  if (res.status >= 400 || !data.device_code || !data.user_code) {
    const msg =
      data.error_description ||
      "Unable to start Sign in with GitHub. Make sure 'Enable Device Flow' is checked in your GitHub App.";
    throw new VaultRelayError("auth", msg, res.status);
  }

  return {
    deviceCode: String(data.device_code),
    userCode: String(data.user_code),
    verificationUri: String(data.verification_uri || "https://github.com/login/device"),
    expiresIn: Number(data.expires_in) || 900,
    interval: Math.max(5, Number(data.interval) || 5)
  };
}

export async function pollGitHubDeviceFlowToken(
  clientId: string,
  deviceCode: string,
  transport: HttpTransport
): Promise<DeviceFlowPollResult> {
  const cleanId = (clientId || DEFAULT_GITHUB_APP_CLIENT_ID).trim();
  let res: HttpResponseResult;
  try {
    res = await transport({
      url: "https://github.com/login/oauth/access_token",
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        client_id: cleanId,
        device_code: deviceCode,
        grant_type: "urn:ietf:params:oauth:grant-type:device_code"
      })
    });
  } catch {
    return { status: "pending" };
  }

  const data = res.json || {};
  if (typeof data.access_token === "string" && data.access_token.length > 0) {
    return { status: "authorized", accessToken: data.access_token };
  }

  const errCode = data.error;
  if (errCode === "authorization_pending") {
    return { status: "pending" };
  }
  if (errCode === "slow_down") {
    return { status: "slow_down", interval: Math.max(10, Number(data.interval) || 10) };
  }
  if (errCode === "expired_token") {
    throw new VaultRelayError("auth", "Sign-in code expired. Click Sign in with GitHub again.");
  }
  if (errCode === "access_denied") {
    throw new VaultRelayError("auth", "Sign-in was canceled on GitHub.");
  }

  throw new VaultRelayError("auth", data.error_description || "Sign-in failed on GitHub.");
}

export async function fetchGitHubUser(pat: string, transport: HttpTransport): Promise<string> {
  const res = await transport({
    url: "https://api.github.com/user",
    method: "GET",
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${pat.trim()}`,
      "X-GitHub-Api-Version": "2022-11-28"
    }
  });
  if (res.status >= 400 || typeof res.json?.login !== "string") {
    throw new VaultRelayError("auth", "Invalid or expired GitHub sign-in", res.status);
  }
  return res.json.login;
}

/**
 * Lists accessible repositories seamlessly for:
 * - GitHub App user-to-server tokens (ghu_...) via /user/installations -> /user/installations/{id}/repositories
 * - OAuth tokens (gho_...) & Fine-grained PATs (github_pat_...) via /user/repos
 */
export async function listGitHubRepos(
  pat: string,
  transport: HttpTransport
): Promise<UserRepoSummary[]> {
  const cleanPat = pat.trim();
  const headers = {
    Accept: "application/vnd.github+json",
    Authorization: `Bearer ${cleanPat}`,
    "X-GitHub-Api-Version": "2022-11-28"
  };

  const toSummary = (r: any): UserRepoSummary => ({
    fullName: String(r.full_name),
    isPrivate: Boolean(r.private),
    defaultBranch: String(r.default_branch || "main")
  });

  if (cleanPat.startsWith("ghu_")) {
    let instRes: HttpResponseResult;
    try {
      instRes = await transport({
        url: "https://api.github.com/user/installations?per_page=100",
        method: "GET",
        headers
      });
    } catch {
      throw new VaultRelayError("offline", "Offline — check your internet connection");
    }

    if (instRes.status === 401) {
      throw new VaultRelayError("auth", "GitHub session expired — please sign in again", 401);
    }

    if (instRes.status === 200 && Array.isArray(instRes.json?.installations)) {
      const seen = new Map<string, UserRepoSummary>();
      for (const inst of instRes.json.installations) {
        if (!inst?.id) continue;
        const repoRes = await transport({
          url: `https://api.github.com/user/installations/${inst.id}/repositories?per_page=100`,
          method: "GET",
          headers
        });
        if (repoRes.status === 200 && Array.isArray(repoRes.json?.repositories)) {
          for (const r of repoRes.json.repositories) {
            if (r && typeof r.full_name === "string") {
              seen.set(r.full_name, toSummary(r));
            }
          }
        }
      }
      return [...seen.values()];
    }
  }

  let res: HttpResponseResult;
  try {
    res = await transport({
      url: "https://api.github.com/user/repos?per_page=100&sort=updated&affiliation=owner,collaborator",
      method: "GET",
      headers
    });
  } catch {
    throw new VaultRelayError("offline", "Offline — check your internet connection");
  }

  if (res.status === 401) {
    throw new VaultRelayError("auth", "Invalid or expired GitHub sign-in", 401);
  }
  if (res.status >= 400 || !Array.isArray(res.json)) {
    throw new VaultRelayError("api", `Unable to list repositories (HTTP ${res.status})`, res.status);
  }

  return res.json.filter((r: any) => r && typeof r.full_name === "string").map(toSummary);
}

export async function createGitHubPrivateRepo(
  rawName: string,
  pat: string,
  transport: HttpTransport
): Promise<UserRepoSummary> {
  const name = rawName.trim().replace(/\s+/g, "-");
  if (!/^[A-Za-z0-9_.-]+$/.test(name) || name === "." || name === "..") {
    throw new VaultRelayError("api", "Enter a valid repository name (letters, numbers, hyphens).");
  }

  let res: HttpResponseResult;
  try {
    res = await transport({
      url: "https://api.github.com/user/repos",
      method: "POST",
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${pat.trim()}`,
        "X-GitHub-Api-Version": "2022-11-28",
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        name,
        private: true,
        auto_init: true,
        description: "Private Obsidian Vault"
      })
    });
  } catch {
    throw new VaultRelayError("offline", "Offline — check your internet connection");
  }

  if (res.status === 403 || res.status === 401) {
    throw new VaultRelayError(
      "forbidden",
      "Click 'Create Empty Private Repo on GitHub ↗' to create the private repo in your browser, then select it.",
      res.status
    );
  }
  if (res.status === 422) {
    throw new VaultRelayError("api", `Repository '${name}' already exists on your account.`, 422);
  }
  if (res.status >= 400 || typeof res.json?.full_name !== "string") {
    throw new VaultRelayError("api", `Could not create repository (HTTP ${res.status})`, res.status);
  }

  return {
    fullName: String(res.json.full_name),
    isPrivate: Boolean(res.json.private),
    defaultBranch: String(res.json.default_branch || "main")
  };
}

export class GitHubRelayClient {
  readonly owner: string;
  readonly repo: string;
  branch: string;
  readonly customBranchLocked: boolean;
  readonly allowPublicRepo: boolean;
  private readonly pat: string;
  private readonly transport: HttpTransport;

  constructor(cfg: GitHubRelayClientConfig) {
    this.owner = cfg.owner;
    this.repo = cfg.repo;
    this.branch = cfg.branch.trim() || "main";
    this.customBranchLocked = Boolean(cfg.customBranchLocked);
    this.allowPublicRepo = Boolean(cfg.allowPublicRepo);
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
      throw new VaultRelayError("offline", "Offline — waiting for connection");
    }

    if (res.status === 401) {
      throw new VaultRelayError("auth", "Invalid or expired GitHub sign-in", 401);
    }

    if (res.status === 403) {
      const remaining = this.headerValue(res.headers, "x-ratelimit-remaining");
      if (remaining === "0") {
        throw new VaultRelayError("rate-limit", "GitHub hourly limit reached — try again shortly", 403);
      }
      throw new VaultRelayError("forbidden", "App or token lacks 'Contents: Read and write' access", 403);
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
      throw new VaultRelayError("not-found", `Repository '${this.owner}/${this.repo}' not found or not granted`, 404);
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
    const repoRes = await this.request("GET", this.repoBase);
    if (repoRes.status === 404) {
      throw new VaultRelayError("not-found", `Repository '${this.owner}/${this.repo}' not found or not granted`, 404);
    }
    if (repoRes.status >= 400) {
      throw new VaultRelayError("api", `GitHub HTTP ${repoRes.status}`, repoRes.status);
    }

    const repoInfo = repoRes.json || {};
    const isPrivate = Boolean(repoInfo.private);
    if (!isPrivate && !this.allowPublicRepo) {
      throw new VaultRelayError(
        "public-repo-blocked",
        "Public repository blocked — anyone online could read your notes. Make this repository Private on GitHub, or allow public sync in Advanced settings."
      );
    }

    if (!this.customBranchLocked && typeof repoInfo.default_branch === "string" && repoInfo.default_branch.trim()) {
      this.branch = repoInfo.default_branch.trim();
    }

    if (repoInfo.size !== undefined && Number(repoInfo.size) === 0) {
      return {
        isEmptyRepo: true,
        isPrivate,
        resolvedBranch: this.branch,
        headCommitSha: null,
        baseTreeSha: null,
        files: new Map()
      };
    }

    const encodedBranch = this.branch.split("/").map(encodeURIComponent).join("/");
    const refRes = await this.request("GET", `${this.repoBase}/git/ref/heads/${encodedBranch}`);

    if (refRes.status === 409) {
      return {
        isEmptyRepo: true,
        isPrivate,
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
        isPrivate,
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
      isPrivate,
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
