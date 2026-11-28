import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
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
  VaultRelayError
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

  putText(path: string, content: string): void {
    this.clock += 10;
    this.files.set(path, { bytes: utf8ToBytes(content), mtime: this.clock });
  }

  putBytes(path: string, bytes: Uint8Array): void {
    this.clock += 10;
    this.files.set(path, { bytes: new Uint8Array(bytes), mtime: this.clock });
  }

  removeLocal(path: string): void {
    this.files.delete(path);
  }

  getText(path: string): string | undefined {
    const entry = this.files.get(path);
    return entry ? bytesToUtf8(entry.bytes) : undefined;
  }

  async listFiles(includeObsidianConfig: boolean): Promise<LocalFileStat[]> {
    const out: LocalFileStat[] = [];
    for (const [path, v] of this.files.entries()) {
      if (!includeObsidianConfig && path.startsWith(".obsidian/")) continue;
      out.push({ path, mtime: v.mtime, size: v.bytes.byteLength });
    }
    return out;
  }

  async readBinary(path: string): Promise<Uint8Array> {
    const entry = this.files.get(path);
    if (!entry) throw new Error(`ENOENT: ${path}`);
    return new Uint8Array(entry.bytes);
  }

  async writeBinary(path: string, bytes: Uint8Array): Promise<LocalFileStat> {
    this.clock += 10;
    const copy = new Uint8Array(bytes);
    this.files.set(path, { bytes: copy, mtime: this.clock });
    return { path, mtime: this.clock, size: copy.byteLength };
  }

  async trashFile(path: string): Promise<void> {
    if (this.files.has(path)) {
      this.files.delete(path);
      this.trashed.push(path);
    }
  }

  async exists(path: string): Promise<boolean> {
    return this.files.has(path);
  }
}

class FakeGitHubServer {
  isEmpty = false;
  headCommitSha = "commit-initial-1";
  headTreeSha = "tree-initial-1";
  blobs = new Map<string, Uint8Array>();
  trees = new Map<string, Map<string, string>>();
  commits = new Map<string, { treeSha: string; message: string; parents: string[] }>();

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

  async putRemoteText(path: string, text: string): Promise<string> {
    const bytes = utf8ToBytes(text);
    const sha = await gitBlobSha1(bytes);
    this.blobs.set(sha, bytes);
    const current = new Map(this.trees.get(this.headTreeSha) || []);
    current.set(path, sha);
    const nextTree = `tree-${this.trees.size + 1}`;
    const nextCommit = `commit-${this.commits.size + 1}`;
    this.trees.set(nextTree, current);
    this.commits.set(nextCommit, {
      treeSha: nextTree,
      message: `remote edit ${path}`,
      parents: [this.headCommitSha]
    });
    this.headTreeSha = nextTree;
    this.headCommitSha = nextCommit;
    this.isEmpty = false;
    return sha;
  }

  removeRemoteFile(path: string): void {
    const current = new Map(this.trees.get(this.headTreeSha) || []);
    current.delete(path);
    const nextTree = `tree-${this.trees.size + 1}`;
    const nextCommit = `commit-${this.commits.size + 1}`;
    this.trees.set(nextTree, current);
    this.commits.set(nextCommit, {
      treeSha: nextTree,
      message: `remote delete ${path}`,
      parents: [this.headCommitSha]
    });
    this.headTreeSha = nextTree;
    this.headCommitSha = nextCommit;
  }

  getRemoteText(path: string): string | undefined {
    const sha = this.trees.get(this.headTreeSha)?.get(path);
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

    if (req.method === "GET" && p === "/repos/alann/vault") {
      return reply(200, {
        full_name: "alann/vault",
        private: true,
        default_branch: "main",
        size: this.isEmpty ? 0 : 42,
        permissions: { push: true, pull: true }
      });
    }

    if (req.method === "GET" && p === "/repos/alann/vault/git/ref/heads/main") {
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

    if (req.method === "PATCH" && p === "/repos/alann/vault/git/refs/heads/main") {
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
    lastSyncedSha: {},
    localHashCache: {},
    uploadedBlobCache: {},
    recentOverwrites: []
  };
}

describe("Vault Relay Crypto & Security Guards", () => {
  it("computes exact Git blob SHA-1 matching git hash-object for Vietnamese UTF-8 & empty files", async () => {
    assert.equal(
      await gitBlobSha1(new Uint8Array(0)),
      "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391"
    );

    const sample = "Ghi chú tiếng Việt trên Xiaomi 4G & Laptop!\nDòng 2\n";
    const expectedGitSha = execFileSync("git", ["hash-object", "--stdin"], {
      input: sample
    })
      .toString("utf8")
      .trim();
    assert.equal(await gitBlobSha1(utf8ToBytes(sample)), expectedGitSha);
  });

  it("round-trips >100KB binary payloads through chunked Base64 without Buffer", () => {
    const big = new Uint8Array(135_000);
    for (let i = 0; i < big.length; i++) {
      big[i] = (i * 31 + 7) & 0xff;
    }
    const b64 = bytesToBase64(big).replace(/(.{76})/g, "$1\r\n");
    assert.deepEqual(base64ToBytes(b64), big);
  });

  it("parses repo slugs/URLs and enforces hard security locks on data.json & workspace*.json", () => {
    assert.deepEqual(parseRepoSlug("https://github.com/alann5245-crypto/my-vault.git/"), {
      owner: "alann5245-crypto",
      repo: "my-vault",
      normalized: "alann5245-crypto/my-vault"
    });
    assert.equal(parseRepoSlug("../evil/repo"), null);
    assert.equal(normalizeVaultPath("../secret.txt"), null);

    assert.equal(isProtectedPath(".obsidian/plugins/vault-relay/data.json", true), true);
    assert.equal(isProtectedPath(".obsidian/workspace.json", true), true);
    assert.equal(isProtectedPath(".obsidian/workspace-mobile.json", true), true);
    assert.equal(isProtectedPath(".obsidian/hotkeys.json", false), true);
    assert.equal(isProtectedPath(".obsidian/hotkeys.json", true), false);
    assert.equal(isProtectedPath(".trash/old.md", true), true);
  });
});

describe("Vault Relay v1.1 — Active-Node-Wins & 3-Island Sync Engine", () => {
  it("bootstraps a brand-new empty private GitHub repo on the first click", async () => {
    const server = new FakeGitHubServer();
    server.isEmpty = true;
    server.trees.clear();
    server.commits.clear();

    const vault = new MemoryVault();
    vault.putText("Inbox/Note 1.md", "# Từ Xiaomi");
    vault.putText("Inbox/Note 2.md", "# Từ Xiaomi 2");

    const data = createFreshData();
    const client = new GitHubRelayClient({
      owner: "alann",
      repo: "vault",
      branch: "main",
      pat: "ghp_test",
      transport: server.transport
    });

    const snap = await runThreeStepSync({
      data,
      device: createDefaultDeviceConfig(true),
      vault,
      client,
      saveData: async () => {}
    });

    assert.equal(snap.pushedCount, 2);
    assert.equal(server.getRemoteText("Inbox/Note 1.md"), "# Từ Xiaomi");
    assert.equal(server.getRemoteText("Inbox/Note 2.md"), "# Từ Xiaomi 2");
    assert.equal(await countPendingLocalChanges(data, vault), 0);
  });

  it("enforces Active-Node-Wins with zero conflict files + 1-tap Undo from GitHub blob store", async () => {
    const server = new FakeGitHubServer();
    const baseDailySha = await server.putRemoteText("Daily/Today.md", "Bản gốc");
    const baseDeleteSha = await server.putRemoteText("Draft.md", "Nháp ban đầu");

    const laptopVault = new MemoryVault();
    laptopVault.putText("Daily/Today.md", "Bản Laptop sửa (cửa trên)");
    // Laptop deleted Draft.md (not present in laptopVault, but present in lastSyncedSha)

    const data = createFreshData();
    data.lastSyncedSha["Daily/Today.md"] = baseDailySha;
    data.lastSyncedSha["Draft.md"] = baseDeleteSha;

    // Meanwhile Xiaomi added a brand new file AND edited both Daily/Today.md and Draft.md on GitHub!
    await server.putRemoteText("XiaomiNew.md", "Bài mới từ điện thoại");
    await server.putRemoteText("Daily/Today.md", "Đoạn 500 chữ viết trên Xiaomi");
    await server.putRemoteText("Draft.md", "Nháp đã viết thêm trên Xiaomi");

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

    // 1) Untouched XiaomiNew.md was pulled down cleanly!
    assert.equal(snap.pulledCount, 1);
    assert.equal(laptopVault.getText("XiaomiNew.md"), "Bài mới từ điện thoại");

    // 2) ZERO (conflict-...) files exist anywhere in Vault!
    assert.deepEqual([...laptopVault.files.keys()].sort(), ["Daily/Today.md", "XiaomiNew.md"]);

    // 3) Laptop won on both touched files (Daily/Today.md overwritten, Draft.md deleted)
    assert.equal(server.getRemoteText("Daily/Today.md"), "Bản Laptop sửa (cửa trên)");
    assert.equal(server.getRemoteText("Draft.md"), undefined);
    assert.equal(snap.overwrites.length, 2);

    // 4) 1-Tap Undo restores Xiaomi's 500-word Daily/Today.md AND deleted Draft.md straight from GitHub!
    const dailyOw = data.recentOverwrites.find((o) => o.path === "Daily/Today.md")!;
    const draftOw = data.recentOverwrites.find((o) => o.path === "Draft.md")!;

    await undoOverwriteFromGitHub({
      overwriteId: dailyOw.id,
      data,
      device: createDefaultDeviceConfig(false),
      vault: laptopVault,
      client,
      saveData: async () => {}
    });
    assert.equal(laptopVault.getText("Daily/Today.md"), "Đoạn 500 chữ viết trên Xiaomi");
    assert.equal(server.getRemoteText("Daily/Today.md"), "Đoạn 500 chữ viết trên Xiaomi");

    await undoOverwriteFromGitHub({
      overwriteId: draftOw.id,
      data,
      device: createDefaultDeviceConfig(false),
      vault: laptopVault,
      client,
      saveData: async () => {}
    });
    assert.equal(laptopVault.getText("Draft.md"), "Nháp đã viết thêm trên Xiaomi");
    assert.equal(server.getRemoteText("Draft.md"), "Nháp đã viết thêm trên Xiaomi");
    assert.equal(data.recentOverwrites.length, 0);
  });

  it("handles all 3 nodes online simultaneously by auto-rebasing on 422 non-fast-forward without re-uploading blobs", async () => {
    const server = new FakeGitHubServer();
    await server.putRemoteText("Shared.md", "Khởi đầu");

    const laptopVault = new MemoryVault();
    laptopVault.putText("Shared.md", "Khởi đầu");
    laptopVault.putText("LaptopNote.md", "Viết trên Laptop lúc cả 2 máy cùng online");

    const data = createFreshData();
    data.lastSyncedSha["Shared.md"] = (await gitBlobSha1(utf8ToBytes("Khởi đầu")));

    // Right before Laptop's PATCH ref lands, Xiaomi pushes XiaomiLive.md to GitHub!
    server.onBeforePatchRef = async () => {
      await server.putRemoteText("XiaomiLive.md", "Xiaomi vừa bấm đẩy cùng giây!");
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

    // Laptop uploaded its blob ONCE, auto-rebased onto Xiaomi's commit, pulled XiaomiLive.md, and pushed LaptopNote.md!
    assert.equal(server.uploadBlobCalls, 1);
    assert.equal(snap.pulledCount, 1);
    assert.equal(snap.pushedCount, 1);
    assert.equal(laptopVault.getText("XiaomiLive.md"), "Xiaomi vừa bấm đẩy cùng giây!");
    assert.equal(server.getRemoteText("XiaomiLive.md"), "Xiaomi vừa bấm đẩy cùng giây!");
    assert.equal(server.getRemoteText("LaptopNote.md"), "Viết trên Laptop lúc cả 2 máy cùng online");
  });

  it("resumes cleanly after 4G drops mid-Pull and mid-Push without re-transferring completed files", async () => {
    const server = new FakeGitHubServer();
    await server.putRemoteText("Notes/A.md", "Nội dung A");
    await server.putRemoteText("Notes/B.md", "Nội dung B");

    const vault = new MemoryVault();
    vault.putText("Local/One.md", "Upload 1");
    vault.putText("Local/Two.md", "Upload 2");

    const data = createFreshData();
    const client = new GitHubRelayClient({
      owner: "alann",
      repo: "vault",
      branch: "main",
      pat: "ghp_test",
      transport: server.transport
    });

    server.failAfterDownloads = 1;
    await assert.rejects(
      () =>
        runThreeStepSync({
          data,
          device: createDefaultDeviceConfig(true),
          vault,
          client,
          saveData: async () => {}
        }),
      (err: unknown) => err instanceof VaultRelayError && err.kind === "offline"
    );
    assert.equal(Object.keys(data.lastSyncedSha).length, 1);

    server.failAfterDownloads = null;
    server.failAfterUploads = 1;
    await assert.rejects(
      () =>
        runThreeStepSync({
          data,
          device: createDefaultDeviceConfig(true),
          vault,
          client,
          saveData: async () => {}
        }),
      (err: unknown) => err instanceof VaultRelayError && err.kind === "offline"
    );
    assert.equal(server.downloadBlobCalls, 2);
    assert.equal(server.uploadBlobCalls, 1);

    server.failAfterUploads = null;
    const finalSnap = await runThreeStepSync({
      data,
      device: createDefaultDeviceConfig(true),
      vault,
      client,
      saveData: async () => {}
    });

    assert.equal(finalSnap.pushedCount, 2);
    assert.equal(server.uploadBlobCalls, 2);
    assert.equal(server.getRemoteText("Local/One.md"), "Upload 1");
    assert.equal(server.getRemoteText("Local/Two.md"), "Upload 2");
  });
});
