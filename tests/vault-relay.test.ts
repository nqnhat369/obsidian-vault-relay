import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  base64ToBytes,
  buildConflictPath,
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
  resolveConflictEntry,
  runThreeStepSync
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

/**
 * In-memory fake GitHub REST & Git Data API server for deterministic end-to-end tests.
 */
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
      // Simulate GitHub wrapping base64 every 60 chars with \n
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
    activeConflicts: []
  };
}

describe("Vault Relay Crypto & Path Guards", () => {
  it("computes exact Git blob SHA-1 matching git hash-object for UTF-8 Vietnamese & empty files", async () => {
    const emptySha = await gitBlobSha1(new Uint8Array(0));
    assert.equal(emptySha, "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391");

    const sample = "Ghi chú tiếng Việt trên Xiaomi 4G & Laptop Hotspot!\nDòng 2 🚀\n";
    const expectedGitSha = execFileSync("git", ["hash-object", "--stdin"], {
      input: sample
    })
      .toString("utf8")
      .trim();
    const actualSha = await gitBlobSha1(utf8ToBytes(sample));
    assert.equal(actualSha, expectedGitSha);
  });

  it("round-trips large >100KB binary payloads through chunked Base64 without Buffer", () => {
    const big = new Uint8Array(135_000);
    for (let i = 0; i < big.length; i++) {
      big[i] = (i * 31 + 7) & 0xff;
    }
    const b64 = bytesToBase64(big).replace(/(.{76})/g, "$1\r\n");
    const decoded = base64ToBytes(b64);
    assert.deepEqual(decoded, big);
  });

  it("parses repo slugs and full GitHub URLs safely", () => {
    assert.deepEqual(parseRepoSlug("alann5245-crypto/my-vault"), {
      owner: "alann5245-crypto",
      repo: "my-vault",
      normalized: "alann5245-crypto/my-vault"
    });
    assert.deepEqual(parseRepoSlug("https://github.com/alann5245-crypto/my-vault.git/"), {
      owner: "alann5245-crypto",
      repo: "my-vault",
      normalized: "alann5245-crypto/my-vault"
    });
    assert.equal(parseRepoSlug("../evil/repo"), null);
    assert.equal(normalizeVaultPath("../secret.txt"), null);
  });

  it("enforces hard security lock on data.json, workspace*.json, .trash, and conflict copies", () => {
    assert.equal(isProtectedPath(".obsidian/plugins/vault-relay/data.json", true), true);
    assert.equal(isProtectedPath(".obsidian/workspace.json", true), true);
    assert.equal(isProtectedPath(".obsidian/workspace-mobile.json", true), true);
    assert.equal(isProtectedPath(".obsidian/cache/abc.bin", true), true);
    assert.equal(isProtectedPath(".obsidian/hotkeys.json", false), true);
    assert.equal(isProtectedPath(".obsidian/hotkeys.json", true), false);
    assert.equal(isProtectedPath(".trash/old.md", true), true);
    assert.equal(isProtectedPath("Inbox/Note (conflict-laptop-20261127-1930).md", false), true);
    assert.equal(isProtectedPath("Inbox/Note.md", false), false);

    const cPath = buildConflictPath("Study/Chapter 1.md", "Laptop", new Date(2026, 10, 27, 19, 5));
    assert.equal(cPath, "Study/Chapter 1 (conflict-laptop-20261127-1905).md");
  });
});

describe("Vault Relay 3-Step Sync Engine", () => {
  it("bootstraps a brand-new empty private GitHub repo on the very first click", async () => {
    const server = new FakeGitHubServer();
    server.isEmpty = true;
    server.trees.clear();
    server.commits.clear();

    const vault = new MemoryVault();
    vault.putText("Inbox/Note 1.md", "# Xin chào từ Xiaomi");
    vault.putText("Inbox/Note 2.md", "# Ghi chú số 2");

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
    assert.equal(server.getRemoteText("Inbox/Note 1.md"), "# Xin chào từ Xiaomi");
    assert.equal(server.getRemoteText("Inbox/Note 2.md"), "# Ghi chú số 2");
    assert.equal(await countPendingLocalChanges(data, vault), 0);
  });

  it("splits concurrent offline Laptop + 4G Xiaomi edits into conflict copy and resolves 1-tap Keep Local", async () => {
    const server = new FakeGitHubServer();
    const baseSha = await server.putRemoteText("Daily/2026-11-27.md", "Bản gốc ban đầu");

    const laptopVault = new MemoryVault();
    laptopVault.putText("Daily/2026-11-27.md", "Bản gõ offline trên Laptop");

    const data = createFreshData();
    data.lastSyncedSha["Daily/2026-11-27.md"] = baseSha;

    // Meanwhile Xiaomi pushed an update on 4G
    await server.putRemoteText("Daily/2026-11-27.md", "Bản sửa mới trên Xiaomi 4G");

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
      saveData: async () => {},
      now: () => new Date(2026, 10, 27, 20, 15)
    });

    assert.equal(snap.conflictCount, 1);
    assert.equal(data.activeConflicts.length, 1);

    const conflict = data.activeConflicts[0];
    assert.equal(conflict.conflictPath, "Daily/2026-11-27 (conflict-laptop-20261127-2015).md");
    assert.equal(laptopVault.getText("Daily/2026-11-27.md"), "Bản sửa mới trên Xiaomi 4G");
    assert.equal(laptopVault.getText(conflict.conflictPath), "Bản gõ offline trên Laptop");

    // User taps "Giữ máy này" on Conflict Card -> restores Laptop version & trashes temp copy
    await resolveConflictEntry({
      conflictId: conflict.id,
      choice: "keep-local",
      data,
      vault: laptopVault,
      saveData: async () => {}
    });

    assert.equal(data.activeConflicts.length, 0);
    assert.equal(laptopVault.getText("Daily/2026-11-27.md"), "Bản gõ offline trên Laptop");
    assert.equal(laptopVault.trashed.includes(conflict.conflictPath), true);

    // Next sync cleanly pushes the chosen Laptop version to GitHub in 1 commit
    const snap2 = await runThreeStepSync({
      data,
      device: createDefaultDeviceConfig(false),
      vault: laptopVault,
      client,
      saveData: async () => {}
    });
    assert.equal(snap2.pushedCount, 1);
    assert.equal(server.getRemoteText("Daily/2026-11-27.md"), "Bản gõ offline trên Laptop");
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

    // 1) Simulate 4G drop after downloading 1 of 2 remote files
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

    // 2) Reconnect 4G, but drop during Step 3 after uploading 1 of 2 local blobs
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
    // Remote file #1 was NOT downloaded a second time!
    assert.equal(server.downloadBlobCalls, 2);
    assert.equal(server.uploadBlobCalls, 1);
    assert.equal(Object.keys(data.uploadedBlobCache).length, 1);

    // 3) Third tap completes remaining 1 blob upload + atomic commit!
    server.failAfterUploads = null;
    const finalSnap = await runThreeStepSync({
      data,
      device: createDefaultDeviceConfig(true),
      vault,
      client,
      saveData: async () => {}
    });

    assert.equal(finalSnap.pushedCount, 2);
    assert.equal(server.uploadBlobCalls, 2); // Only uploaded the 1 remaining blob!
    assert.equal(server.getRemoteText("Local/One.md"), "Upload 1");
    assert.equal(server.getRemoteText("Local/Two.md"), "Upload 2");
  });

  it("moves remotely deleted untouched files to .trash, preserves offline-edited files, and skips >15MB files safely", async () => {
    const server = new FakeGitHubServer();
    const untouchedSha = await server.putRemoteText("Old.md", "Sẽ xoá từ điện thoại");
    const editedSha = await server.putRemoteText("KeepAlive.md", "Bản cũ");

    const vault = new MemoryVault();
    vault.putText("Old.md", "Sẽ xoá từ điện thoại");
    vault.putText("KeepAlive.md", "Laptop đã sửa thêm đoạn quan trọng khi offline!");
    vault.putBytes("Videos/Lecture.mp4", new Uint8Array(2 * 1024 * 1024)); // 2 MB with maxFileSizeMB = 1

    const data = createFreshData();
    data.maxFileSizeMB = 1;
    data.lastSyncedSha["Old.md"] = untouchedSha;
    data.lastSyncedSha["KeepAlive.md"] = editedSha;

    // Phone deletes both on GitHub
    server.removeRemoteFile("Old.md");
    server.removeRemoteFile("KeepAlive.md");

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
      vault,
      client,
      saveData: async () => {}
    });

    assert.equal(snap.trashedCount, 1);
    assert.deepEqual(vault.trashed, ["Old.md"]);
    assert.equal(snap.pushedCount, 1);
    assert.equal(
      server.getRemoteText("KeepAlive.md"),
      "Laptop đã sửa thêm đoạn quan trọng khi offline!"
    );
    assert.deepEqual(snap.skippedLargePaths, ["Videos/Lecture.mp4"]);
    assert.equal(server.getRemoteText("Videos/Lecture.mp4"), undefined);
  });
});
