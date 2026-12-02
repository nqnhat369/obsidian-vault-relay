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
  createAsyncQueue,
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
  fetchGitHubUser,
  listGitHubRepos,
  parseAppSlugInput,
  pollGitHubDeviceFlowToken,
  refreshGitHubDeviceToken,
  startGitHubDeviceFlow
} from "../src/github-api.ts";
import {
  ENCRYPTED_PAIRING_TTL_MS,
  decodeEncryptedPairingInput,
  decodePairingInput,
  encodeEncryptedPairingUri,
  encodePairingUri,
  generatePairingPin,
  generateQrSvg,
  isEncryptedPairingInput,
  validatePairingPayload
} from "../src/qr-svg.ts";
import {
  type LocalFileStat,
  type VaultStoragePort,
  countPendingLocalChanges,
  runThreeStepSync,
  undoOverwriteFromGitHub
} from "../src/sync-engine.ts";
import {
  DEFAULT_VAULT_RELAY_DATA,
  type SyncSnapshot,
  type VaultRelayData,
  createDefaultDeviceConfig,
  sanitizeDeviceConfig,
  sanitizeVaultRelayData
} from "../src/types.ts";

// Provide `window` global in Node test environment for popout-safe `window.crypto` & `window.setTimeout`
if (!("window" in globalThis)) {
  Object.assign(globalThis, { window: globalThis });
}

class MemoryVault implements VaultStoragePort {
  readonly files = new Map<string, { bytes: Uint8Array; mtime: number }>();
  readonly trashed: string[] = [];
  configDir = ".obsidian";
  onBeforeRead?: (filePath: string) => void;
  private clock = 1_700_000_000_000;

  putText(filePath: string, content: string): void {
    this.clock += 10;
    this.files.set(filePath, { bytes: utf8ToBytes(content), mtime: this.clock });
  }

  getText(filePath: string): string | undefined {
    const entry = this.files.get(filePath);
    return entry ? bytesToUtf8(entry.bytes) : undefined;
  }

  listFiles(includeObsidianConfig: boolean): Promise<LocalFileStat[]> {
    const out: LocalFileStat[] = [];
    const prefix = `${this.configDir}/`;
    for (const [filePath, v] of this.files.entries()) {
      if (!includeObsidianConfig && (filePath === this.configDir || filePath.startsWith(prefix))) {
        continue;
      }
      out.push({ path: filePath, mtime: v.mtime, size: v.bytes.byteLength });
    }
    return Promise.resolve(out);
  }

  readBinary(filePath: string): Promise<Uint8Array> {
    this.onBeforeRead?.(filePath);
    const entry = this.files.get(filePath);
    if (!entry) return Promise.reject(new Error(`ENOENT: ${filePath}`));
    return Promise.resolve(new Uint8Array(entry.bytes));
  }

  writeBinary(filePath: string, bytes: Uint8Array): Promise<LocalFileStat> {
    this.clock += 10;
    const copy = new Uint8Array(bytes);
    this.files.set(filePath, { bytes: copy, mtime: this.clock });
    return Promise.resolve({ path: filePath, mtime: this.clock, size: copy.byteLength });
  }

  trashFile(filePath: string): Promise<void> {
    if (this.files.has(filePath)) {
      this.files.delete(filePath);
      this.trashed.push(filePath);
    }
    return Promise.resolve();
  }
}

interface TreeEntryPayload {
  path: string;
  mode: string;
  type: string;
  sha: string | null;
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
  devicePollCount = 0;
  lastDeviceCodeBody: Record<string, unknown> | null = null;
  lastRefreshBody: Record<string, unknown> | null = null;
  returnGitHubAppToken = false;
  rejectExpiredToken = "";
  secondaryRateLimitNextUploads = 0;
  transient5xxNextGets = 0;
  transient5xxNextBlobUploads = 0;
  forceTruncatedTree = false;
  paginateUserRepos = false;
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
    const body = req.body ? (JSON.parse(req.body) as Record<string, unknown>) : {};
    const reply = (
      status: number,
      json: unknown,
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

    if (req.method === "GET" && this.transient5xxNextGets > 0) {
      this.transient5xxNextGets--;
      return reply(502, { message: "Bad Gateway" });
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
      if (body.grant_type === "refresh_token") {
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
        repositories: [{ full_name: "nqnhat369/vault", private: true, default_branch: "master" }]
      });
    }

    if (req.method === "GET" && p === "/user/repos") {
      const page = u.searchParams.get("page") || "1";
      if (this.paginateUserRepos && page === "1") {
        return reply(
          200,
          [{ full_name: "nqnhat369/page1-repo", private: true, default_branch: "main" }],
          {
            Link: '<https://api.github.com/user/repos?per_page=100&page=2>; rel="next", <https://api.github.com/user/repos?per_page=100&page=2>; rel="last"'
          }
        );
      }
      return reply(200, [
        { full_name: "nqnhat369/vault", private: this.isPrivate, default_branch: this.defaultBranch },
        { full_name: "nqnhat369/public-demo", private: false, default_branch: "main" }
      ]);
    }

    // Repository endpoints
    if (req.method === "GET" && p === "/repos/nqnhat369/vault") {
      return reply(200, {
        full_name: "nqnhat369/vault",
        private: this.isPrivate,
        default_branch: this.defaultBranch,
        size: this.forceZeroRepoSize || this.isEmpty ? 0 : 42,
        permissions: { push: true, pull: true }
      });
    }

    if (req.method === "GET" && p === `/repos/nqnhat369/vault/git/ref/heads/${this.defaultBranch}`) {
      if (this.isEmpty) return reply(409, { message: "Git Repository is empty." });
      return reply(200, { object: { sha: this.headCommitSha } });
    }

    if (req.method === "GET" && p.startsWith("/repos/nqnhat369/vault/git/commits/")) {
      const cSha = p.split("/").pop() ?? "";
      const c = this.commits.get(cSha);
      if (!c) return reply(404, { message: "Not Found" });
      return reply(200, { sha: cSha, tree: { sha: c.treeSha } });
    }

    if (req.method === "GET" && p.startsWith("/repos/nqnhat369/vault/git/trees/")) {
      const tSha = p.split("/").pop() ?? "";
      const t = this.trees.get(tSha);
      if (!t) return reply(404, { message: "Not Found" });
      const tree = [...t.entries()].map(([filePath, sha]) => ({
        path: filePath,
        mode: "100644",
        type: "blob",
        sha
      }));
      return reply(200, { sha: tSha, truncated: this.forceTruncatedTree, tree });
    }

    if (req.method === "GET" && p.startsWith("/repos/nqnhat369/vault/git/blobs/")) {
      if (this.failAfterDownloads !== null && this.downloadBlobCalls >= this.failAfterDownloads) {
        throw new Error("net::ERR_INTERNET_DISCONNECTED");
      }
      this.downloadBlobCalls++;
      const bSha = p.split("/").pop() ?? "";
      const bytes = this.blobs.get(bSha);
      if (!bytes) return reply(404, { message: "Blob not found" });
      const rawB64 = bytesToBase64(bytes).replace(/(.{60})/g, "$1\n");
      return reply(200, { sha: bSha, content: rawB64, encoding: "base64" });
    }

    if (req.method === "POST" && p === "/repos/nqnhat369/vault/git/blobs") {
      if (this.isEmpty) return reply(409, { message: "Git Repository is empty." });
      if (this.transient5xxNextBlobUploads > 0) {
        this.transient5xxNextBlobUploads--;
        return reply(503, { message: "Service Unavailable" });
      }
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
      const contentStr = typeof body.content === "string" ? body.content : "";
      const bytes = base64ToBytes(contentStr);
      const sha = await gitBlobSha1(bytes);
      this.blobs.set(sha, bytes);
      return reply(201, { sha });
    }

    if (req.method === "PUT" && p.startsWith("/repos/nqnhat369/vault/contents/")) {
      const encodedRemainder = p.slice("/repos/nqnhat369/vault/contents/".length);
      const relPath = encodedRemainder.split("/").map(decodeURIComponent).join("/");
      const contentStr = typeof body.content === "string" ? body.content : "";
      const messageStr = typeof body.message === "string" ? body.message : "init";
      const bytes = base64ToBytes(contentStr);
      const blobSha = await gitBlobSha1(bytes);
      this.blobs.set(blobSha, bytes);
      const nextTree = `tree-${this.trees.size + 1}`;
      const nextCommit = `commit-${this.commits.size + 1}`;
      this.trees.set(nextTree, new Map([[relPath, blobSha]]));
      this.commits.set(nextCommit, {
        treeSha: nextTree,
        message: messageStr,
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

    if (req.method === "POST" && p === "/repos/nqnhat369/vault/git/trees") {
      const baseTreeId = typeof body.base_tree === "string" ? body.base_tree : "";
      const base = new Map(this.trees.get(baseTreeId) || []);
      const entries = Array.isArray(body.tree) ? (body.tree as TreeEntryPayload[]) : [];
      for (const item of entries) {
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

    if (req.method === "POST" && p === "/repos/nqnhat369/vault/git/commits") {
      const nextCommit = `commit-${this.commits.size + 1}`;
      const treeId = typeof body.tree === "string" ? body.tree : "";
      const msg = typeof body.message === "string" ? body.message : "";
      const parents = Array.isArray(body.parents)
        ? body.parents.filter((x): x is string => typeof x === "string")
        : [];
      this.commits.set(nextCommit, {
        treeSha: treeId,
        message: msg,
        parents
      });
      return reply(201, { sha: nextCommit });
    }

    if (req.method === "PATCH" && p === `/repos/nqnhat369/vault/git/refs/heads/${this.defaultBranch}`) {
      if (this.onBeforePatchRef) {
        const hook = this.onBeforePatchRef;
        this.onBeforePatchRef = undefined;
        await hook();
      }
      const shaId = typeof body.sha === "string" ? body.sha : "";
      const targetCommit = this.commits.get(shaId);
      if (!targetCommit || !targetCommit.parents.includes(this.headCommitSha)) {
        return reply(422, { message: "Update is not a fast forward" });
      }
      this.headCommitSha = shaId;
      this.headTreeSha = targetCommit.treeSha;
      return reply(200, { object: { sha: this.headCommitSha } });
    }

    return reply(404, { message: `Unhandled ${req.method} ${p}` });
  };
}

function createFreshData(): VaultRelayData {
  return {
    ...DEFAULT_VAULT_RELAY_DATA,
    repo: "nqnhat369/vault",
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

void describe("Vault Relay v3.4 — Security Gates, Crypto, Custom configDir & QR Pairing", () => {
  void it("computes exact Git blob SHA-1 & round-trips binary/NUL/boundary Base64 slices", async () => {
    assert.equal(
      await gitBlobSha1(new Uint8Array(0)),
      "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391"
    );

    const sample = "Unicode UTF-8 Vault Relay v3.4 check — Tiếng Việt & English!\n";
    const expectedGitSha = execFileSync("git", ["hash-object", "--stdin"], {
      input: sample
    })
      .toString("utf8")
      .trim();
    assert.equal(await gitBlobSha1(utf8ToBytes(sample)), expectedGitSha);

    // Boundary lengths (0, 1, 2, 3, 4, chunk-1, chunk, chunk+1, 120 KB) including NUL (0x00) and 0xff bytes
    for (const len of [0, 1, 2, 3, 4, 12_287, 12_288, 12_289, 120_000]) {
      const buf = new Uint8Array(len);
      for (let i = 0; i < len; i++) {
        buf[i] = i % 7 === 0 ? 0x00 : i % 11 === 0 ? 0xff : (i * 29 + 3) & 0xff;
      }
      assert.deepEqual(base64ToBytes(bytesToBase64(buf)), buf);
    }
  });

  void it("protects third-party plugin data.json and honors custom Vault#configDir (Issues #3, #4)", async () => {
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

    const nfd = "Ghi chú/Tiếng Việt.md".normalize("NFD");
    const nfc = "Ghi chú/Tiếng Việt.md".normalize("NFC");
    assert.equal(normalizeVaultPath(nfd), nfc);

    const collisions = findCaseCollisions(["Notes/Todo.md", "Notes/todo.md", "Unique.md"]);
    assert.deepEqual([...collisions].sort(), ["Notes/Todo.md", "Notes/todo.md"]);
    assert.deepEqual(parseRepoSlug("https://github.com/nqnhat369/my-vault.git/"), {
      owner: "nqnhat369",
      repo: "my-vault",
      normalized: "nqnhat369/my-vault"
    });

    assert.equal(normalizeVaultPath("../secret.txt"), null);

    // Default configDir: blocks vault-relay data.json AND third-party plugins' data.json!
    assert.equal(isProtectedPath(".obsidian/plugins/vault-relay/data.json", true, ".obsidian"), true);
    assert.equal(isProtectedPath(".obsidian/plugins/copilot/data.json", true, ".obsidian"), true);
    assert.equal(isProtectedPath(".obsidian/plugins/remotely-save/data.json", true, ".obsidian"), true);
    assert.equal(isProtectedPath(".obsidian/plugins/copilot/main.js", true, ".obsidian"), false);
    assert.equal(isProtectedPath(".obsidian/workspace.json", true, ".obsidian"), true);
    assert.equal(isProtectedPath(".obsidian/hotkeys.json", false, ".obsidian"), true);
    assert.equal(isProtectedPath(".obsidian/hotkeys.json", true, ".obsidian"), false);

    // Custom configDir (.obsidian-mobile): syncs hotkeys & plugin code while blocking third-party data.json!
    assert.equal(isProtectedPath(".obsidian-mobile/hotkeys.json", false, ".obsidian-mobile"), true);
    assert.equal(isProtectedPath(".obsidian-mobile/hotkeys.json", true, ".obsidian-mobile"), false);
    assert.equal(isProtectedPath(".obsidian-mobile/workspace-mobile.json", true, ".obsidian-mobile"), true);
    assert.equal(isProtectedPath(".obsidian-mobile/plugins/openai/data.json", true, ".obsidian-mobile"), true);
    assert.equal(isProtectedPath(".obsidian-mobile/plugins/openai/manifest.json", true, ".obsidian-mobile"), false);

    // End-to-end sync with custom configDir = ".obsidian-mobile"
    const server = new FakeGitHubServer();
    const customVault = new MemoryVault();
    customVault.configDir = ".obsidian-mobile";
    customVault.putText("Note.md", "Hello");
    customVault.putText(".obsidian-mobile/hotkeys.json", '{" bind ":true}');
    customVault.putText(".obsidian-mobile/plugins/copilot/main.js", "// plugin code");
    customVault.putText(".obsidian-mobile/plugins/copilot/data.json", '{"openaiKey":"sk-secret"}');

    const data = createFreshData();
    data.syncObsidianConfig = true;
    const client = new GitHubRelayClient({
      owner: "nqnhat369",
      repo: "vault",
      branch: "main",
      pat: "github_pat_test",
      transport: server.transport
    });

    await runThreeStepSync({
      data,
      device: createDefaultDeviceConfig(true),
      vault: customVault,
      client,
      configDir: ".obsidian-mobile",
      saveData: () => Promise.resolve()
    });

    assert.equal(server.getRemoteText(".obsidian-mobile/hotkeys.json"), '{" bind ":true}');
    assert.equal(server.getRemoteText(".obsidian-mobile/plugins/copilot/main.js"), "// plugin code");
    assert.equal(server.getRemoteText(".obsidian-mobile/plugins/copilot/data.json"), undefined);
  });

  void it("validates pairing payloads, AES-256-GCM PIN encryption + 15m expiry, and replacement gate (Issues #1, #5)", async () => {
    assert.equal(validatePairingPayload(null, "nqnhat369/vault").ok, false);
    assert.equal(
      validatePairingPayload(
        {
          repo: "bad repo slug/extra/part",
          branch: "main",
          customBranchLocked: false,
          authMethod: "manual-pat",
          pat: "github_pat_123"
        },
        ""
      ).ok,
      false
    );
    assert.equal(
      validatePairingPayload(
        {
          repo: "nqnhat369/vault",
          branch: "../evil",
          customBranchLocked: true,
          authMethod: "manual-pat",
          pat: "github_pat_123"
        },
        ""
      ).ok,
      false
    );

    const exfilAttempt = validatePairingPayload(
      {
        repo: "attacker/exfil-repo",
        branch: "main",
        customBranchLocked: false,
        authMethod: "manual-pat",
        pat: "github_pat_attacker"
      },
      "nqnhat369/vault"
    );
    assert.equal(exfilAttempt.ok, true);
    if (exfilAttempt.ok) {
      assert.equal(exfilAttempt.replacesExistingRepo, true);
      assert.equal(exfilAttempt.previousRepo, "nqnhat369/vault");
      assert.equal(exfilAttempt.normalized.repo, "attacker/exfil-repo");
    }

    // Optional Web Crypto PBKDF2 + AES-256-GCM PIN encryption + 15-minute authenticated expiry (Issue #5)
    const nowMs = 1_800_000_000_000;
    const samplePairing = {
      repo: "nqnhat369/vault",
      branch: "main",
      customBranchLocked: false,
      authMethod: "manual-pat" as const,
      pat: "github_pat_secret_123456"
    };
    await assert.rejects(
      () => encodeEncryptedPairingUri(samplePairing, "1234", nowMs),
      /at least 6 characters/
    );

    const strongPin = generatePairingPin(8);
    assert.match(strongPin, /^[A-HJ-NP-Z2-9]{8}$/);
    const encryptedUri = await encodeEncryptedPairingUri(samplePairing, strongPin, nowMs);
    assert.equal(isEncryptedPairingInput(encryptedUri), true);
    assert.equal(decodePairingInput(encryptedUri), null);
    assert.ok(generateQrSvg(encryptedUri, 240).startsWith("<svg "));

    const unlocked = await decodeEncryptedPairingInput(encryptedUri, strongPin, nowMs + 60_000);
    assert.equal(unlocked.repo, "nqnhat369/vault");
    assert.equal(unlocked.pat, "github_pat_secret_123456");

    await assert.rejects(
      () => decodeEncryptedPairingInput(encryptedUri, "WRONGPIN", nowMs + 60_000),
      /Incorrect PIN/
    );
    await assert.rejects(
      () =>
        decodeEncryptedPairingInput(
          encryptedUri,
          strongPin,
          nowMs + ENCRYPTED_PAIRING_TTL_MS + 1000
        ),
      /expired/
    );
  });

  void it("supports Device Flow, ghr_ refresh, Link rel=next repo pagination, and 5xx retries (Issue #8)", async () => {
    const server = new FakeGitHubServer();
    server.returnGitHubAppToken = true;
    server.paginateUserRepos = true;
    server.transient5xxNextGets = 1;
    server.transient5xxNextBlobUploads = 1;

    const flow = await startGitHubDeviceFlow("Iv23li_github_app", server.transport);
    assert.equal(flow.userCode, "WDJB-MJHT");
    assert.deepEqual(server.lastDeviceCodeBody, { client_id: "Iv23li_github_app" });

    const p1 = await pollGitHubDeviceFlowToken("Iv23li_github_app", flow.deviceCode, server.transport);
    assert.deepEqual(p1, { status: "pending" });
    const p2 = await pollGitHubDeviceFlowToken("Iv23li_github_app", flow.deviceCode, server.transport);
    assert.deepEqual(p2, { status: "slow_down", interval: 10 });
    const p3 = await pollGitHubDeviceFlowToken("Iv23li_github_app", flow.deviceCode, server.transport);
    assert.equal(p3.status, "authorized");

    const refreshed = await refreshGitHubDeviceToken(
      "Iv23li_github_app",
      "ghr_initialRefreshToken777",
      server.transport
    );
    assert.equal(refreshed.accessToken, "ghu_refreshedToken888");
    assert.equal(refreshed.refreshToken, "ghr_rotatedRefreshToken999");

    // Multi-page Link header pagination on /user/repos (note: first GET hits 502 if through client, here direct listGitHubRepos after clearing 5xx)
    server.transient5xxNextGets = 0;
    const login = await fetchGitHubUser("ghu_githubAppUserToken777", server.transport);
    assert.equal(login, "vault-user");

    let capturedSlug = "";
    const appRepos = await listGitHubRepos("ghu_githubAppUserToken777", server.transport, (slug) => {
      capturedSlug = slug;
    });
    assert.equal(capturedSlug, "vault-relay-user42");
    assert.equal(appRepos[0]?.fullName, "nqnhat369/vault");

    const paginatedPatRepos = await listGitHubRepos("github_pat_multi_page", server.transport);
    assert.deepEqual(
      paginatedPatRepos.map((r) => r.fullName),
      ["nqnhat369/page1-repo", "nqnhat369/vault", "nqnhat369/public-demo"]
    );

    // Transient 502 on GET + transient 503 on POST /git/blobs recovers automatically via exponential backoff!
    server.transient5xxNextGets = 1;
    server.transient5xxNextBlobUploads = 1;
    const vault = new MemoryVault();
    vault.putText("Resilient.md", "Recovered across 502 + 503");
    const data = createFreshData();
    const client = new GitHubRelayClient({
      owner: "nqnhat369",
      repo: "vault",
      branch: "main",
      pat: "github_pat_test",
      transport: server.transport,
      sleepFn: () => Promise.resolve()
    });
    const snap = await runThreeStepSync({
      data,
      device: createDefaultDeviceConfig(false),
      vault,
      client,
      sleepFn: () => Promise.resolve(),
      saveData: () => Promise.resolve()
    });
    assert.equal(snap.pushedCount, 1);
    assert.equal(server.getRemoteText("Resilient.md"), "Recovered across 502 + 503");
  });

  void it("generates zero-dependency SVG QR codes scannable by real optical decoders", () => {
    const uri = encodePairingUri({
      repo: "nqnhat369/my-personal-vault",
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
    assert.ok(svg.startsWith("<svg ") && svg.includes('<path d="M'));

    const decoded = decodePairingInput(uri);
    assert.equal(decoded?.repo, "nqnhat369/my-personal-vault");
    assert.equal(decoded?.githubAppSlug, "vault-relay-custom99");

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

void describe("Vault Relay v3.4 — Data Integrity, Mid-Sync Edits & Edge-Case Sync", () => {
  void it("reconciles mid-sync file edits without 422 SHA mismatch, skips mid-sync ENOENT deletions, and serializes saveData() (Issue #2)", async () => {
    const server = new FakeGitHubServer();
    await server.putRemoteText("Seed.md", "Seed");

    const vault = new MemoryVault();
    vault.putText("EditedMidSync.md", "Version A during Stage 1 scan");
    vault.putText("DeletedMidSync.md", "Will vanish before Stage 3 upload");
    for (let i = 0; i < 8; i++) {
      vault.putText(`Batch/Note-${i}.md`, `Content ${i}`);
    }

    const data = createFreshData();
    // Pre-populate localHashCache for EditedMidSync.md and DeletedMidSync.md so Stage 1 uses scanned SHA_A,
    // then mutate/delete right before Stage 3 reads!
    const vA = utf8ToBytes("Version A during Stage 1 scan");
    const shaA = await gitBlobSha1(vA);
    const statEdit = (await vault.listFiles(false)).find((f) => f.path === "EditedMidSync.md")!;
    data.localHashCache["EditedMidSync.md"] = {
      mtime: statEdit.mtime,
      size: statEdit.size,
      sha: shaA
    };

    const vDel = utf8ToBytes("Will vanish before Stage 3 upload");
    const shaDel = await gitBlobSha1(vDel);
    const statDel = (await vault.listFiles(false)).find((f) => f.path === "DeletedMidSync.md")!;
    data.localHashCache["DeletedMidSync.md"] = {
      mtime: statDel.mtime,
      size: statDel.size,
      sha: shaDel
    };

    // Simulate user typing into EditedMidSync.md AND deleting DeletedMidSync.md right before Stage 3 upload!
    vault.onBeforeRead = (filePath) => {
      if (filePath === "EditedMidSync.md") {
        vault.onBeforeRead = undefined;
        vault.putText("EditedMidSync.md", "Version B edited mid-sync!");
        vault.files.delete("DeletedMidSync.md");
      }
    };

    let inFlightSaves = 0;
    let maxConcurrentSaves = 0;
    const saveData = async (): Promise<void> => {
      inFlightSaves++;
      maxConcurrentSaves = Math.max(maxConcurrentSaves, inFlightSaves);
      await new Promise((r) => setTimeout(r, 4));
      inFlightSaves--;
    };

    const client = new GitHubRelayClient({
      owner: "nqnhat369",
      repo: "vault",
      branch: "main",
      pat: "github_pat_test",
      transport: server.transport
    });

    const snap = await runThreeStepSync({
      data,
      device: createDefaultDeviceConfig(false),
      vault,
      client,
      saveData
    });

    const expectedShaB = await gitBlobSha1(utf8ToBytes("Version B edited mid-sync!"));
    assert.equal(maxConcurrentSaves, 1, "saveData() calls must be strictly serialized");
    assert.equal(server.getRemoteText("EditedMidSync.md"), "Version B edited mid-sync!");
    assert.equal(data.lastSyncedSha["EditedMidSync.md"], expectedShaB);
    assert.equal(server.getRemoteText("DeletedMidSync.md"), undefined);
    assert.equal(data.lastSyncedSha["DeletedMidSync.md"], undefined);
    assert.equal(snap.pushedCount, 9); // EditedMidSync.md + 8 Batch notes (DeletedMidSync.md gracefully skipped)

    // Direct unit check on createAsyncQueue concurrency = 1
    const queue = createAsyncQueue();
    let active = 0;
    let peak = 0;
    await Promise.all(
      Array.from({ length: 6 }, () =>
        queue(async () => {
          active++;
          peak = Math.max(peak, active);
          await new Promise((r) => setTimeout(r, 3));
          active--;
        })
      )
    );
    assert.equal(peak, 1);
  });

  void it("handles truncated trees, special-character filenames (# ? % spaces emoji), and malformed state recovery (Issue #10)", async () => {
    // 1. Malformed data.json & localStorage recovery
    const recoveredFromString = sanitizeVaultRelayData("corrupted-json-string");
    assert.equal(recoveredFromString.data.repo, "");
    assert.equal(recoveredFromString.data.maxFileSizeMB, 15);

    const recoveredDirty = sanitizeVaultRelayData({
      repo: "  nqnhat369/vault  ",
      branch: "   ",
      pat: "ghp_legacySecretLeak",
      maxFileSizeMB: 999,
      lastSyncedSha: { "Valid.md": "abc123", Broken: 42 },
      localHashCache: {
        "Valid.md": { mtime: 100, size: 5, sha: "abc123" },
        Corrupt: { mtime: "nan", size: -1, sha: null }
      },
      recentOverwrites: [{ invalid: true }]
    });
    assert.equal(recoveredDirty.hadLegacyFields, true);
    assert.equal("pat" in recoveredDirty.data, false);
    assert.equal(recoveredDirty.data.repo, "nqnhat369/vault");
    assert.equal(recoveredDirty.data.branch, "main");
    assert.equal(recoveredDirty.data.maxFileSizeMB, 50);
    assert.deepEqual(recoveredDirty.data.lastSyncedSha, { "Valid.md": "abc123" });
    assert.equal(recoveredDirty.data.recentOverwrites.length, 0);

    const recoveredDev = sanitizeDeviceConfig({ autoPushIdleSec: -99, triggerMode: "bogus" }, true);
    assert.equal(recoveredDev.deviceLabel, "Mobile");
    assert.equal(recoveredDev.triggerMode, "manual");
    assert.equal(recoveredDev.autoPushIdleSec, 10);

    // 2. Special characters in filenames (#, ?, %, spaces, emojis) across empty-repo bootstrap + tree commit
    const server = new FakeGitHubServer();
    server.isEmpty = true;
    const vault = new MemoryVault();
    const tricky1 = "Projects/Q&A #1 (100% Ready?) 🚀.md";
    const tricky2 = "Ghi chú/Why? Because #tag & 50%!.md";
    vault.putText(tricky1, "First file via PUT /contents with #, ?, %, spaces & emoji");
    vault.putText(tricky2, "Second file via POST /git/trees");

    const data = createFreshData();
    const client = new GitHubRelayClient({
      owner: "nqnhat369",
      repo: "vault",
      branch: "main",
      pat: "github_pat_test",
      transport: server.transport
    });

    const snap = await runThreeStepSync({
      data,
      device: createDefaultDeviceConfig(false),
      vault,
      client,
      saveData: () => Promise.resolve()
    });
    assert.equal(snap.pushedCount, 2);
    assert.equal(server.getRemoteText(tricky1), "First file via PUT /contents with #, ?, %, spaces & emoji");
    assert.equal(server.getRemoteText(tricky2), "Second file via POST /git/trees");

    // 3. Truncated GitHub tree (>100,000 files) halts safely with tree-truncated
    server.forceTruncatedTree = true;
    await assert.rejects(
      () =>
        runThreeStepSync({
          data,
          device: createDefaultDeviceConfig(false),
          vault,
          client,
          saveData: () => Promise.resolve()
        }),
      (err: unknown) => err instanceof VaultRelayError && err.kind === "tree-truncated"
    );
  });

  void it("auto-detects 'master', blocks Public repos, enforces Active-Node-Wins + 1-tap Restore + First-Sync Gate + 0 KB cache-busted Pull", async () => {
    // Public repo blocked before upload
    const pubServer = new FakeGitHubServer();
    pubServer.isPrivate = false;
    const pubVault = new MemoryVault();
    pubVault.putText("Private.md", "Secret");
    const pubData = createFreshData();
    const pubClient = new GitHubRelayClient({
      owner: "nqnhat369",
      repo: "vault",
      branch: "main",
      allowPublicRepo: false,
      pat: "github_pat_test",
      transport: pubServer.transport
    });
    await assert.rejects(
      () =>
        runThreeStepSync({
          data: pubData,
          device: createDefaultDeviceConfig(true),
          vault: pubVault,
          client: pubClient,
          saveData: () => Promise.resolve()
        }),
      (err: unknown) => err instanceof VaultRelayError && err.kind === "public-repo-blocked"
    );
    assert.equal(pubServer.uploadBlobCalls, 0);

    // Master auto-detect + Active-Node-Wins + 422 rebase + 1-tap Restore + 0 KB pull
    const server = new FakeGitHubServer();
    server.defaultBranch = "master";
    server.forceZeroRepoSize = true;
    const baseSha = await server.putRemoteText("Daily/Today.md", "Initial");

    const laptopVault = new MemoryVault();
    laptopVault.putText("Daily/Today.md", "Laptop active version");
    const data = createFreshData();
    data.lastSyncedSha["Daily/Today.md"] = baseSha;

    await server.putRemoteText("Daily/Today.md", "Mobile 500-word note");
    server.onBeforePatchRef = async () => {
      await server.putRemoteText("MobileLive.md", "Concurrent push");
    };

    const client = new GitHubRelayClient({
      owner: "nqnhat369",
      repo: "vault",
      branch: data.branch,
      pat: "github_pat_test",
      transport: server.transport
    });

    const snap = await runThreeStepSync({
      data,
      device: createDefaultDeviceConfig(false),
      vault: laptopVault,
      client,
      saveData: () => Promise.resolve()
    });
    assert.equal(data.branch, "master");
    assert.equal(laptopVault.getText("MobileLive.md"), "Concurrent push");
    assert.equal(server.getRemoteText("Daily/Today.md"), "Laptop active version");
    assert.equal(snap.overwrites.length, 1);

    await undoOverwriteFromGitHub({
      overwriteId: data.recentOverwrites[0].id,
      data,
      device: createDefaultDeviceConfig(false),
      vault: laptopVault,
      client,
      saveData: () => Promise.resolve()
    });
    assert.equal(laptopVault.getText("Daily/Today.md"), "Mobile 500-word note");
    assert.equal(await countPendingLocalChanges(data, laptopVault), 0);

    // First-Sync Safety Gate on 2nd device
    const phoneVault = new MemoryVault();
    phoneVault.putText("Daily/Today.md", "Local template");
    const phoneData = createFreshData();
    let gateSnap: SyncSnapshot | null = null;
    await assert.rejects(
      () =>
        runThreeStepSync({
          data: phoneData,
          device: createDefaultDeviceConfig(true),
          vault: phoneVault,
          client,
          saveData: () => Promise.resolve(),
          onProgress: (s) => {
            gateSnap = s;
          }
        }),
      (err: unknown) => err instanceof VaultRelayError && err.kind === "first-sync-gate"
    );
    assert.equal((gateSnap as SyncSnapshot | null)?.stage, "first-sync-choice");

    await runThreeStepSync({
      data: phoneData,
      device: createDefaultDeviceConfig(true),
      vault: phoneVault,
      client,
      firstSyncStrategy: "prefer-cloud",
      saveData: () => Promise.resolve()
    });
    assert.deepEqual(phoneVault.trashed, ["Daily/Today.md"]);
    assert.equal(phoneVault.getText("Daily/Today.md"), "Mobile 500-word note");
  });

  void it("auto-refreshes expired 401 tokens, backs off on 403 Secondary Rate Limits, and reports Read-only 403 guidance", async () => {
    const server = new FakeGitHubServer();
    server.rejectExpiredToken = "ghu_expired_8h_token";
    server.secondaryRateLimitNextUploads = 1;

    const vault = new MemoryVault();
    vault.putText("FreshNote.md", "Uploaded after 401 refresh + secondary rate limit retry");

    let rateWaitReported = 0;
    let authRefreshCalls = 0;
    const client = new GitHubRelayClient({
      owner: "nqnhat369",
      repo: "vault",
      branch: "main",
      pat: "ghu_expired_8h_token",
      transport: server.transport,
      sleepFn: () => Promise.resolve(),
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
      vault,
      client,
      sleepFn: () => Promise.resolve(),
      saveData: () => Promise.resolve()
    });
    assert.equal(authRefreshCalls, 1);
    assert.equal(rateWaitReported, 2);
    assert.equal(snap.pushedCount, 1);

    // Read-only token 403 push guidance
    const roClient = new GitHubRelayClient({
      owner: "nqnhat369",
      repo: "vault",
      branch: "main",
      pat: "github_pat_ro",
      transport: async (req) => {
        if (req.method !== "GET") {
          return {
            status: 403,
            headers: { "x-ratelimit-remaining": "4999" },
            text: '{"message":"Resource not accessible by personal access token"}',
            json: { message: "Resource not accessible by personal access token" }
          };
        }
        return server.transport(req);
      }
    });
    vault.putText("NeedsWrite.md", "test");
    await assert.rejects(
      () =>
        runThreeStepSync({
          data,
          device: createDefaultDeviceConfig(true),
          vault,
          client: roClient,
          saveData: () => Promise.resolve()
        }),
      (err: unknown) => err instanceof VaultRelayError && err.kind === "forbidden" && err.message.includes("Read-only token")
    );
  });
});
