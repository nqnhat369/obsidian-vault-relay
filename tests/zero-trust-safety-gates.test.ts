import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  base64ToBytes,
  bytesToBase64,
  bytesToUtf8,
  gitBlobSha1,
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
import VaultRelayPlugin from "../src/main.ts";
import {
  type HiddenFileStat,
  type LocalFileStat,
  type VaultStoragePort,
  countPendingLocalChanges,
  resolveConflictRecord,
  runThreeStepSync
} from "../src/sync-engine.ts";
import {
  DEFAULT_VAULT_RELAY_DATA,
  type SyncSnapshot,
  type VaultRelayData,
  createDefaultDeviceConfig,
  sanitizeDeviceConfig
} from "../src/types.ts";

if (!("window" in globalThis)) {
  Object.assign(globalThis, { window: globalThis });
}

class MemoryVault implements VaultStoragePort {
  readonly files = new Map<string, { bytes: Uint8Array; mtime: number }>();
  readonly hidden = new Map<string, { bytes: Uint8Array; mtime: number }>();
  readonly trashed: string[] = [];
  failNextWrite = false;
  private clock = 1_750_000_000_000;

  putText(filePath: string, content: string, fixedMtime?: number): void {
    this.clock += 10;
    this.files.set(filePath, {
      bytes: utf8ToBytes(content),
      mtime: fixedMtime ?? this.clock
    });
  }

  deleteLocal(filePath: string): void {
    this.files.delete(filePath);
  }

  getText(filePath: string): string | undefined {
    const entry = this.files.get(filePath);
    return entry ? bytesToUtf8(entry.bytes) : undefined;
  }

  listFiles(): Promise<LocalFileStat[]> {
    return Promise.resolve(
      [...this.files.entries()].map(([p, v]) => ({
        path: p,
        mtime: v.mtime,
        size: v.bytes.byteLength
      }))
    );
  }

  readBinary(filePath: string): Promise<Uint8Array> {
    const entry = this.files.get(filePath);
    if (!entry) return Promise.reject(new Error(`ENOENT: ${filePath}`));
    return Promise.resolve(new Uint8Array(entry.bytes));
  }

  writeBinary(filePath: string, bytes: Uint8Array): Promise<LocalFileStat> {
    if (this.failNextWrite) {
      this.failNextWrite = false;
      return Promise.reject(new Error("ENOSPC: disk full"));
    }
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

  readHidden(filePath: string): Promise<Uint8Array | null> {
    const entry = this.hidden.get(filePath);
    return Promise.resolve(entry ? new Uint8Array(entry.bytes) : null);
  }

  writeHidden(filePath: string, bytes: Uint8Array): Promise<void> {
    this.clock += 10;
    this.hidden.set(filePath, { bytes: new Uint8Array(bytes), mtime: this.clock });
    return Promise.resolve();
  }

  deleteHidden(filePath: string): Promise<void> {
    this.hidden.delete(filePath);
    return Promise.resolve();
  }

  listHidden(dir: string): Promise<HiddenFileStat[]> {
    const prefix = `${dir}/`;
    const out: HiddenFileStat[] = [];
    for (const [p, v] of this.hidden.entries()) {
      if (p.startsWith(prefix)) {
        out.push({ path: p, mtime: v.mtime, size: v.bytes.byteLength });
      }
    }
    return Promise.resolve(out);
  }
}

class MockGitHubRepo {
  headCommitSha = "c1";
  headTreeSha = "t1";
  blobs = new Map<string, Uint8Array>();
  trees = new Map<string, Map<string, string>>();
  commits = new Map<string, { treeSha: string; message: string; parents: string[] }>();
  commitCount = 0;

  failNextTreeWithStaleBlob = false;
  failNextTreeWithInvalidPath = false;
  failNextPatchWithStatus: number | null = null;
  corruptNextBlobDownload = false;
  forceRateLimitResetEpochSec: number | null = null;

  constructor() {
    this.trees.set("t1", new Map());
    this.commits.set("c1", { treeSha: "t1", message: "init", parents: [] });
  }

  async replaceAllRemoteFiles(files: Record<string, string>): Promise<Record<string, string>> {
    const nextMap = new Map<string, string>();
    const shas: Record<string, string> = {};
    for (const [filePath, text] of Object.entries(files)) {
      const bytes = utf8ToBytes(text);
      const sha = await gitBlobSha1(bytes);
      this.blobs.set(sha, bytes);
      nextMap.set(filePath, sha);
      shas[filePath] = sha;
    }
    const nextTree = `t${this.trees.size + 1}`;
    const nextCommit = `c${this.commits.size + 1}`;
    this.trees.set(nextTree, nextMap);
    this.commits.set(nextCommit, {
      treeSha: nextTree,
      message: "remote replace",
      parents: [this.headCommitSha]
    });
    this.headTreeSha = nextTree;
    this.headCommitSha = nextCommit;
    return shas;
  }

  async putRemoteText(filePath: string, text: string): Promise<string> {
    const bytes = utf8ToBytes(text);
    const sha = await gitBlobSha1(bytes);
    this.blobs.set(sha, bytes);
    const cur = new Map(this.trees.get(this.headTreeSha) || []);
    cur.set(filePath, sha);
    const nextTree = `t${this.trees.size + 1}`;
    const nextCommit = `c${this.commits.size + 1}`;
    this.trees.set(nextTree, cur);
    this.commits.set(nextCommit, {
      treeSha: nextTree,
      message: `remote ${filePath}`,
      parents: [this.headCommitSha]
    });
    this.headTreeSha = nextTree;
    this.headCommitSha = nextCommit;
    return sha;
  }

  deleteRemoteFile(filePath: string): void {
    const cur = new Map(this.trees.get(this.headTreeSha) || []);
    cur.delete(filePath);
    const nextTree = `t${this.trees.size + 1}`;
    const nextCommit = `c${this.commits.size + 1}`;
    this.trees.set(nextTree, cur);
    this.commits.set(nextCommit, {
      treeSha: nextTree,
      message: `delete ${filePath}`,
      parents: [this.headCommitSha]
    });
    this.headTreeSha = nextTree;
    this.headCommitSha = nextCommit;
  }

  getRemotePaths(): string[] {
    return [...(this.trees.get(this.headTreeSha)?.keys() || [])].sort();
  }

  getRemoteText(filePath: string): string | undefined {
    const sha = this.trees.get(this.headTreeSha)?.get(filePath);
    if (!sha) return undefined;
    const b = this.blobs.get(sha);
    return b ? bytesToUtf8(b) : undefined;
  }

  readonly transport = async (req: HttpRequestOptions): Promise<HttpResponseResult> => {
    assertPinnedRepoUrl(req.url, "nqnhat369", "vault");
    const p = new URL(req.url).pathname;
    const body = req.body ? (JSON.parse(req.body) as Record<string, unknown>) : {};
    const asStr = (v: unknown): string => (typeof v === "string" ? v : "");
    const reply = (
      status: number,
      json: unknown,
      extraHeaders: Record<string, string> = {}
    ): HttpResponseResult => ({
      status,
      headers: { "x-ratelimit-remaining": "4999", "x-ratelimit-limit": "5000", ...extraHeaders },
      text: JSON.stringify(json),
      json
    });

    if (this.forceRateLimitResetEpochSec !== null) {
      const reset = String(this.forceRateLimitResetEpochSec);
      this.forceRateLimitResetEpochSec = null;
      return reply(
        403,
        { message: "API rate limit exceeded" },
        { "x-ratelimit-remaining": "0", "x-ratelimit-reset": reset }
      );
    }

    if (req.method === "GET" && p === "/repos/nqnhat369/vault") {
      return reply(200, { full_name: "nqnhat369/vault", private: true, default_branch: "main" });
    }
    if (req.method === "GET" && p === "/repos/nqnhat369/vault/git/ref/heads/main") {
      return reply(200, { object: { sha: this.headCommitSha } });
    }
    if (req.method === "GET" && p.startsWith("/repos/nqnhat369/vault/git/commits/")) {
      const sha = p.split("/").pop() || "";
      const c = this.commits.get(sha);
      return c ? reply(200, { sha, tree: { sha: c.treeSha } }) : reply(404, { message: "Not Found" });
    }
    if (req.method === "GET" && p.startsWith("/repos/nqnhat369/vault/git/trees/")) {
      const sha = p.split("/").pop() || "";
      const m = this.trees.get(sha) || new Map<string, string>();
      return reply(200, {
        sha,
        truncated: false,
        tree: [...m.entries()].map(([filePath, blobSha]) => ({
          path: filePath,
          type: "blob",
          sha: blobSha
        }))
      });
    }
    if (req.method === "GET" && p.startsWith("/repos/nqnhat369/vault/git/blobs/")) {
      const sha = p.split("/").pop() || "";
      const b = this.blobs.get(sha);
      if (!b) return reply(404, { message: "Not Found" });
      if (this.corruptNextBlobDownload) {
        this.corruptNextBlobDownload = false;
        return reply(200, { sha, encoding: "base64", content: bytesToBase64(utf8ToBytes("CORRUPTED")) });
      }
      return reply(200, { sha, encoding: "base64", content: bytesToBase64(b) });
    }
    if (req.method === "POST" && p === "/repos/nqnhat369/vault/git/blobs") {
      const bytes = base64ToBytes(asStr(body.content));
      const sha = await gitBlobSha1(bytes);
      this.blobs.set(sha, bytes);
      return reply(201, { sha });
    }
    if (req.method === "POST" && p === "/repos/nqnhat369/vault/git/trees") {
      if (this.failNextTreeWithStaleBlob) {
        this.failNextTreeWithStaleBlob = false;
        return reply(422, { message: "Missing blob sha" });
      }
      if (this.failNextTreeWithInvalidPath) {
        this.failNextTreeWithInvalidPath = false;
        return reply(422, { message: "Invalid tree.path value" });
      }
      const base = new Map(this.trees.get(asStr(body.base_tree)) || []);
      const entries = Array.isArray(body.tree)
        ? (body.tree as Array<{ path: string; sha: string | null }>)
        : [];
      for (const e of entries) {
        if (e.sha === null) base.delete(e.path);
        else base.set(e.path, e.sha);
      }
      const nextTree = `t${this.trees.size + 1}`;
      this.trees.set(nextTree, base);
      return reply(201, { sha: nextTree });
    }
    if (req.method === "POST" && p === "/repos/nqnhat369/vault/git/commits") {
      const nextCommit = `c${this.commits.size + 1}`;
      const parents = Array.isArray(body.parents)
        ? body.parents.filter((x): x is string => typeof x === "string")
        : [];
      this.commits.set(nextCommit, {
        treeSha: asStr(body.tree),
        message: asStr(body.message),
        parents
      });
      return reply(201, { sha: nextCommit });
    }
    if (req.method === "PATCH" && p === "/repos/nqnhat369/vault/git/refs/heads/main") {
      if (this.failNextPatchWithStatus !== null) {
        const status = this.failNextPatchWithStatus;
        this.failNextPatchWithStatus = null;
        return reply(status, { message: "Update is not a fast forward" });
      }
      this.headCommitSha = asStr(body.sha);
      const c = this.commits.get(this.headCommitSha);
      if (c) this.headTreeSha = c.treeSha;
      this.commitCount++;
      return reply(200, { object: { sha: this.headCommitSha } });
    }
    return reply(404, { message: `Unhandled ${req.method} ${p}` });
  };
}

function makeData(): VaultRelayData {
  return {
    ...DEFAULT_VAULT_RELAY_DATA,
    repo: "nqnhat369/vault",
    branch: "main",
    lastSyncedSha: {},
    localHashCache: {},
    uploadedBlobCache: {},
    recentOverwrites: [],
    conflictQueue: []
  };
}

function makeClient(server: MockGitHubRepo): GitHubRelayClient {
  return new GitHubRelayClient({
    owner: "nqnhat369",
    repo: "vault",
    branch: "main",
    pat: "github_pat_zero_trust",
    transport: server.transport,
    sleepFn: () => Promise.resolve()
  });
}

void describe("Zero-Trust P0 Safety Gates — Mass-Delete, First-Sync Disjoint & Reverse Delete-vs-Modify", () => {
  void it("guards full remote replacement both with baseline (Mass-Delete Gate) and without baseline (First-Sync Gate)", async () => {
    // Case A: Vault had synced baseline -> GitHub replaced ALL files with a new set
    const serverA = new MockGitHubRepo();
    const vaultA = new MemoryVault();
    const dataA = makeData();
    const oldShas = await serverA.replaceAllRemoteFiles({
      "Old1.md": "old 1",
      "Old2.md": "old 2",
      "Old3.md": "old 3"
    });
    vaultA.putText("Old1.md", "old 1");
    vaultA.putText("Old2.md", "old 2");
    vaultA.putText("Old3.md", "old 3");
    dataA.lastSyncedSha = { ...oldShas };

    // Replace everything on GitHub with completely new filenames
    await serverA.replaceAllRemoteFiles({
      "New1.md": "new 1",
      "New2.md": "new 2"
    });

    let gateSnapA: SyncSnapshot | null = null;
    await assert.rejects(
      () =>
        runThreeStepSync({
          data: dataA,
          device: createDefaultDeviceConfig(false),
          vault: vaultA,
          client: makeClient(serverA),
          saveData: () => Promise.resolve(),
          onProgress: (s) => {
            gateSnapA = s;
          }
        }),
      (err: unknown) => err instanceof VaultRelayError && err.kind === "mass-delete-gate"
    );
    assert.equal((gateSnapA as SyncSnapshot | null)?.stage, "mass-delete-choice");
    assert.equal((gateSnapA as SyncSnapshot | null)?.massDeleteDirection, "local");
    assert.deepEqual((gateSnapA as SyncSnapshot | null)?.massDeleteLocalPaths, [
      "Old1.md",
      "Old2.md",
      "Old3.md"
    ]);
    // Nothing trashed before confirmation
    assert.equal(vaultA.trashed.length, 0);

    // Confirming delete trashes old local files and pulls new GitHub files cleanly
    const confirmedA = await runThreeStepSync({
      data: dataA,
      device: createDefaultDeviceConfig(false),
      vault: vaultA,
      client: makeClient(serverA),
      massDeleteStrategy: "confirm-delete",
      saveData: () => Promise.resolve()
    });
    assert.equal(confirmedA.trashedCount, 3);
    assert.equal(confirmedA.pulledCount, 2);
    assert.deepEqual([...vaultA.files.keys()].sort(), ["New1.md", "New2.md"]);
    assert.deepEqual(serverA.getRemotePaths(), ["New1.md", "New2.md"]);

    // Case B: Empty baseline (lastSyncedSha === {}) + disjoint local & remote files -> First-Sync Gate triggers
    const serverB = new MockGitHubRepo();
    const vaultB = new MemoryVault();
    const dataB = makeData();
    await serverB.replaceAllRemoteFiles({ "CloudA.md": "cloud a", "CloudB.md": "cloud b" });
    vaultB.putText("LocalOld1.md", "local 1");
    vaultB.putText("LocalOld2.md", "local 2");

    let gateSnapB: SyncSnapshot | null = null;
    await assert.rejects(
      () =>
        runThreeStepSync({
          data: dataB,
          device: createDefaultDeviceConfig(false),
          vault: vaultB,
          client: makeClient(serverB),
          saveData: () => Promise.resolve(),
          onProgress: (s) => {
            gateSnapB = s;
          }
        }),
      (err: unknown) => err instanceof VaultRelayError && err.kind === "first-sync-gate"
    );
    assert.equal((gateSnapB as SyncSnapshot | null)?.stage, "first-sync-choice");

    // Choosing prefer-cloud replaces local with cloud (trashes local-only, pulls remote-only)
    const snapB = await runThreeStepSync({
      data: dataB,
      device: createDefaultDeviceConfig(false),
      vault: vaultB,
      client: makeClient(serverB),
      firstSyncStrategy: "prefer-cloud",
      saveData: () => Promise.resolve()
    });
    assert.equal(snapB.trashedCount, 2);
    assert.equal(snapB.pulledCount, 2);
    assert.deepEqual([...vaultB.files.keys()].sort(), ["CloudA.md", "CloudB.md"]);
    assert.deepEqual(serverB.getRemotePaths(), ["CloudA.md", "CloudB.md"]);

    // Case C: First-Sync Gate with merge-both keeps disjoint files from both sides
    const serverC = new MockGitHubRepo();
    const vaultC = new MemoryVault();
    const dataC = makeData();
    await serverC.replaceAllRemoteFiles({ "CloudOnly.md": "c" });
    vaultC.putText("LocalOnly.md", "l");
    const snapC = await runThreeStepSync({
      data: dataC,
      device: createDefaultDeviceConfig(false),
      vault: vaultC,
      client: makeClient(serverC),
      firstSyncStrategy: "merge-both",
      saveData: () => Promise.resolve()
    });
    assert.equal(snapC.pulledCount, 1);
    assert.equal(snapC.pushedCount, 1);
    assert.deepEqual([...vaultC.files.keys()].sort(), ["CloudOnly.md", "LocalOnly.md"]);
    assert.deepEqual(serverC.getRemotePaths(), ["CloudOnly.md", "LocalOnly.md"]);
  });

  void it("blocks mass local deletion at Mass-Delete Gate instead of wiping GitHub, and supports restore-all", async () => {
    const server = new MockGitHubRepo();
    const vault = new MemoryVault();
    const data = makeData();
    const shas = await server.replaceAllRemoteFiles({
      "Note1.md": "1",
      "Note2.md": "2",
      "Note3.md": "3",
      "Note4.md": "4",
      "Note5.md": "5"
    });
    data.lastSyncedSha = { ...shas };
    // User deleted ALL files locally
    const commitsBefore = server.commitCount;

    let gateSnap: SyncSnapshot | null = null;
    await assert.rejects(
      () =>
        runThreeStepSync({
          data,
          device: createDefaultDeviceConfig(false),
          vault,
          client: makeClient(server),
          saveData: () => Promise.resolve(),
          onProgress: (s) => {
            gateSnap = s;
          }
        }),
      (err: unknown) => err instanceof VaultRelayError && err.kind === "mass-delete-gate"
    );
    assert.equal((gateSnap as SyncSnapshot | null)?.stage, "mass-delete-choice");
    assert.equal((gateSnap as SyncSnapshot | null)?.massDeleteDirection, "remote");
    assert.equal(server.commitCount, commitsBefore);
    assert.equal(server.getRemotePaths().length, 5);

    // Choosing restore-all restores all 5 notes from GitHub without deleting anything
    const restoredSnap = await runThreeStepSync({
      data,
      device: createDefaultDeviceConfig(false),
      vault,
      client: makeClient(server),
      massDeleteStrategy: "restore-all",
      saveData: () => Promise.resolve()
    });
    assert.equal(restoredSnap.deletedRemoteCount, 0);
    assert.equal(restoredSnap.pulledCount, 5);
    assert.equal(vault.files.size, 5);
    assert.equal(server.getRemotePaths().length, 5);
  });

  void it("detects remote-delete vs local-modify (L && B && !R && L !== B) as conflict instead of silently pushing", async () => {
    const server = new MockGitHubRepo();
    const vault = new MemoryVault();
    const data = makeData();
    data.conflictMode = "ask";

    const baseSha = await server.putRemoteText("Important.md", "v1");
    data.lastSyncedSha["Important.md"] = baseSha;
    // Remote deleted the note, while local edited it
    server.deleteRemoteFile("Important.md");
    vault.putText("Important.md", "v2 local edit");

    const snap = await runThreeStepSync({
      data,
      device: createDefaultDeviceConfig(false),
      vault,
      client: makeClient(server),
      saveData: () => Promise.resolve()
    });
    assert.equal(snap.pushedCount, 0);
    assert.equal(server.getRemoteText("Important.md"), undefined);
    assert.equal(data.conflictQueue.length, 1);
    assert.equal(data.conflictQueue[0].status, "pending-choice");
    assert.equal(data.conflictQueue[0].reason, "delete-vs-modify");
    assert.equal(data.conflictQueue[0].cloudSha, null);
    assert.ok(data.conflictQueue[0].localBackupPath);

    // Accepting cloud deletion via resolveConflictRecord trashes local & clears conflict
    await resolveConflictRecord({
      conflictId: data.conflictQueue[0].id,
      action: "use-cloud",
      data,
      device: createDefaultDeviceConfig(false),
      vault,
      client: makeClient(server),
      saveData: () => Promise.resolve()
    });
    assert.equal(vault.getText("Important.md"), undefined);
    assert.equal(vault.trashed.includes("Important.md"), true);
    assert.equal(data.conflictQueue.length, 0);
  });
});

void describe("Zero-Trust P1 & P2 — Retry, Cache, Validation & Hardening", () => {
  void it("recovers from stale-blob (422) followed by non-fast-forward (422/409) via attempt=1 retry", async () => {
    const server = new MockGitHubRepo();
    const vault = new MemoryVault();
    const data = makeData();
    const baseSha = await server.putRemoteText("Doc.md", "base");
    data.lastSyncedSha["Doc.md"] = baseSha;
    vault.putText("Doc.md", "local change");

    server.failNextTreeWithStaleBlob = true;
    server.failNextPatchWithStatus = 409;

    const snap = await runThreeStepSync({
      data,
      device: createDefaultDeviceConfig(false),
      vault,
      client: makeClient(server),
      saveData: () => Promise.resolve()
    });
    assert.equal(snap.stage, "done");
    assert.equal(server.getRemoteText("Doc.md"), "local change");

    // Non-blob 422 validation error must NOT be misclassified as stale-blob
    server.failNextTreeWithInvalidPath = true;
    vault.putText("Doc.md", "another change");
    await assert.rejects(
      () =>
        runThreeStepSync({
          data,
          device: createDefaultDeviceConfig(false),
          vault,
          client: makeClient(server),
          saveData: () => Promise.resolve()
        }),
      (err: unknown) => err instanceof VaultRelayError && err.kind === "api"
    );
  });

  void it("re-hashes files within 2s mtime freshness window and verifies SHA-1 before trashLocalFirst", async () => {
    const vault = new MemoryVault();
    const data = makeData();
    const nowMs = 1_750_000_005_000;
    const oldSha = await gitBlobSha1(utf8ToBytes("aaaa"));
    data.lastSyncedSha["SameSize.md"] = oldSha;
    data.localHashCache["SameSize.md"] = { mtime: nowMs - 500, size: 4, sha: oldSha };
    // Modified to same byte length (4 bytes) with identical mtime within 2s of nowMs
    vault.putText("SameSize.md", "bbbb", nowMs - 500);

    const pending = await countPendingLocalChanges(data, vault, undefined, nowMs);
    assert.equal(pending, 1);

    // Corrupted download on trashLocalFirst must abort BEFORE trashing local file
    const server = new MockGitHubRepo();
    const vault2 = new MemoryVault();
    const data2 = makeData();
    await server.putRemoteText("Safe.md", "cloud good");
    vault2.putText("Safe.md", "local good");
    server.corruptNextBlobDownload = true;

    await assert.rejects(
      () =>
        runThreeStepSync({
          data: data2,
          device: createDefaultDeviceConfig(false),
          vault: vault2,
          client: makeClient(server),
          firstSyncStrategy: "prefer-cloud",
          saveData: () => Promise.resolve()
        }),
      (err: unknown) => err instanceof VaultRelayError && err.kind === "api"
    );
    assert.equal(vault2.getText("Safe.md"), "local good");
    assert.equal(vault2.trashed.length, 0);
  });

  void it("hardens parseRepoSlug, assertPinnedRepoUrl, rate-limit reset hint, selectRepository localHashCache, and session-ram default", async () => {
    // 1. Default tokenPersistence on zero-trust is session-ram
    assert.equal(createDefaultDeviceConfig(false).tokenPersistence, "session-ram");
    assert.equal(sanitizeDeviceConfig({}, false).tokenPersistence, "session-ram");
    assert.equal(sanitizeDeviceConfig({ tokenPersistence: "device-local", pat: "p" }, false).tokenPersistence, "device-local");

    // 2. parseRepoSlug blocks '.', '..', invalid GitHub owners
    assert.equal(parseRepoSlug("../repo"), null);
    assert.equal(parseRepoSlug("./repo"), null);
    assert.equal(parseRepoSlug("-badowner/repo"), null);
    assert.equal(parseRepoSlug("bad--owner/repo"), null);
    assert.equal(parseRepoSlug("owner/.."), null);
    assert.deepEqual(parseRepoSlug("nqnhat369/vault"), {
      owner: "nqnhat369",
      repo: "vault",
      normalized: "nqnhat369/vault"
    });

    // 3. assertPinnedRepoUrl blocks double-encoding and fragments, allows legitimate '..' inside filename
    assert.doesNotThrow(() =>
      assertPinnedRepoUrl(
        "https://api.github.com/repos/nqnhat369/vault/contents/v1..v2.md",
        "nqnhat369",
        "vault"
      )
    );
    for (const bad of [
      "https://api.github.com/repos/nqnhat369/vault#frag",
      "https://api.github.com/repos/nqnhat369/vault/%252e%252e/other",
      "https://api.github.com/repos/nqnhat369/vault/%252fother"
    ]) {
      assert.throws(
        () => assertPinnedRepoUrl(bad, "nqnhat369", "vault"),
        (err: unknown) => err instanceof VaultRelayError && err.kind === "untrusted-url"
      );
    }

    // 4. Primary rate-limit includes x-ratelimit-reset wait duration
    const server = new MockGitHubRepo();
    server.forceRateLimitResetEpochSec = Math.floor(Date.now() / 1000) + 600;
    await assert.rejects(
      () => makeClient(server).verifyRepoAccess(),
      (err: unknown) =>
        err instanceof VaultRelayError &&
        err.kind === "rate-limit" &&
        /resets in ~\d+ min/.test(err.message)
    );

    // 5. selectRepository clears localHashCache on repo change, preserves baseline on same-repo re-arm
    const fakeApp = {
      vault: { getName: () => "TestVault" },
      loadLocalStorage: () => null,
      saveLocalStorage: () => undefined
    };
    const plugin = new VaultRelayPlugin(fakeApp as never, { id: "vault-relay" } as never);
    plugin.dataState.repo = "nqnhat369/vault";
    plugin.dataState.lastSyncedSha = { "A.md": "sha1" };
    plugin.dataState.localHashCache = { "A.md": { mtime: 100, size: 5, sha: "sha1" } };

    // Same repo (even different case) preserves baseline & cache
    await plugin.selectRepository("NQNhat369/Vault");
    assert.deepEqual(plugin.dataState.lastSyncedSha, { "A.md": "sha1" });
    assert.ok(plugin.dataState.localHashCache["A.md"]);

    // Switching to a different repo clears both lastSyncedSha and localHashCache
    await plugin.selectRepository("nqnhat369/other-vault");
    assert.deepEqual(plugin.dataState.lastSyncedSha, {});
    assert.deepEqual(plugin.dataState.localHashCache, {});
  });
});
