import { base64ToBytes, bytesToBase64, parseRepoSlug } from "./crypto-git.ts";

/**
 * Strictly empty by design: every user owns their own GitHub App or Single-Repo Token
 * with zero shared author credentials or third-party OAuth liability.
 */
export const DEFAULT_GITHUB_APP_CLIENT_ID = "";

export const OBSIDIAN_HOMEPAGE_URL = "https://obsidian.md";
export const GITHUB_OAUTH_APP_NEW_URL = "https://github.com/settings/applications/new";
export const GITHUB_SIGNUP_URL = "https://github.com/signup";
export const GITHUB_NEW_PRIVATE_REPO_URL =
  "https://github.com/new?visibility=private&name=my-obsidian-vault";
export const FINE_GRAINED_PAT_URL = "https://github.com/settings/personal-access-tokens/new";
export const CLASSIC_ONE_CLICK_TOKEN_URL =
  "https://github.com/settings/tokens/new?description=Vault+Relay&scopes=repo";

const MAX_REPO_PAGES = 10;
let cacheBustSeq = 0;

/**
 * Appends a monotonic cache-buster query param to mutable GET endpoints so Electron & Android/iOS
 * WebViews never serve GitHub's 60-second cached response (Cache-Control: private, max-age=60).
 * Immutable 40-char SHA-1 endpoints (/git/blobs, /git/commits, /git/trees) keep clean URLs.
 */
export function withFreshGetUrl(url: string): string {
  if (/\/git\/(?:blobs|commits|trees)\/[0-9a-f]{40}(?:\?|$)/i.test(url)) {
    return url;
  }
  const sep = url.includes("?") ? "&" : "?";
  cacheBustSeq = (cacheBustSeq + 1) % 1_000_000;
  return `${url}${sep}_t=${Date.now()}_${cacheBustSeq}`;
}

export function generateSuggestedAppSlug(): string {
  const rand = Math.random().toString(36).replace(/[^a-z0-9]/g, "").slice(0, 5) || "sync1";
  return `vault-relay-${rand}`;
}

export function parseAppSlugInput(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const urlMatch = trimmed.match(/github\.com\/(?:(?:organizations\/[^/]+\/)?settings\/apps|apps)\/([A-Za-z0-9_-]+)/i);
  if (urlMatch?.[1]) {
    return urlMatch[1].toLowerCase();
  }
  return trimmed
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function buildPrefilledGitHubAppUrl(slug?: string): string {
  const clean = parseAppSlugInput(slug || "") || generateSuggestedAppSlug();
  return `https://github.com/settings/apps/new?name=${encodeURIComponent(clean)}&description=Private+Vault+Sync&url=https://obsidian.md&webhook_active=false&public=false&contents=write`;
}

export function buildGitHubAppInstallUrl(appSlug: string): string {
  const clean = parseAppSlugInput(appSlug);
  if (!clean) {
    return "https://github.com/settings/apps";
  }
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
  | {
      status: "authorized";
      accessToken: string;
      refreshToken?: string;
      expiresIn?: number;
    }
  | { status: "pending" }
  | { status: "slow_down"; interval: number };

export interface RefreshedDeviceToken {
  accessToken: string;
  refreshToken: string;
  expiresIn: number | null;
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
  allowPublicRepo?: boolean;
  pat: string;
  transport: HttpTransport;
  onAuthRefresh?: () => Promise<string | null>;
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

const ALLOWED_GITHUB_OAUTH_PATHS = new Set<string>([
  "/login/device/code",
  "/login/oauth/access_token"
]);

/**
 * Outbound URL Firewall (General): restricts every outbound request strictly to
 * `https://api.github.com/...` or GitHub's RFC 8628 Device Flow endpoints on `https://github.com`.
 */
export function assertAllowedGitHubUrl(rawUrl: string): void {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new VaultRelayError("untrusted-url", "Blocked malformed outbound URL.");
  }

  const hasTraversal = parsed.pathname.includes("..") || /%2e/i.test(parsed.pathname);
  if (
    parsed.protocol !== "https:" ||
    parsed.port !== "" ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    hasTraversal
  ) {
    throw new VaultRelayError("untrusted-url", "Outbound URL firewall blocked non-HTTPS or malformed URL.");
  }

  if (parsed.hostname === "api.github.com") {
    return;
  }

  if (parsed.hostname === "github.com" && ALLOWED_GITHUB_OAUTH_PATHS.has(parsed.pathname)) {
    return;
  }

  throw new VaultRelayError(
    "untrusted-url",
    `Outbound URL firewall blocked request to untrusted host/path: ${parsed.hostname}${parsed.pathname}`
  );
}

/**
 * Hard Pinned-Repo Outbound Firewall: guarantees sync requests can NEVER be transmitted
 * outside `https://api.github.com/repos/<owner>/<repo>`.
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
      `Outbound URL firewall blocked request outside ${expectedPrefix}`
    );
  }
}

/**
 * Extracts RFC 5988 `rel="next"` pagination URL from GitHub `Link` response headers
 * and enforces the outbound URL firewall so malicious redirects cannot leak tokens.
 */
export function parseNextPageUrl(headers: Record<string, string>): string | null {
  const link = getHeaderValue(headers, "link");
  if (!link) return null;
  for (const segment of link.split(",")) {
    const match = segment.match(/<([^>]+)>\s*;\s*rel="next"/i);
    if (match?.[1]) {
      const candidate = match[1].trim();
      assertAllowedGitHubUrl(candidate);
      const parsed = new URL(candidate);
      if (parsed.hostname !== "api.github.com") {
        throw new VaultRelayError("untrusted-url", "Blocked non-API pagination Link header.");
      }
      return candidate;
    }
  }
  return null;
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
      "GitHub App Client ID is not configured yet. Paste your Iv... or Ov... Client ID once."
    );
  }

  const isGitHubApp = cleanId.startsWith("Iv");
  const payload = isGitHubApp ? { client_id: cleanId } : { client_id: cleanId, scope: "repo" };

  const deviceCodeUrl = "https://github.com/login/device/code";
  assertAllowedGitHubUrl(deviceCodeUrl);

  let res: HttpResponseResult;
  try {
    res = await transport({
      url: deviceCodeUrl,
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json"
      },
      body: JSON.stringify(payload)
    });
  } catch (err) {
    if (err instanceof VaultRelayError && err.kind === "untrusted-url") {
      throw err;
    }
    throw new VaultRelayError("offline", "Offline — check your internet connection");
  }

  const data = asRecord(res.json);
  const rawDesc =
    typeof data.error_description === "string"
      ? data.error_description
      : typeof data.message === "string"
        ? data.message
        : "";
  if (
    res.status === 429 ||
    res.status === 403 ||
    /rate limit|too many|secondary/i.test(rawDesc)
  ) {
    throw new VaultRelayError(
      "rate-limit",
      "GitHub Device Flow hourly limit reached — paste a fine-grained single-repo token instead.",
      res.status
    );
  }

  const deviceCode = typeof data.device_code === "string" ? data.device_code : "";
  const userCode = typeof data.user_code === "string" ? data.user_code : "";
  if (res.status >= 400 || !deviceCode || !userCode) {
    const msg =
      rawDesc ||
      "Unable to start GitHub sign-in. Make sure 'Enable Device Flow' is checked in your GitHub app.";
    throw new VaultRelayError("auth", msg, res.status);
  }

  const verificationUri =
    typeof data.verification_uri === "string" && data.verification_uri
      ? data.verification_uri
      : "https://github.com/login/device";

  return {
    deviceCode,
    userCode,
    verificationUri,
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
  const tokenUrl = "https://github.com/login/oauth/access_token";
  assertAllowedGitHubUrl(tokenUrl);

  let res: HttpResponseResult;
  try {
    res = await transport({
      url: tokenUrl,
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
  } catch (err) {
    if (err instanceof VaultRelayError && err.kind === "untrusted-url") {
      throw err;
    }
    return { status: "pending" };
  }

  const data = asRecord(res.json);
  if (typeof data.access_token === "string" && data.access_token.length > 0) {
    return {
      status: "authorized",
      accessToken: data.access_token,
      refreshToken: typeof data.refresh_token === "string" ? data.refresh_token : undefined,
      expiresIn: typeof data.expires_in === "number" ? data.expires_in : undefined
    };
  }

  const errCode = typeof data.error === "string" ? data.error : "";
  if (errCode === "authorization_pending") {
    return { status: "pending" };
  }
  if (errCode === "slow_down") {
    return { status: "slow_down", interval: Math.max(10, Number(data.interval) || 10) };
  }
  if (errCode === "expired_token") {
    throw new VaultRelayError("auth", "Sign-in code expired. Start GitHub sign-in again.");
  }
  if (errCode === "access_denied") {
    throw new VaultRelayError("auth", "Sign-in was canceled on GitHub.");
  }

  const desc = typeof data.error_description === "string" ? data.error_description : "Sign-in failed on GitHub.";
  throw new VaultRelayError("auth", desc);
}

/**
 * Refreshes an expiring GitHub App Device Flow user token (ghu_...) using its refresh_token (ghr_...).
 * Per official GitHub Docs, Device Flow refresh does NOT require client_secret.
 */
export async function refreshGitHubDeviceToken(
  clientId: string,
  refreshToken: string,
  transport: HttpTransport
): Promise<RefreshedDeviceToken> {
  const cleanId = (clientId || DEFAULT_GITHUB_APP_CLIENT_ID).trim();
  const cleanRefresh = refreshToken.trim();
  if (!cleanId || !cleanRefresh) {
    throw new VaultRelayError("auth", "GitHub session expired — please sign in again");
  }

  const tokenUrl = "https://github.com/login/oauth/access_token";
  assertAllowedGitHubUrl(tokenUrl);

  let res: HttpResponseResult;
  try {
    res = await transport({
      url: tokenUrl,
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        client_id: cleanId,
        grant_type: "refresh_token",
        refresh_token: cleanRefresh
      })
    });
  } catch (err) {
    if (err instanceof VaultRelayError && err.kind === "untrusted-url") {
      throw err;
    }
    throw new VaultRelayError("offline", "Offline — waiting for connection");
  }

  const data = asRecord(res.json);
  const accessToken = typeof data.access_token === "string" ? data.access_token.trim() : "";
  if (res.status >= 400 || !accessToken) {
    const desc =
      typeof data.error_description === "string" && data.error_description
        ? data.error_description
        : "GitHub session expired — please sign in again";
    throw new VaultRelayError("auth", desc, res.status);
  }

  const nextRefresh =
    typeof data.refresh_token === "string" && data.refresh_token.trim()
      ? data.refresh_token.trim()
      : cleanRefresh;

  return {
    accessToken,
    refreshToken: nextRefresh,
    expiresIn: typeof data.expires_in === "number" ? data.expires_in : null
  };
}

export async function fetchGitHubUser(pat: string, transport: HttpTransport): Promise<string> {
  const userUrl = "https://api.github.com/user";
  assertAllowedGitHubUrl(userUrl);
  const res = await transport({
    url: userUrl,
    method: "GET",
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${pat.trim()}`,
      "X-GitHub-Api-Version": "2022-11-28"
    }
  });
  const data = asRecord(res.json);
  if (res.status >= 400 || typeof data.login !== "string") {
    throw new VaultRelayError("auth", "Invalid or expired GitHub sign-in", res.status);
  }
  return data.login;
}

function toRepoSummary(raw: unknown): UserRepoSummary | null {
  const r = asRecord(raw);
  if (typeof r.full_name !== "string" || !r.full_name) return null;
  return {
    fullName: r.full_name,
    isPrivate: Boolean(r.private),
    defaultBranch: typeof r.default_branch === "string" && r.default_branch ? r.default_branch : "main"
  };
}

/**
 * Lists accessible repositories (following `Link: rel="next"` pagination up to 10 pages) for:
 * - GitHub App user-to-server tokens (ghu_...) via /user/installations -> /user/installations/{id}/repositories
 * - OAuth tokens (gho_...) & Fine-grained PATs (github_pat_...) via /user/repos
 */
export async function listGitHubRepos(
  pat: string,
  transport: HttpTransport,
  onAppSlug?: (slug: string) => void
): Promise<UserRepoSummary[]> {
  const cleanPat = pat.trim();
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    Authorization: `Bearer ${cleanPat}`,
    "X-GitHub-Api-Version": "2022-11-28",
    "Cache-Control": "no-cache",
    Pragma: "no-cache"
  };

  if (cleanPat.startsWith("ghu_")) {
    const instUrl = withFreshGetUrl("https://api.github.com/user/installations?per_page=100");
    assertAllowedGitHubUrl(instUrl);
    let instRes: HttpResponseResult;
    try {
      instRes = await transport({
        url: instUrl,
        method: "GET",
        headers
      });
    } catch (err) {
      if (err instanceof VaultRelayError && err.kind === "untrusted-url") {
        throw err;
      }
      throw new VaultRelayError("offline", "Offline — check your internet connection");
    }

    if (instRes.status === 401) {
      throw new VaultRelayError("auth", "GitHub session expired — please sign in again", 401);
    }

    const instBody = asRecord(instRes.json);
    if (instRes.status === 200 && Array.isArray(instBody.installations)) {
      const seen = new Map<string, UserRepoSummary>();
      for (const rawInst of instBody.installations) {
        const inst = asRecord(rawInst);
        if (typeof inst.app_slug === "string" && inst.app_slug.trim()) {
          onAppSlug?.(inst.app_slug.trim());
        }
        const instId = typeof inst.id === "number" || typeof inst.id === "string" ? String(inst.id) : "";
        if (!instId) continue;

        let nextInstRepoUrl: string | null = `https://api.github.com/user/installations/${encodeURIComponent(instId)}/repositories?per_page=100`;
        let page = 0;
        while (nextInstRepoUrl && page < MAX_REPO_PAGES) {
          page++;
          const targetUrl = withFreshGetUrl(nextInstRepoUrl);
          assertAllowedGitHubUrl(targetUrl);
          const repoRes = await transport({
            url: targetUrl,
            method: "GET",
            headers
          });
          const repoBody = asRecord(repoRes.json);
          if (repoRes.status === 200 && Array.isArray(repoBody.repositories)) {
            for (const item of repoBody.repositories) {
              const summary = toRepoSummary(item);
              if (summary) seen.set(summary.fullName, summary);
            }
            nextInstRepoUrl = parseNextPageUrl(repoRes.headers);
          } else {
            nextInstRepoUrl = null;
          }
        }
      }
      return [...seen.values()];
    }
  }

  const seen = new Map<string, UserRepoSummary>();
  let nextUrl: string | null =
    "https://api.github.com/user/repos?per_page=100&sort=updated&affiliation=owner,collaborator";
  let pageCount = 0;

  while (nextUrl && pageCount < MAX_REPO_PAGES) {
    pageCount++;
    const targetUrl = withFreshGetUrl(nextUrl);
    assertAllowedGitHubUrl(targetUrl);
    let res: HttpResponseResult;
    try {
      res = await transport({
        url: targetUrl,
        method: "GET",
        headers
      });
    } catch (err) {
      if (err instanceof VaultRelayError && err.kind === "untrusted-url") {
        throw err;
      }
      throw new VaultRelayError("offline", "Offline — check your internet connection");
    }

    if (res.status === 401) {
      throw new VaultRelayError("auth", "Invalid or expired GitHub sign-in", 401);
    }
    if (res.status >= 400 || !Array.isArray(res.json)) {
      throw new VaultRelayError("api", `Unable to list repositories (HTTP ${res.status})`, res.status);
    }

    for (const item of res.json) {
      const summary = toRepoSummary(item);
      if (summary) seen.set(summary.fullName, summary);
    }
    nextUrl = parseNextPageUrl(res.headers);
  }

  return [...seen.values()];
}

export class GitHubRelayClient {
  readonly owner: string;
  readonly repo: string;
  branch: string;
  readonly customBranchLocked: boolean;
  readonly allowPublicRepo: boolean;
  private pat: string;
  private readonly transport: HttpTransport;
  private readonly onAuthRefresh?: () => Promise<string | null>;
  onRateLimitWait?: (waitSec: number) => void;
  private readonly sleepFn: (ms: number) => Promise<void>;

  constructor(cfg: GitHubRelayClientConfig) {
    this.owner = cfg.owner;
    this.repo = cfg.repo;
    this.branch = cfg.branch.trim() || "main";
    this.customBranchLocked = Boolean(cfg.customBranchLocked);
    this.allowPublicRepo = Boolean(cfg.allowPublicRepo);
    this.pat = cfg.pat.trim();
    this.transport = cfg.transport;
    this.onAuthRefresh = cfg.onAuthRefresh;
    this.onRateLimitWait = cfg.onRateLimitWait;
    this.sleepFn = cfg.sleepFn ?? defaultSleep;
  }

  buildCommitUrl(commitSha: string): string {
    return `https://github.com/${encodeURIComponent(this.owner)}/${encodeURIComponent(this.repo)}/commit/${encodeURIComponent(commitSha)}`;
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

    let refreshedOnce = false;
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
        if (!refreshedOnce && this.onAuthRefresh) {
          refreshedOnce = true;
          const nextToken = await this.onAuthRefresh();
          if (nextToken && nextToken.trim()) {
            this.pat = nextToken.trim();
            continue;
          }
        }
        throw new VaultRelayError("auth", "Invalid or expired GitHub sign-in", 401);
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
          const waitSec = Math.min(30, Math.max(1, Number.isFinite(parsedSec) ? parsedSec : 3 * rateRetries));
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
          throw new VaultRelayError("rate-limit", "GitHub hourly limit reached — try again shortly", 403);
        }
        throw new VaultRelayError(
          "forbidden",
          method === "GET"
            ? "Access denied — grant 'Contents: Read and write' for this repository on GitHub"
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
      throw new VaultRelayError("not-found", `Repository '${this.owner}/${this.repo}' not found or not granted`, 404);
    }
    if (res.status >= 400) {
      throw new VaultRelayError("api", `GitHub HTTP ${res.status}`, res.status);
    }

    const data = asRecord(res.json);
    const perms = asRecord(data.permissions);
    const rem = getHeaderValue(res.headers, "x-ratelimit-remaining");
    const lim = getHeaderValue(res.headers, "x-ratelimit-limit");

    return {
      fullName: typeof data.full_name === "string" && data.full_name ? data.full_name : `${this.owner}/${this.repo}`,
      isPrivate: Boolean(data.private),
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
      throw new VaultRelayError("not-found", `Repository '${this.owner}/${this.repo}' not found or not granted`, 404);
    }
    if (repoRes.status >= 400) {
      throw new VaultRelayError("api", `GitHub HTTP ${repoRes.status}`, repoRes.status);
    }

    const repoInfo = asRecord(repoRes.json);
    const isPrivate = Boolean(repoInfo.private);
    if (!isPrivate && !this.allowPublicRepo) {
      throw new VaultRelayError(
        "public-repo-blocked",
        "Public repository blocked — anyone online could read your notes. Make this repository Private on GitHub, or allow public sync in Advanced settings."
      );
    }

    const defBranch =
      typeof repoInfo.default_branch === "string" && repoInfo.default_branch.trim()
        ? repoInfo.default_branch.trim()
        : "main";
    if (!this.customBranchLocked) {
      this.branch = defBranch;
    }

    // Never trust repoInfo.size === 0 (GitHub measures size in KB asynchronously, so small repos report 0 KB!).
    // Truly empty 0-commit repositories are authoritatively detected via HTTP 409 / 404 on /git/ref/heads/<branch>.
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

    const refBody = asRecord(refRes.json);
    const refObj = asRecord(refBody.object);
    const headCommitSha = typeof refObj.sha === "string" ? refObj.sha : "";
    if (!headCommitSha) {
      throw new VaultRelayError("api", "Incomplete branch response from GitHub");
    }

    const commitRes = await this.request("GET", `${this.repoBase}/git/commits/${headCommitSha}`);
    if (commitRes.status >= 400) {
      throw new VaultRelayError("api", `Could not read cloud state (HTTP ${commitRes.status})`);
    }
    const commitBody = asRecord(commitRes.json);
    const commitTree = asRecord(commitBody.tree);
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
      isPrivate,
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
    if (treeRes.status === 422) {
      throw new VaultRelayError("stale-blob", "Temporary upload cache expired", 422);
    }
    const treeBody = asRecord(treeRes.json);
    if (treeRes.status >= 400 || typeof treeBody.sha !== "string") {
      throw new VaultRelayError("api", `Could not save cloud snapshot (HTTP ${treeRes.status})`, treeRes.status);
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

    if (refRes.status === 422) {
      throw new VaultRelayError("non-fast-forward", "Another device synced at the same moment", 422);
    }
    if (refRes.status >= 400) {
      throw new VaultRelayError("api", `Could not update cloud branch (HTTP ${refRes.status})`, refRes.status);
    }

    return newCommitSha;
  }
}
