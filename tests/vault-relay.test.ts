import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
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
  GitHubRelayClient,
  type HttpRequestOptions,
  type HttpResponseResult,
  VaultRelayError,
  assertPinnedRepoUrl
} from "../src/github-api.ts";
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
  secondaryRateLimitNextUploads = 0;
  forceZeroRepoSize = false;

  uploadBlobCalls = 0;
  downloadBlobCalls = 0;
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
    // Also enforce transport-level URL firewall in test transport!
    assertPinnedRepoUrl(req.url, "alann", "vault");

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
          { message: "You have exceeded a secondary rate limit." },
          { "retry-after": "2" }
        );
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
    lastKnownPrivate: null,
    lastSyncedSha: {},
    localHashCache: {},
    uploadedBlobCache: {},
    recentOverwrites: []
  };
}

describe("Vault Relay (Zero-Trust Edition) — Firewall, Path Locks & Crypto", () => {
  it("computes exact Git blob SHA-1 matching git hash-object & round-trips large Base64", async () => {
    assert.equal(
      await gitBlobSha1(new Uint8Array(0)),
      "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391"
    );

    const sample = "Zero-Trust Vault Relay check — Tiếng Việt & English!\n";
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

  it("enforces hard Outbound URL Firewall pinned strictly to https://api.github.com/repos/<owner>/<repo>", () => {
    // Allowed exact repo root and subpaths
    assert.doesNotThrow(() => assertPinnedRepoUrl("https://api.github.com/repos/alann/vault", "alann", "vault"));
    assert.doesNotThrow(() =>
      assertPinnedRepoUrl("https://api.github.com/repos/alann/vault/git/trees/abc?recursive=1", "alann", "vault")
    );

    const blockedUrls = [
      "http://api.github.com/repos/alann/vault", // non-HTTPS
      "https://evil.example.com/repos/alann/vault", // foreign host
      "https://api.github.com:8443/repos/alann/vault", // non-default port
      "https://leak@api.github.com/repos/alann/vault", // embedded userinfo
      "https://api.github.com/user", // non-repo endpoint
      "https://api.github.com/user/repos", // repo discovery endpoint
      "https://api.github.com/repos/alann/other-repo", // sibling repo
      "https://api.github.com/repos/alann/vault-spoof", // prefix spoof
      "https://api.github.com/repos/alann/vault/../../user", // dot-segment traversal
      "https://api.github.com/repos/alann/vault/%2e%2e/other" // encoded dot traversal
    ];

    for (const bad of blockedUrls) {
      assert.throws(
        () => assertPinnedRepoUrl(bad, "alann", "vault"),
        (err: unknown) => err instanceof VaultRelayError && err.kind === "untrusted-url",
        `Expected firewall to block: ${bad}`
      );
    }
  });

  it("enforces hard path locks, NFC normalization, and clean Zero-Trust defaults", () => {
    const devCfg = createDefaultDeviceConfig(false);
    assert.equal(devCfg.tokenPersistence, "device-local");
    assert.equal(devCfg.pat, "");
    assert.equal("allowPublicRepo" in DEFAULT_VAULT_RELAY_DATA, false);

    const nfd = "Ghi chú/Tiếng Việt.md".normalize("NFD");
    const nfc = "Ghi chú/Tiếng Việt.md".normalize("NFC");
    assert.equal(normalizeVaultPath(nfd), nfc);

    const collisions = findCaseCollisions(["Notes/Todo.md", "Notes/todo.md", "Unique.md"]);
    assert.deepEqual([...collisions].sort(), ["Notes/Todo.md", "Notes/todo.md"]);

    assert.equal(normalizeVaultPath("../secret.txt"), null);
    assert.equal(isProtectedPath(".obsidian/plugins/vault-relay/data.json", true), true);
    assert.equal(isProtectedPath(".obsidian/workspace.json", true), true);
    assert.equal(isProtectedPath(".obsidian/workspace-mobile.json", true), true);
    assert.equal(isProtectedPath(".trash/old.md", true), true);
    assert.deepEqual(parseRepoSlug("alann/vault"), {
      owner: "alann",
      repo: "vault",
      normalized: "alann/vault"
    });
  });
});

describe("Vault Relay (Zero-Trust Edition) — Permanent Private Lock & Sync Engine", () => {
  it("permanently blocks non-private repositories in both verifyRepoAccess and sync with zero override", async () => {
    const server = new FakeGitHubServer();
    server.isPrivate = false;

    const vault = new MemoryVault();
    vault.putText("PrivateNote.md", "Never leaves device to a public repo");

    const data = createFreshData();
    const client = new GitHubRelayClient({
      owner: "alann",
      repo: "vault",
      branch: "main",
      pat: "github_pat_test",
      transport: server.transport
    });

    await assert.rejects(
      () => client.verifyRepoAccess(),
      (err: unknown) => err instanceof VaultRelayError && err.kind === "public-repo-blocked"
    );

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
    assert.equal(server.getRemoteText("PrivateNote.md"), undefined);
    assert.equal(data.lastKnownPrivate, false);
  });

  it("auto-detects 'master' branch, honors First-Sync Safety Gate, backs off on 403 Retry-After, and supports 1-tap Restore", async () => {
    const server = new FakeGitHubServer();
    server.defaultBranch = "master";
    server.secondaryRateLimitNextUploads = 1;
    await server.putRemoteText("Welcome.md", "Cloud master version");

    const vault = new MemoryVault();
    vault.putText("Welcome.md", "Local template version");
    vault.putText("SecretIdea.md", "Uploaded cleanly after Retry-After pause");

    const data = createFreshData();
    let waitedSec = 0;
    const client = new GitHubRelayClient({
      owner: "alann",
      repo: "vault",
      branch: data.branch,
      pat: "github_pat_test",
      transport: server.transport,
      sleepFn: async () => {},
      onRateLimitWait: (s) => {
        waitedSec = s;
      }
    });

    // First sync with differing Welcome.md triggers First-Sync Gate
    await assert.rejects(
      () =>
        runThreeStepSync({
          data,
          device: createDefaultDeviceConfig(false),
          vault,
          client,
          saveData: async () => {}
        }),
      (err: unknown) => err instanceof VaultRelayError && err.kind === "first-sync-gate"
    );

    // Choose Cloud version: local Welcome.md moves to Trash, Cloud Welcome.md downloads, SecretIdea.md uploads!
    const snap1 = await runThreeStepSync({
      data,
      device: createDefaultDeviceConfig(false),
      vault,
      client,
      firstSyncStrategy: "prefer-cloud",
      sleepFn: async () => {},
      saveData: async () => {}
    });

    assert.equal(data.branch, "master");
    assert.equal(waitedSec, 2);
    assert.equal(snap1.pulledCount, 1);
    assert.equal(snap1.pushedCount, 1);
    assert.deepEqual(vault.trashed, ["Welcome.md"]);
    assert.equal(vault.getText("Welcome.md"), "Cloud master version");
    assert.equal(server.getRemoteText("SecretIdea.md"), "Uploaded cleanly after Retry-After pause");

    // Subsequent edit + concurrent cloud edit -> Active-Node-Wins + 1-Tap Restore
    await server.putRemoteText("Welcome.md", "Newer cloud paragraph");
    vault.putText("Welcome.md", "Active laptop edit");

    const snap2 = await runThreeStepSync({
      data,
      device: createDefaultDeviceConfig(false),
      vault,
      client,
      saveData: async () => {}
    });
    assert.equal(snap2.overwrites.length, 1);
    assert.equal(server.getRemoteText("Welcome.md"), "Active laptop edit");

    await undoOverwriteFromGitHub({
      overwriteId: data.recentOverwrites[0].id,
      data,
      device: createDefaultDeviceConfig(false),
      vault,
      client,
      saveData: async () => {}
    });
    assert.equal(vault.getText("Welcome.md"), "Newer cloud paragraph");
    assert.equal(await countPendingLocalChanges(data, vault), 0);
  });

  it("pulls new cloud files even when GitHub reports repo.size === 0 AND busts 60s GET caches while obeying Firewall", async () => {
    const server = new FakeGitHubServer();
    server.forceZeroRepoSize = true;
    await server.putRemoteText("Untitled.md", "tiny");

    const aggressiveGetCache = new Map<string, HttpResponseResult>();
    const cachedTransport = async (req: HttpRequestOptions): Promise<HttpResponseResult> => {
      assertPinnedRepoUrl(req.url, "alann", "vault");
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

    const vault = new MemoryVault();
    const data = createFreshData();
    const client = new GitHubRelayClient({
      owner: "alann",
      repo: "vault",
      branch: "main",
      pat: "github_pat_test",
      transport: cachedTransport
    });

    const snap1 = await runThreeStepSync({
      data,
      device: createDefaultDeviceConfig(true),
      vault,
      client,
      saveData: async () => {}
    });
    assert.equal(snap1.pulledCount, 1);
    assert.equal(vault.getText("Untitled.md"), "tiny");

    await server.putRemoteText("WebCreated.md", "Instant pull on Zero-Trust!");
    const snap2 = await runThreeStepSync({
      data,
      device: createDefaultDeviceConfig(true),
      vault,
      client,
      saveData: async () => {}
    });
    assert.equal(snap2.pulledCount, 1);
    assert.equal(vault.getText("WebCreated.md"), "Instant pull on Zero-Trust!");
    assert.equal(vault.trashed.length, 0);
  });
});
