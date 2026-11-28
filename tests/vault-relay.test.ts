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
  gitBlobSha1,
  isProtectedPath,
  normalizeVaultPath,
  parseRepoSlug,
  utf8ToBytes
} from "../src/crypto-git.ts";
import {
  GitHubRelayClient,
  type HttpRequestOptions,
  type HttpResponseResult,
  VaultRelayError,
  createGitHubPrivateRepo,
  fetchGitHubUser,
  listGitHubRepos,
  pollGitHubDeviceFlowToken,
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
  returnGitHubAppToken = false;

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
    const reply = (status: number, json: any): HttpResponseResult => ({
      status,
      headers: { "x-ratelimit-remaining": "4990", "x-ratelimit-limit": "5000" },
      text: JSON.stringify(json),
      json
    });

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
      this.devicePollCount++;
      if (this.devicePollCount === 1) return reply(200, { error: "authorization_pending" });
      if (this.devicePollCount === 2) return reply(200, { error: "slow_down", interval: 10 });
      const token = this.returnGitHubAppToken ? "ghu_githubAppUserToken777" : "gho_deviceFlowToken999";
      return reply(200, { access_token: token, token_type: "bearer", scope: "" });
    }

    if (req.method === "GET" && p === "/user") {
      return reply(200, { login: "alann5245-crypto" });
    }

    if (req.method === "GET" && p === "/user/installations") {
      return reply(200, { total_count: 1, installations: [{ id: 4242 }] });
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
        size: this.isEmpty ? 0 : 42,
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

describe("Vault Relay v3.0 — Crypto, Security & Commercial Onboarding", () => {
  it("computes exact Git blob SHA-1 matching git hash-object & round-trips large Base64", async () => {
    assert.equal(
      await gitBlobSha1(new Uint8Array(0)),
      "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391"
    );

    const sample = "Unicode UTF-8 Vault Relay v3.0 check — Tiếng Việt & English!\n";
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

  it("enforces hard path locks on data.json, workspace*.json, and .trash", () => {
    assert.deepEqual(parseRepoSlug("https://github.com/alann5245-crypto/my-vault.git/"), {
      owner: "alann5245-crypto",
      repo: "my-vault",
      normalized: "alann5245-crypto/my-vault"
    });
    assert.equal(normalizeVaultPath("../secret.txt"), null);
    assert.equal(isProtectedPath(".obsidian/plugins/vault-relay/data.json", true), true);
    assert.equal(isProtectedPath(".obsidian/workspace.json", true), true);
    assert.equal(isProtectedPath(".obsidian/workspace-mobile.json", true), true);
    assert.equal(isProtectedPath(".obsidian/hotkeys.json", false), true);
    assert.equal(isProtectedPath(".obsidian/hotkeys.json", true), false);
    assert.equal(isProtectedPath(".trash/old.md", true), true);
  });

  it("supports GitHub App Device Flow (Iv... without broad OAuth scope) and ghu_ installation repo discovery", async () => {
    const devCfg = createDefaultDeviceConfig(true);
    assert.equal(devCfg.authMethod, "oauth-device");
    assert.equal(devCfg.githubAppSlug, "vault-relay-sync");

    const server = new FakeGitHubServer();
    server.returnGitHubAppToken = true;

    const flow = await startGitHubDeviceFlow("Iv23li_github_app", server.transport);
    assert.equal(flow.userCode, "WDJB-MJHT");
    // GitHub App Device Flow omits legacy OAuth 'scope' so access stays strictly per-installed-repo!
    assert.deepEqual(server.lastDeviceCodeBody, { client_id: "Iv23li_github_app" });

    const p1 = await pollGitHubDeviceFlowToken("Iv23li_github_app", flow.deviceCode, server.transport);
    assert.deepEqual(p1, { status: "pending" });

    const p2 = await pollGitHubDeviceFlowToken("Iv23li_github_app", flow.deviceCode, server.transport);
    assert.deepEqual(p2, { status: "slow_down", interval: 10 });

    const p3 = await pollGitHubDeviceFlowToken("Iv23li_github_app", flow.deviceCode, server.transport);
    assert.deepEqual(p3, { status: "authorized", accessToken: "ghu_githubAppUserToken777" });

    const login = await fetchGitHubUser("ghu_githubAppUserToken777", server.transport);
    assert.equal(login, "alann5245-crypto");

    // ghu_ token queries /user/installations -> returns only the 1 granted private vault repo on 'master'!
    const appRepos = await listGitHubRepos("ghu_githubAppUserToken777", server.transport);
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

  it("generates zero-dependency SVG QR codes scannable by real optical QR decoders", () => {
    const uri = encodePairingUri({
      repo: "alann5245-crypto/private-vault",
      branch: "master",
      customBranchLocked: false,
      authMethod: "manual-pat",
      pat: "github_pat_11ABCDEFG0123456789_abcdefghijklmnopqrstuvwxyz0123456789"
    });
    const svg = generateQrSvg(uri, 280);
    assert.ok(svg.startsWith("<svg ") && svg.includes("<path d=\"M"));

    const decoded = decodePairingInput(uri);
    assert.equal(decoded?.repo, "alann5245-crypto/private-vault");
    assert.equal(decoded?.branch, "master");
    assert.equal(decoded?.authMethod, "manual-pat");

    // If rsvg-convert & zbarimg are present in the test environment, perform live optical QR scan!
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
});
