import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  base64ToBytes,
  bytesToBase64,
  bytesToUtf8,
  findCaseCollisions,
  gitBlobSha1,
  isProtectedPath,
  normalizeVaultPath,
  parseRepoSlug,
  utf8ToBytes
} from "../src/crypto-git.ts";
import {
  DEFAULT_GITHUB_APP_CLIENT_ID,
  GitHubRelayClient,
  type HttpRequestOptions,
  type HttpResponseResult,
  VaultRelayError,
  buildPrefilledGitHubAppUrl,
  createGitHubPrivateRepo,
  fetchGitHubUser,
  listGitHubRepos,
  parseAppSlugInput,
  pollGitHubDeviceFlowToken,
  refreshGitHubDeviceToken,
  startGitHubDeviceFlow
} from "../src/github-api.ts";
import { decodePairingInput, encodePairingUri, generateQrSvg } from "../src/qr-svg.ts";
import {
  type LocalFileStat,
  type VaultStoragePort,
  countPendingLocalChanges,
  runThreeStepSync,
  undoOverwriteFromGitHub
} from "../src/sync-engine.ts";
import {
  DEFAULT_VAULT_RELAY_DATA,
  type VaultRelayData,
  createDefaultDeviceConfig
} from "../src/types.ts";

class MemoryVault implements VaultStoragePort {
  readonly files = new Map<string, { bytes: Uint8Array; mtime: number }>();
  readonly trashed: string[] = [];
  private clock = 1_700_000_000_000;

  putText(filePath: string, content: string): void {
    this.clock += 10;
    this.files.set(filePath, { bytes: utf8ToBytes(content), mtime: this.clock });
  }

  getText(filePath: string): string | undefined {
    const entry = this.files.get(filePath);
    return entry ? bytesToUtf8(entry.bytes) : undefined;
  }

  async listFiles(includeObsidianConfig: boolean): Promise<LocalFileStat[]> {
    const out: LocalFileStat[] = [];
    for (const [filePath, v] of this.files.entries()) {
      if (!includeObsidianConfig && filePath.startsWith(".obsidian/")) continue;
      out.push({ path: filePath, mtime: v.mtime, size: v.bytes.byteLength });
    }
    return out;
  }

  async readBinary(filePath: string): Promise<Uint8Array> {
    const entry = this.files.get(filePath);
    if (!entry) throw new Error(`ENOENT: ${filePath}`);
    return new Uint8Array(entry.bytes);
  }

  async writeBinary(filePath: string, bytes: Uint8Array): Promise<LocalFileStat> {
    this.clock += 10;
    const copy = new Uint8Array(bytes);
    this.files.set(filePath, { bytes: copy, mtime: this.clock });
    return { path: filePath, mtime: this.clock, size: copy.byteLength };
  }

  async trashFile(filePath: string): Promise<void> {
    if (this.files.has(filePath)) {
      this.files.delete(filePath);
      this.trashed.push(filePath);
    }
  }

  async exists(filePath: string): Promise<boolean> {
    return this.files.has(filePath);
  }
}

class FakeGitHubServer {
  isEmpty = false;
  isPrivate = true;
  defaultBranch = "main";
  headCommitSha = "commit-initial-1";
  headTreeSha = "tree-initial-1";
  blobs = new Map<string, Uint8Array>();
  trees = new Map<string, Map<string, string>>();
  commits = new Map<string, { treeSha: string; message: string; parents: string[] }>();
  createdRepos: Array<{ name: string; private: boolean }> = [];
  devicePollCount = 0;
  lastDeviceCodeBody: any = null;
  lastRefreshBody: any = null;
  returnGitHubAppToken = false;
  rejectExpiredToken = "";
  secondaryRateLimitNextUploads = 0;
  forceZeroRepoSize = false;

  uploadBlobCalls = 0;
  downloadBlobCalls = 0;
  failAfterDownloads: number | null = null;
  failAfterUploads: number | null = null;
  onBeforePatchRef?: () => Promise<void>;

  constructor() {
    this.trees.set(this.headTreeSha, new Map());
    this.commits.set(this.headCommitSha, {
      treeSha: this.headTreeSha,
      message: "init",
      parents: []
    });
  }

  async putRemoteText(filePath: string, text: string): Promise<string> {
    const bytes = utf8ToBytes(text);
    const sha = await gitBlobSha1(bytes);
    this.blobs.set(sha, bytes);
    const current = new Map(this.trees.get(this.headTreeSha) || []);
    current.set(filePath, sha);
    const nextTree = `tree-${this.trees.size + 1}`;
    const nextCommit = `commit-${this.commits.size + 1}`;
    this.trees.set(nextTree, current);
    this.commits.set(nextCommit, {
      treeSha: nextTree,
      message: `remote edit ${filePath}`,
      parents: [this.headCommitSha]
    });
    this.headTreeSha = nextTree;
    this.headCommitSha = nextCommit;
    this.isEmpty = false;
    return sha;
  }

  getRemoteText(filePath: string): string | undefined {
    const sha = this.trees.get(this.headTreeSha)?.get(filePath);
    if (!sha) return undefined;
    const bytes = this.blobs.get(sha);
    return bytes ? bytesToUtf8(bytes) : undefined;
  }

  readonly transport = async (req: HttpRequestOptions): Promise<HttpResponseResult> => {
    const u = new URL(req.url);
    const p = u.pathname;
    const body = req.body ? JSON.parse(req.body) : undefined;
    const reply = (
      status: number,
      json: any,
      extraHeaders: Record<string, string> = {}
    ): HttpResponseResult => ({
      status,
      headers: {
        "x-ratelimit-remaining": "4990",
        "x-ratelimit-limit": "5000",
        ...extraHeaders
      },
      text: JSON.stringify(json),
      json
    });

    if (
      this.rejectExpiredToken &&
      req.headers.Authorization === `Bearer ${this.rejectExpiredToken}`
    ) {
      return reply(401, { message: "Bad credentials" });
    }

    if (req.method === "POST" && p === "/login/device/code") {
      this.lastDeviceCodeBody = body;
      return reply(200, {
        device_code: "dev_code_123",
        user_code: "WDJB-MJHT",
        verification_uri: "https://github.com/login/device",
        expires_in: 900,
        interval: 5
      });
    }

    if (req.method === "POST" && p === "/login/oauth/access_token") {
      if (body?.grant_type === "refresh_token") {
        this.lastRefreshBody = body;
        return reply(200, {
          access_token: "ghu_refreshedToken888",
          refresh_token: "ghr_rotatedRefreshToken999",
          expires_in: 28800,
          token_type: "bearer"
        });
      }
      this.devicePollCount++;
      if (this.devicePollCount === 1) return reply(200, { error: "authorization_pending" });
      if (this.devicePollCount === 2) return reply(200, { error: "slow_down", interval: 10 });
      if (this.returnGitHubAppToken) {
        return reply(200, {
          access_token: "ghu_githubAppUserToken777",
          refresh_token: "ghr_initialRefreshToken777",
          expires_in: 28800,
          token_type: "bearer",
          scope: ""
        });
      }
      return reply(200, { access_token: "gho_deviceFlowToken999", token_type: "bearer", scope: "" });
    }

    if (req.method === "GET" && p === "/user") {
      return reply(200, { login: "vault-user" });
    }

    if (req.method === "GET" && p === "/user/installations") {
      return reply(200, {
        total_count: 1,
        installations: [{ id: 4242, app_slug: "vault-relay-user42" }]
      });
    }

    if (req.method === "GET" && p === "/user/installations/4242/repositories") {
      return reply(200, {
        total_count: 1,
        repositories: [{ full_name: "alann/vault", private: true, default_branch: "master" }]
      });
    }

    if (req.method === "GET" && p === "/user/repos") {
      return reply(200, [
        { full_name: "alann/vault", private: this.isPrivate, default_branch: this.defaultBranch },
        { full_name: "alann/public-demo", private: false, default_branch: "main" }
      ]);
    }

    if (req.method === "POST" && p === "/user/repos") {
      if (req.headers.Authorization === "Bearer single_repo_pat") {
        return reply(403, { message: "Resource not accessible by personal access token" });
      }
      this.createdRepos.push({ name: body.name, private: Boolean(body.private) });
      return reply(201, {
        full_name: `alann/${body.name}`,
        private: Boolean(body.private),
        default_branch: "main"
      });
    }

    // Repository endpoints
    if (req.method === "GET" && p === "/repos/alann/vault") {
      return reply(200, {
        full_name: "alann/vault",
        private: this.isPrivate,
        default_branch: this.defaultBranch,
        size: this.forceZeroRepoSize || this.isEmpty ? 0 : 42,
        permissions: { push: true, pull: true }
      });
    }

    if (req.method === "GET" && p === `/repos/alann/vault/git/ref/heads/${this.defaultBranch}`) {
      if (this.isEmpty) return reply(409, { message: "Git Repository is empty." });
      return reply(200, { object: { sha: this.headCommitSha } });
    }

    if (req.method === "GET" && p.startsWith("/repos/alann/vault/git/commits/")) {
      const cSha = p.split("/").pop()!;
      const c = this.commits.get(cSha);
      if (!c) return reply(404, { message: "Not Found" });
      return reply(200, { sha: cSha, tree: { sha: c.treeSha } });
    }

    if (req.method === "GET" && p.startsWith("/repos/alann/vault/git/trees/")) {
      const tSha = p.split("/").pop()!;
      const t = this.trees.get(tSha);
      if (!t) return reply(404, { message: "Not Found" });
      const tree = [...t.entries()].map(([filePath, sha]) => ({
        path: filePath,
        mode: "100644",
        type: "blob",
        sha
      }));
      return reply(200, { sha: tSha, truncated: false, tree });
    }

    if (req.method === "GET" && p.startsWith("/repos/alann/vault/git/blobs/")) {
      if (this.failAfterDownloads !== null && this.downloadBlobCalls >= this.failAfterDownloads) {
        throw new Error("net::ERR_INTERNET_DISCONNECTED");
      }
      this.downloadBlobCalls++;
      const bSha = p.split("/").pop()!;
      const bytes = this.blobs.get(bSha);
      if (!bytes) return reply(404, { message: "Blob not found" });
      const rawB64 = bytesToBase64(bytes).replace(/(.{60})/g, "$1\n");
      return reply(200, { sha: bSha, content: rawB64, encoding: "base64" });
    }

    if (req.method === "POST" && p === "/repos/alann/vault/git/blobs") {
      if (this.isEmpty) return reply(409, { message: "Git Repository is empty." });
      if (this.secondaryRateLimitNextUploads > 0) {
        this.secondaryRateLimitNextUploads--;
        return reply(
          403,
          { message: "You have exceeded a secondary rate limit. Please wait a few minutes." },
          { "retry-after": "2" }
        );
      }
      if (this.failAfterUploads !== null && this.uploadBlobCalls >= this.failAfterUploads) {
        throw new Error("net::ERR_NETWORK_CHANGED");
      }
      this.uploadBlobCalls++;
      const bytes = base64ToBytes(body.content);
      const sha = await gitBlobSha1(bytes);
      this.blobs.set(sha, bytes);
      return reply(201, { sha });
    }

    if (req.method === "PUT" && p.startsWith("/repos/alann/vault/contents/")) {
      const relPath = decodeURIComponent(p.slice("/repos/alann/vault/contents/".length));
      const bytes = base64ToBytes(body.content);
      const blobSha = await gitBlobSha1(bytes);
      this.blobs.set(blobSha, bytes);
      const nextTree = `tree-${this.trees.size + 1}`;
      const nextCommit = `commit-${this.commits.size + 1}`;
      this.trees.set(nextTree, new Map([[relPath, blobSha]]));
      this.commits.set(nextCommit, {
        treeSha: nextTree,
        message: body.message,
        parents: []
      });
      this.headTreeSha = nextTree;
      this.headCommitSha = nextCommit;
      this.isEmpty = false;
      return reply(201, {
        content: { sha: blobSha },
        commit: { sha: nextCommit, tree: { sha: nextTree } }
      });
    }

    if (req.method === "POST" && p === "/repos/alann/vault/git/trees") {
      const base = new Map(this.trees.get(body.base_tree) || []);
      for (const item of body.tree) {
        if (item.sha === null) {
          if (!base.has(item.path)) return reply(422, { message: "Invalid deletion" });
          base.delete(item.path);
        } else {
          if (!this.blobs.has(item.sha)) return reply(422, { message: "Missing blob sha" });
          base.set(item.path, item.sha);
        }
      }
      const nextTree = `tree-${this.trees.size + 1}`;
      this.trees.set(nextTree, base);
      return reply(201, { sha: nextTree });
    }

    if (req.method === "POST" && p === "/repos/alann/vault/git/commits") {
      const nextCommit = `commit-${this.commits.size + 1}`;
      this.commits.set(nextCommit, {
        treeSha: body.tree,
        message: body.message,
        parents: body.parents
      });
      return reply(201, { sha: nextCommit });
    }

    if (req.method === "PATCH" && p === `/repos/alann/vault/git/refs/heads/${this.defaultBranch}`) {
      if (this.onBeforePatchRef) {
        const hook = this.onBeforePatchRef;
        this.onBeforePatchRef = undefined;
        await hook();
      }
      const targetCommit = this.commits.get(body.sha);
      if (!targetCommit || !targetCommit.parents.includes(this.headCommitSha)) {
        return reply(422, { message: "Update is not a fast forward" });
      }
      this.headCommitSha = body.sha;
      this.headTreeSha = targetCommit.treeSha;
      return reply(200, { object: { sha: this.headCommitSha } });
    }

    return reply(404, { message: `Unhandled ${req.method} ${p}` });
  };
}

function createFreshData(): VaultRelayData {
  return {
    ...DEFAULT_VAULT_RELAY_DATA,
    repo: "alann/vault",
    branch: "main",
    customBranchLocked: false,
    allowPublicRepo: false,
    lastKnownPrivate: null,
    lastSyncedSha: {},
    localHashCache: {},
    uploadedBlobCache: {},
    recentOverwrites: []
  };
}

describe("Vault Relay v3.2 — Self-Owned Auth, Crypto, NFC & QR Pairing", () => {
  it("computes exact Git blob SHA-1 matching git hash-object & round-trips large Base64", async () => {
    assert.equal(
      await gitBlobSha1(new Uint8Array(0)),
      "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391"
    );

    const sample = "Unicode UTF-8 Vault Relay v3.2 check — Tiếng Việt & English!\n";
    const expectedGitSha = execFileSync("git", ["hash-object", "--stdin"], {
      input: sample
    })
      .toString("utf8")
      .trim();
    assert.equal(await gitBlobSha1(utf8ToBytes(sample)), expectedGitSha);

    const big = new Uint8Array(120_000);
    for (let i = 0; i < big.length; i++) big[i] = (i * 29 + 3) & 0xff;
    assert.deepEqual(base64ToBytes(bytesToBase64(big)), big);
  });

  it("enforces hard path locks, NFC normalization, and case-collision detection", () => {
    // Strictly zero hardcoded author Client ID or shared App slug!
    assert.equal(DEFAULT_GITHUB_APP_CLIENT_ID, "");
    const devCfg = createDefaultDeviceConfig(true);
    assert.equal(devCfg.oauthClientId, "");
    assert.equal(devCfg.githubAppSlug, "");

    assert.equal(
      parseAppSlugInput("https://github.com/settings/apps/my-custom-vault-app"),
      "my-custom-vault-app"
    );
    assert.equal(
      parseAppSlugInput("https://github.com/apps/vault-relay-bob/installations/new"),
      "vault-relay-bob"
    );
    const prefilledUrl = buildPrefilledGitHubAppUrl("vault-relay-bob");
    assert.ok(prefilledUrl.includes("name=vault-relay-bob"));
    assert.ok(prefilledUrl.includes("public=false"));
    assert.ok(prefilledUrl.includes("url=https://obsidian.md"));

    // macOS/iOS APFS NFD decomposed Vietnamese filename unifies with NFC
    const nfd = "Ghi chú/Tiếng Việt.md".normalize("NFD");
    const nfc = "Ghi chú/Tiếng Việt.md".normalize("NFC");
    assert.notEqual(nfd, nfc);
    assert.equal(normalizeVaultPath(nfd), nfc);

    const collisions = findCaseCollisions(["Notes/Todo.md", "Notes/todo.md", "Unique.md"]);
    assert.deepEqual([...collisions].sort(), ["Notes/Todo.md", "Notes/todo.md"]);

    assert.deepEqual(parseRepoSlug("https://github.com/user/my-vault.git/"), {
      owner: "user",
      repo: "my-vault",
      normalized: "user/my-vault"
    });
    assert.equal(normalizeVaultPath("../secret.txt"), null);
    assert.equal(isProtectedPath(".obsidian/plugins/vault-relay/data.json", true), true);
    assert.equal(isProtectedPath(".obsidian/workspace.json", true), true);
    assert.equal(isProtectedPath(".obsidian/workspace-mobile.json", true), true);
    assert.equal(isProtectedPath(".obsidian/hotkeys.json", false), true);
    assert.equal(isProtectedPath(".obsidian/hotkeys.json", true), false);
    assert.equal(isProtectedPath(".trash/old.md", true), true);
  });

  it("supports GitHub App Device Flow, ghr_ client-side refresh without client_secret, and app_slug capture", async () => {
    const server = new FakeGitHubServer();
    server.returnGitHubAppToken = true;

    const flow = await startGitHubDeviceFlow("Iv23li_github_app", server.transport);
    assert.equal(flow.userCode, "WDJB-MJHT");
    assert.deepEqual(server.lastDeviceCodeBody, { client_id: "Iv23li_github_app" });

    const p1 = await pollGitHubDeviceFlowToken("Iv23li_github_app", flow.deviceCode, server.transport);
    assert.deepEqual(p1, { status: "pending" });

    const p2 = await pollGitHubDeviceFlowToken("Iv23li_github_app", flow.deviceCode, server.transport);
    assert.deepEqual(p2, { status: "slow_down", interval: 10 });

    const p3 = await pollGitHubDeviceFlowToken("Iv23li_github_app", flow.deviceCode, server.transport);
    assert.deepEqual(p3, {
      status: "authorized",
      accessToken: "ghu_githubAppUserToken777",
      refreshToken: "ghr_initialRefreshToken777",
      expiresIn: 28800
    });

    // Refresh 8h ghu_ token client-side WITHOUT client_secret!
    const refreshed = await refreshGitHubDeviceToken(
      "Iv23li_github_app",
      "ghr_initialRefreshToken777",
      server.transport
    );
    assert.equal(refreshed.accessToken, "ghu_refreshedToken888");
    assert.equal(refreshed.refreshToken, "ghr_rotatedRefreshToken999");
    assert.deepEqual(server.lastRefreshBody, {
      client_id: "Iv23li_github_app",
      grant_type: "refresh_token",
      refresh_token: "ghr_initialRefreshToken777"
    });

    const login = await fetchGitHubUser("ghu_githubAppUserToken777", server.transport);
    assert.equal(login, "vault-user");

    let capturedSlug = "";
    const appRepos = await listGitHubRepos(
      "ghu_githubAppUserToken777",
      server.transport,
      (slug) => {
        capturedSlug = slug;
      }
    );
    assert.equal(capturedSlug, "vault-relay-user42");
    assert.deepEqual(appRepos, [
      { fullName: "alann/vault", isPrivate: true, defaultBranch: "master" }
    ]);

    const created = await createGitHubPrivateRepo("my-private-notes", "gho_oauth_token", server.transport);
    assert.equal(created.fullName, "alann/my-private-notes");
    assert.equal(created.isPrivate, true);

    await assert.rejects(
      () => createGitHubPrivateRepo("another-vault", "single_repo_pat", server.transport),
      (err: unknown) => err instanceof VaultRelayError && err.kind === "forbidden"
    );
  });

  it("generates zero-dependency SVG QR codes (including V13+ refresh tokens) scannable by real optical decoders", () => {
    const uri = encodePairingUri({
      repo: "organization-workspace/my-personal-obsidian-knowledge-vault",
      branch: "main",
      customBranchLocked: false,
      authMethod: "oauth-device",
      oauthClientId: "Iv23liAbCdEfGhIjKlMn",
      githubAppSlug: "vault-relay-custom99",
      pat: "ghu_11ABCDEFG0123456789abcdefghijk012345",
      refreshToken:
        "ghr_1B7a2e77838347a7e420ce178f2e7c6912e169246c34efb1234567890abcdefghijklmnop",
      tokenExpiresAt: 1_800_000_000_000
    });
    const svg = generateQrSvg(uri, 300);
    assert.ok(svg.startsWith("<svg ") && svg.includes("<path d=\"M"));

    const decoded = decodePairingInput(uri);
    assert.equal(decoded?.repo, "organization-workspace/my-personal-obsidian-knowledge-vault");
    assert.equal(decoded?.githubAppSlug, "vault-relay-custom99");
    assert.equal(
      decoded?.refreshToken,
      "ghr_1B7a2e77838347a7e420ce178f2e7c6912e169246c34efb1234567890abcdefghijklmnop"
    );
    assert.equal(decoded?.tokenExpiresAt, 1_800_000_000_000);

    const hasRsvg = spawnSync("which", ["rsvg-convert"]).status === 0;
    const hasZbar = spawnSync("which", ["zbarimg"]).status === 0;
    if (hasRsvg && hasZbar) {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vr-qr-"));
      const svgPath = path.join(tmpDir, "pair.svg");
      const pngPath = path.join(tmpDir, "pair.png");
      try {
        fs.writeFileSync(svgPath, svg);
        execFileSync("rsvg-convert", [svgPath, "-o", pngPath]);
        const scanned = execFileSync("zbarimg", ["--quiet", "--raw", pngPath]).toString("utf8").trim();
        assert.equal(scanned, uri);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    }
  });
});

describe("Vault Relay v3.0 — Auto-Branch, Public Repo Gate & Active-Node Sync", () => {
  it("auto-detects 'master' default branch without user configuration", async () => {
    const server = new FakeGitHubServer();
    server.defaultBranch = "master";
    await server.putRemoteText("Welcome.md", "From master branch");

    const vault = new MemoryVault();
    vault.putText("NewNote.md", "Pushed seamlessly to master");

    const data = createFreshData();
    assert.equal(data.branch, "main"); // User never changed default "main"!

    const client = new GitHubRelayClient({
      owner: "alann",
      repo: "vault",
      branch: data.branch,
      customBranchLocked: data.customBranchLocked,
      allowPublicRepo: data.allowPublicRepo,
      pat: "ghp_test",
      transport: server.transport
    });

    const snap = await runThreeStepSync({
      data,
      device: createDefaultDeviceConfig(false),
      vault,
      client,
      saveData: async () => {}
    });

    assert.equal(data.branch, "master");
    assert.equal(snap.pulledCount, 1);
    assert.equal(snap.pushedCount, 1);
    assert.equal(vault.getText("Welcome.md"), "From master branch");
    assert.equal(server.getRemoteText("NewNote.md"), "Pushed seamlessly to master");
  });

  it("blocks syncing to a Public repository by default before any note is uploaded", async () => {
    const server = new FakeGitHubServer();
    server.isPrivate = false; // Accidental Public repo!

    const vault = new MemoryVault();
    vault.putText("SecretJournal.md", "Must never leak to a public repo");

    const data = createFreshData();
    const client = new GitHubRelayClient({
      owner: "alann",
      repo: "vault",
      branch: "main",
      customBranchLocked: false,
      allowPublicRepo: false,
      pat: "ghp_test",
      transport: server.transport
    });

    await assert.rejects(
      () =>
        runThreeStepSync({
          data,
          device: createDefaultDeviceConfig(true),
          vault,
          client,
          saveData: async () => {}
        }),
      (err: unknown) => err instanceof VaultRelayError && err.kind === "public-repo-blocked"
    );

    assert.equal(server.uploadBlobCalls, 0);
    assert.equal(server.getRemoteText("SecretJournal.md"), undefined);
    assert.equal(data.lastKnownPrivate, false);
  });

  it("enforces Active-Node-Wins + 1-tap Restore + concurrent 422 auto-rebase + 4G resume", async () => {
    const server = new FakeGitHubServer();
    const baseSha = await server.putRemoteText("Daily/Today.md", "Initial");

    const laptopVault = new MemoryVault();
    laptopVault.putText("Daily/Today.md", "Laptop active version");

    const data = createFreshData();
    data.lastSyncedSha["Daily/Today.md"] = baseSha;

    // Mobile edited Daily/Today.md AND pushes MobileLive.md concurrently right before Laptop commits!
    await server.putRemoteText("Daily/Today.md", "Mobile 500-word note");
    server.onBeforePatchRef = async () => {
      await server.putRemoteText("MobileLive.md", "Concurrent push");
    };

    const client = new GitHubRelayClient({
      owner: "alann",
      repo: "vault",
      branch: "main",
      pat: "ghp_test",
      transport: server.transport
    });

    const snap = await runThreeStepSync({
      data,
      device: createDefaultDeviceConfig(false),
      vault: laptopVault,
      client,
      saveData: async () => {}
    });

    assert.equal(snap.pulledCount, 1);
    assert.equal(laptopVault.getText("MobileLive.md"), "Concurrent push");
    assert.equal(server.getRemoteText("Daily/Today.md"), "Laptop active version");
    assert.equal(snap.overwrites.length, 1);

    // 1-tap Restore brings back Mobile's 500-word note
    await undoOverwriteFromGitHub({
      overwriteId: data.recentOverwrites[0].id,
      data,
      device: createDefaultDeviceConfig(false),
      vault: laptopVault,
      client,
      saveData: async () => {}
    });
    assert.equal(laptopVault.getText("Daily/Today.md"), "Mobile 500-word note");
    assert.equal(server.getRemoteText("Daily/Today.md"), "Mobile 500-word note");
    assert.equal(await countPendingLocalChanges(data, laptopVault), 0);
  });

  it("pauses once on populated 2nd device first sync and honors prefer-cloud safely", async () => {
    const server = new FakeGitHubServer();
    await server.putRemoteText("Welcome.md", "Important Cloud Welcome Note");
    await server.putRemoteText("CloudOnly.md", "Existing Cloud Note");

    const phoneVault = new MemoryVault();
    phoneVault.putText("Welcome.md", "Default Obsidian Mobile Template");
    phoneVault.putText("PhoneDraft.md", "Quick note jotted before pairing");

    const data = createFreshData();
    const client = new GitHubRelayClient({
      owner: "alann",
      repo: "vault",
      branch: "main",
      pat: "ghp_test",
      transport: server.transport
    });

    let emittedGateSnap: any = null;
    await assert.rejects(
      () =>
        runThreeStepSync({
          data,
          device: createDefaultDeviceConfig(true),
          vault: phoneVault,
          client,
          saveData: async () => {},
          onProgress: (s) => {
            emittedGateSnap = s;
          }
        }),
      (err: unknown) => err instanceof VaultRelayError && err.kind === "first-sync-gate"
    );

    assert.equal(emittedGateSnap?.stage, "first-sync-choice");
    assert.deepEqual(emittedGateSnap?.firstSyncConflicts, ["Welcome.md"]);
    assert.equal(server.uploadBlobCalls, 0);

    // User taps "Use Cloud Version": local Welcome.md moves safely to Trash, Cloud Welcome.md downloads,
    // and local-only PhoneDraft.md still uploads!
    const snap = await runThreeStepSync({
      data,
      device: createDefaultDeviceConfig(true),
      vault: phoneVault,
      client,
      firstSyncStrategy: "prefer-cloud",
      saveData: async () => {}
    });

    assert.equal(snap.pulledCount, 2);
    assert.equal(snap.pushedCount, 1);
    assert.deepEqual(phoneVault.trashed, ["Welcome.md"]);
    assert.equal(phoneVault.getText("Welcome.md"), "Important Cloud Welcome Note");
    assert.equal(phoneVault.getText("CloudOnly.md"), "Existing Cloud Note");
    assert.equal(server.getRemoteText("PhoneDraft.md"), "Quick note jotted before pairing");
  });

  it("auto-refreshes expired 401 tokens, backs off on 403 Secondary Rate Limits, unifies NFD/NFC, and skips case-duplicates", async () => {
    const server = new FakeGitHubServer();
    server.rejectExpiredToken = "ghu_expired_8h_token";
    server.secondaryRateLimitNextUploads = 1;

    // Cloud has NFC Vietnamese filename + uppercase Todo.md
    const nfcVi = "Ghi chú/Tiếng Việt.md".normalize("NFC");
    const nfdVi = "Ghi chú/Tiếng Việt.md".normalize("NFD");
    await server.putRemoteText(nfcVi, "Same content across macOS and Windows");
    await server.putRemoteText("Notes/Todo.md", "Cloud uppercase Todo");

    const macVault = new MemoryVault();
    // macOS APFS lists path in decomposed NFD with identical content -> must NOT re-upload or duplicate!
    macVault.putText(nfdVi, "Same content across macOS and Windows");
    // Case-only collision on local -> must skip both Notes/Todo.md and Notes/todo.md safely!
    macVault.putText("Notes/todo.md", "Local lowercase todo");
    macVault.putText("FreshNote.md", "Uploaded after 401 refresh + secondary rate limit retry");

    let rateWaitReported = 0;
    let authRefreshCalls = 0;
    const client = new GitHubRelayClient({
      owner: "alann",
      repo: "vault",
      branch: "main",
      pat: "ghu_expired_8h_token",
      transport: server.transport,
      sleepFn: async () => {},
      onRateLimitWait: (sec) => {
        rateWaitReported = sec;
      },
      onAuthRefresh: async () => {
        authRefreshCalls++;
        const r = await refreshGitHubDeviceToken("Iv23li_app", "ghr_valid", server.transport);
        return r.accessToken;
      }
    });

    const data = createFreshData();
    const snap = await runThreeStepSync({
      data,
      device: createDefaultDeviceConfig(false),
      vault: macVault,
      client,
      sleepFn: async () => {},
      saveData: async () => {}
    });

    assert.equal(authRefreshCalls, 1);
    assert.equal(rateWaitReported, 2);
    assert.equal(snap.pulledCount, 0); // NFD matched NFC SHA-1 cleanly!
    assert.equal(snap.pushedCount, 1); // Only FreshNote.md uploaded
    assert.deepEqual(snap.caseCollisionPaths, ["Notes/Todo.md", "Notes/todo.md"]);
    assert.equal(macVault.getText("Notes/todo.md"), "Local lowercase todo");
    assert.equal(server.getRemoteText("Notes/Todo.md"), "Cloud uppercase Todo");
    assert.equal(
      server.getRemoteText("FreshNote.md"),
      "Uploaded after 401 refresh + secondary rate limit retry"
    );
  });

  it("pulls new cloud files even when GitHub lags with repo.size === 0 AND busts 60s GET HTTP caches", async () => {
    const server = new FakeGitHubServer();
    // Simulate GitHub returning size: 0 KB on a tiny newly-created repo!
    server.forceZeroRepoSize = true;
    await server.putRemoteText("Untitled.md", "4b!");

    // Wrap server.transport in an aggressive 60s HTTP cache that returns stale GET responses
    // if URLs are not cache-busted OR lack Cache-Control: no-cache!
    const aggressiveGetCache = new Map<string, HttpResponseResult>();
    const cachedTransport = async (req: HttpRequestOptions): Promise<HttpResponseResult> => {
      if (req.method === "GET") {
        assert.equal(req.headers["Cache-Control"], "no-cache");
        assert.equal(req.headers.Pragma, "no-cache");
        if (aggressiveGetCache.has(req.url)) {
          return aggressiveGetCache.get(req.url)!;
        }
        const fresh = await server.transport(req);
        aggressiveGetCache.set(req.url, fresh);
        return fresh;
      }
      return server.transport(req);
    };

    const laptopVault = new MemoryVault();
    const data = createFreshData();
    const client = new GitHubRelayClient({
      owner: "alann",
      repo: "vault",
      branch: "main",
      pat: "gho_oauth_token",
      transport: cachedTransport
    });

    // Sync #1: Pulls Untitled.md despite repo.size === 0!
    const snap1 = await runThreeStepSync({
      data,
      device: createDefaultDeviceConfig(false),
      vault: laptopVault,
      client,
      saveData: async () => {}
    });
    assert.equal(snap1.pulledCount, 1);
    assert.equal(laptopVault.getText("Untitled.md"), "4b!");

    // Immediately create a brand-new file on GitHub web UI (< 1s later, while 60s cache is hot & size === 0!)
    await server.putRemoteText("AddedOnGitHubWeb.md", "Pulled instantly with zero cache lag!");

    const snap2 = await runThreeStepSync({
      data,
      device: createDefaultDeviceConfig(false),
      vault: laptopVault,
      client,
      saveData: async () => {}
    });
    assert.equal(snap2.pulledCount, 1);
    assert.equal(laptopVault.getText("AddedOnGitHubWeb.md"), "Pulled instantly with zero cache lag!");
    assert.equal(laptopVault.trashed.length, 0);
  });

  it("supports standard Ov23li... OAuth Apps and never trashes local files when remote repo is genuinely empty", async () => {
    const server = new FakeGitHubServer();
    server.isEmpty = true;

    // Standard Ov23li... OAuth App requests 'repo' scope and lists /user/repos cleanly
    const flow = await startGitHubDeviceFlow("Ov23li_standard_oauth", server.transport);
    assert.deepEqual(server.lastDeviceCodeBody, {
      client_id: "Ov23li_standard_oauth",
      scope: "repo"
    });
    assert.ok(flow.deviceCode);

    const vault = new MemoryVault();
    vault.putText("ExistingLocal.md", "Never trash me on an empty remote repo!");
    const data = createFreshData();
    // Even if local had a stale lastSyncedSha matching ExistingLocal.md, an empty remote repo re-pushes instead of trashing!
    data.lastSyncedSha["ExistingLocal.md"] = await gitBlobSha1(
      utf8ToBytes("Never trash me on an empty remote repo!")
    );

    const client = new GitHubRelayClient({
      owner: "alann",
      repo: "vault",
      branch: "main",
      pat: "gho_oauth_token",
      transport: server.transport
    });

    const snap = await runThreeStepSync({
      data,
      device: createDefaultDeviceConfig(false),
      vault,
      client,
      saveData: async () => {}
    });
    assert.equal(vault.trashed.length, 0);
    assert.equal(snap.pushedCount, 1);
    assert.equal(server.getRemoteText("ExistingLocal.md"), "Never trash me on an empty remote repo!");
  });

  it("reports clear Read-only token guidance on 403 Push and calm saved-progress notice on mobile sleep", async () => {
    const server = new FakeGitHubServer();
    await server.putRemoteText("CloudNote.md", "Pull succeeds");

    const readOnlyTransport = async (req: HttpRequestOptions): Promise<HttpResponseResult> => {
      if (req.method !== "GET") {
        return {
          status: 403,
          headers: { "x-ratelimit-remaining": "4999" },
          text: '{"message":"Resource not accessible by personal access token"}',
          json: { message: "Resource not accessible by personal access token" }
        };
      }
      return server.transport(req);
    };

    const vault = new MemoryVault();
    vault.putText("LocalDraft.md", "Needs write permission");
    const data = createFreshData();
    const roClient = new GitHubRelayClient({
      owner: "alann",
      repo: "vault",
      branch: "main",
      pat: "github_pat_readonly",
      transport: readOnlyTransport
    });

    await assert.rejects(
      () =>
        runThreeStepSync({
          data,
          device: createDefaultDeviceConfig(true),
          vault,
          client: roClient,
          saveData: async () => {}
        }),
      (err: unknown) =>
        err instanceof VaultRelayError &&
        err.kind === "forbidden" &&
        err.message.includes("Read-only token")
    );

    // Pull checkpoint was already saved before Push failed!
    assert.equal(vault.getText("CloudNote.md"), "Pull succeeds");

    // Simulate mobile screen sleep dropping connection mid-upload
    server.failAfterUploads = 0;
    const offlineClient = new GitHubRelayClient({
      owner: "alann",
      repo: "vault",
      branch: "main",
      pat: "ghp_valid",
      transport: server.transport
    });

    await assert.rejects(
      () =>
        runThreeStepSync({
          data,
          device: createDefaultDeviceConfig(true),
          vault,
          client: offlineClient,
          saveData: async () => {}
        }),
      (err: unknown) =>
        err instanceof VaultRelayError &&
        err.kind === "offline" &&
        err.message.includes("progress saved")
    );
  });
});
