import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  base64ToBytes,
  bytesToBase64,
  bytesToUtf8,
  gitBlobSha1,
  isProtectedPath,
  utf8ToBytes
} from "../src/crypto-git.ts";
import {
  GitHubRelayClient,
  type HttpRequestOptions,
  type HttpResponseResult,
  VaultRelayError,
  assertAllowedGitHubUrl,
  assertPinnedRepoUrl,
  parseNextPageUrl
} from "../src/github-api.ts";
import {
  CONFLICT_STORE_DIR,
  type HiddenFileStat,
  type LocalFileStat,
  type VaultStoragePort,
  buildKeepBothPath,
  pruneConflictStore,
  resolveConflictRecord,
  runThreeStepSync
} from "../src/sync-engine.ts";
import {
  DEFAULT_VAULT_RELAY_DATA,
  type SyncSnapshot,
  type VaultRelayData,
  createDefaultDeviceConfig
} from "../src/types.ts";

if (!("window" in globalThis)) {
  Object.assign(globalThis, { window: globalThis });
}

class HiddenAwareMemoryVault implements VaultStoragePort {
  readonly files = new Map<string, { bytes: Uint8Array; mtime: number }>();
  readonly hidden = new Map<string, { bytes: Uint8Array; mtime: number }>();
  readonly trashed: string[] = [];
  private clock = 1_750_000_000_000;

  putText(filePath: string, content: string): void {
    this.clock += 10;
    this.files.set(filePath, { bytes: utf8ToBytes(content), mtime: this.clock });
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

class MiniGitHubMock {
  headCommitSha = "c1";
  headTreeSha = "t1";
  blobs = new Map<string, Uint8Array>();
  trees = new Map<string, Map<string, string>>();
  commits = new Map<string, { treeSha: string; message: string }>();
  missingBlobShas = new Set<string>();
  uploadBlobCalls = 0;

  constructor() {
    this.trees.set("t1", new Map());
    this.commits.set("c1", { treeSha: "t1", message: "init" });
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
    this.commits.set(nextCommit, { treeSha: nextTree, message: `remote ${filePath}` });
    this.headTreeSha = nextTree;
    this.headCommitSha = nextCommit;
    return sha;
  }

  getRemoteText(filePath: string): string | undefined {
    const sha = this.trees.get(this.headTreeSha)?.get(filePath);
    if (!sha) return undefined;
    const b = this.blobs.get(sha);
    return b ? bytesToUtf8(b) : undefined;
  }

  readonly transport = async (req: HttpRequestOptions): Promise<HttpResponseResult> => {
    const p = new URL(req.url).pathname;
    const body = req.body ? (JSON.parse(req.body) as Record<string, unknown>) : {};
    const ok = (status: number, json: unknown): HttpResponseResult => ({
      status,
      headers: { "x-ratelimit-remaining": "4999", "x-ratelimit-limit": "5000" },
      text: JSON.stringify(json),
      json
    });

    if (req.method === "GET" && p === "/repos/nqnhat369/vault") {
      return ok(200, { full_name: "nqnhat369/vault", private: true, default_branch: "main" });
    }
    if (req.method === "GET" && p === "/repos/nqnhat369/vault/git/ref/heads/main") {
      return ok(200, { object: { sha: this.headCommitSha } });
    }
    if (req.method === "GET" && p.startsWith("/repos/nqnhat369/vault/git/commits/")) {
      const sha = p.split("/").pop() || "";
      const c = this.commits.get(sha);
      return c ? ok(200, { sha, tree: { sha: c.treeSha } }) : ok(404, { message: "Not Found" });
    }
    if (req.method === "GET" && p.startsWith("/repos/nqnhat369/vault/git/trees/")) {
      const sha = p.split("/").pop() || "";
      const m = this.trees.get(sha) || new Map<string, string>();
      return ok(200, {
        sha,
        truncated: false,
        tree: [...m.entries()].map(([path, blobSha]) => ({ path, type: "blob", sha: blobSha }))
      });
    }
    if (req.method === "GET" && p.startsWith("/repos/nqnhat369/vault/git/blobs/")) {
      const sha = p.split("/").pop() || "";
      if (this.missingBlobShas.has(sha)) {
        return ok(404, { message: "Not Found" });
      }
      const b = this.blobs.get(sha);
      return b ? ok(200, { sha, encoding: "base64", content: bytesToBase64(b) }) : ok(404, { message: "Not Found" });
    }
    const asStr = (v: unknown): string => (typeof v === "string" ? v : "");
    if (req.method === "POST" && p === "/repos/nqnhat369/vault/git/blobs") {
      this.uploadBlobCalls++;
      const bytes = base64ToBytes(asStr(body.content));
      const sha = await gitBlobSha1(bytes);
      this.blobs.set(sha, bytes);
      return ok(201, { sha });
    }
    if (req.method === "POST" && p === "/repos/nqnhat369/vault/git/trees") {
      const base = new Map(this.trees.get(asStr(body.base_tree)) || []);
      const entries = Array.isArray(body.tree) ? (body.tree as Array<{ path: string; sha: string | null }>) : [];
      for (const e of entries) {
        if (e.sha === null) base.delete(e.path);
        else base.set(e.path, e.sha);
      }
      const nextTree = `t${this.trees.size + 1}`;
      this.trees.set(nextTree, base);
      return ok(201, { sha: nextTree });
    }
    if (req.method === "POST" && p === "/repos/nqnhat369/vault/git/commits") {
      const nextCommit = `c${this.commits.size + 1}`;
      this.commits.set(nextCommit, { treeSha: asStr(body.tree), message: asStr(body.message) });
      return ok(201, { sha: nextCommit });
    }
    if (req.method === "PATCH" && p === "/repos/nqnhat369/vault/git/refs/heads/main") {
      this.headCommitSha = asStr(body.sha);
      const c = this.commits.get(this.headCommitSha);
      if (c) this.headTreeSha = c.treeSha;
      return ok(200, { object: { sha: this.headCommitSha } });
    }
    return ok(404, { message: `Unhandled ${req.method} ${p}` });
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

function makeClient(server: MiniGitHubMock): GitHubRelayClient {
  return new GitHubRelayClient({
    owner: "nqnhat369",
    repo: "vault",
    branch: "main",
    pat: "github_pat_test",
    transport: server.transport
  });
}

void describe("Vault Relay v3.5.0 — 4-Tier Conflicts, Pruning, Mass Gate & Outbound URL Firewall", () => {
  void it("auto-merges non-overlapping Markdown edits, backs up both sides in .vault-relay/conflicts, and supports 1-tap revert", async () => {
    const server = new MiniGitHubMock();
    const vault = new HiddenAwareMemoryVault();
    const data = makeData();
    const baseText = ["# Daily", "", "Top section", "", "Bottom section"].join("\n");
    const baseSha = await server.putRemoteText("Daily.md", baseText);
    data.lastSyncedSha["Daily.md"] = baseSha;

    // Phone edits bottom, Laptop edits top
    await server.putRemoteText("Daily.md", ["# Daily", "", "Top section", "", "Bottom section (phone)"].join("\n"));
    vault.putText("Daily.md", ["# Daily (laptop)", "", "Top section", "", "Bottom section"].join("\n"));

    const snap = await runThreeStepSync({
      data,
      device: createDefaultDeviceConfig(false),
      vault,
      client: makeClient(server),
      saveData: () => Promise.resolve()
    });

    const expectedMerged = ["# Daily (laptop)", "", "Top section", "", "Bottom section (phone)"].join("\n");
    assert.equal(snap.mergedCount, 1);
    assert.equal(snap.overwrites.length, 0);
    assert.equal(vault.getText("Daily.md"), expectedMerged);
    assert.equal(server.getRemoteText("Daily.md"), expectedMerged);
    assert.equal(data.conflictQueue.length, 1);
    assert.equal(data.conflictQueue[0].status, "auto-merged");
    assert.ok(data.conflictQueue[0].localBackupPath?.startsWith(`${CONFLICT_STORE_DIR}/`));
    assert.ok(data.conflictQueue[0].cloudBackupPath?.startsWith(`${CONFLICT_STORE_DIR}/`));

    // 1-tap undo back to cloud version
    await resolveConflictRecord({
      conflictId: data.conflictQueue[0].id,
      action: "use-cloud",
      data,
      device: createDefaultDeviceConfig(false),
      vault,
      client: makeClient(server),
      saveData: () => Promise.resolve()
    });
    assert.equal(vault.getText("Daily.md"), ["# Daily", "", "Top section", "", "Bottom section (phone)"].join("\n"));
    assert.equal(data.conflictQueue.length, 0);
  });

  void it("falls back cleanly to missing-base when GitHub returns 404 for base blob B", async () => {
    const server = new MiniGitHubMock();
    const vault = new HiddenAwareMemoryVault();
    const data = makeData();
    const baseSha = await server.putRemoteText("Note.md", "Base");
    data.lastSyncedSha["Note.md"] = baseSha;
    server.missingBlobShas.add(baseSha);

    await server.putRemoteText("Note.md", "Remote change");
    vault.putText("Note.md", "Local change");

    await runThreeStepSync({
      data,
      device: createDefaultDeviceConfig(false),
      vault,
      client: makeClient(server),
      saveData: () => Promise.resolve()
    });

    assert.equal(data.conflictQueue.length, 1);
    assert.equal(data.conflictQueue[0].reason, "missing-base");
    assert.equal(server.getRemoteText("Note.md"), "Local change");
  });

  void it("supports ask mode (pauses only conflicting file while syncing rest), prefer-cloud, and Keep both visible copy", async () => {
    const server = new MiniGitHubMock();
    const vault = new HiddenAwareMemoryVault();
    const data = makeData();
    data.conflictMode = "ask";

    const baseSha = await server.putRemoteText("Shared.md", "Original");
    data.lastSyncedSha["Shared.md"] = baseSha;
    await server.putRemoteText("Shared.md", "Cloud edit");
    await server.putRemoteText("FromCloud.md", "Untouched remote note");
    vault.putText("Shared.md", "Local edit");
    vault.putText("FromLocal.md", "New local note");

    await runThreeStepSync({
      data,
      device: createDefaultDeviceConfig(false),
      vault,
      client: makeClient(server),
      saveData: () => Promise.resolve()
    });

    // Other files synced normally; Shared.md paused as pending-choice
    assert.equal(vault.getText("FromCloud.md"), "Untouched remote note");
    assert.equal(server.getRemoteText("FromLocal.md"), "New local note");
    assert.equal(vault.getText("Shared.md"), "Local edit");
    assert.equal(server.getRemoteText("Shared.md"), "Cloud edit");
    assert.equal(data.conflictQueue[0].status, "pending-choice");

    // User chooses Keep both -> creates visible sibling file and syncs both
    const fixedDate = new Date(2026, 11, 2, 10, 45);
    const res = await resolveConflictRecord({
      conflictId: data.conflictQueue[0].id,
      action: "keep-both",
      data,
      device: createDefaultDeviceConfig(false),
      vault,
      client: makeClient(server),
      saveData: () => Promise.resolve(),
      now: () => fixedDate
    });
    const expectedSibling = buildKeepBothPath("Shared.md", "cloud", fixedDate);
    assert.equal(res?.createdPath, expectedSibling);
    assert.equal(vault.getText("Shared.md"), "Local edit");
    assert.equal(vault.getText(expectedSibling), "Cloud edit");
    assert.equal(server.getRemoteText(expectedSibling), "Cloud edit");
    assert.equal(data.conflictQueue.length, 0);

    // prefer-cloud mode backs up local and overwrites with cloud
    const dataCloud = makeData();
    dataCloud.conflictMode = "prefer-cloud";
    const s2 = await server.putRemoteText("Pref.md", "Base");
    dataCloud.lastSyncedSha["Pref.md"] = s2;
    await server.putRemoteText("Pref.md", "Cloud wins");
    vault.putText("Pref.md", "Local loser");

    await runThreeStepSync({
      data: dataCloud,
      device: createDefaultDeviceConfig(false),
      vault,
      client: makeClient(server),
      saveData: () => Promise.resolve()
    });
    assert.equal(vault.getText("Pref.md"), "Cloud wins");
    assert.equal(dataCloud.conflictQueue[0].winner, "cloud");
    assert.ok(dataCloud.conflictQueue[0].localBackupPath);
  });

  void it("handles delete-vs-modify safely by backing up cloud version before deleting or pausing", async () => {
    const server = new MiniGitHubMock();
    const vault = new HiddenAwareMemoryVault();
    const data = makeData();
    data.conflictMode = "ask";

    const baseSha = await server.putRemoteText("DelMod.md", "Base");
    data.lastSyncedSha["DelMod.md"] = baseSha;
    await server.putRemoteText("DelMod.md", "Important cloud addition");
    // Local file deleted (not in vault)

    await runThreeStepSync({
      data,
      device: createDefaultDeviceConfig(false),
      vault,
      client: makeClient(server),
      saveData: () => Promise.resolve()
    });

    assert.equal(server.getRemoteText("DelMod.md"), "Important cloud addition");
    assert.equal(data.conflictQueue.length, 1);
    assert.equal(data.conflictQueue[0].reason, "delete-vs-modify");
    assert.equal(data.conflictQueue[0].status, "pending-choice");
    assert.ok(data.conflictQueue[0].cloudBackupPath);
  });

  void it("triggers Tier 4 Mass-Conflict Safety Gate at >= 5 simultaneous conflicts and resumes on strategy", async () => {
    const server = new MiniGitHubMock();
    const vault = new HiddenAwareMemoryVault();
    const data = makeData();

    for (let i = 1; i <= 5; i++) {
      const p = `Note${i}.md`;
      const b = await server.putRemoteText(p, `Base ${i}`);
      data.lastSyncedSha[p] = b;
      await server.putRemoteText(p, `Remote ${i}`);
      vault.putText(p, `Local ${i}`);
    }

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
      (err: unknown) => err instanceof VaultRelayError && err.kind === "mass-conflict-gate"
    );

    assert.equal((gateSnap as SyncSnapshot | null)?.stage, "mass-conflict-choice");
    assert.equal((gateSnap as SyncSnapshot | null)?.massConflictPaths.length, 5);

    // Resume with prefer-cloud strategy
    const doneSnap = await runThreeStepSync({
      data,
      device: createDefaultDeviceConfig(false),
      vault,
      client: makeClient(server),
      massConflictStrategy: "prefer-cloud",
      saveData: () => Promise.resolve()
    });
    assert.equal(doneSnap.stage, "done");
    assert.equal(vault.getText("Note1.md"), "Remote 1");
    assert.equal(vault.getText("Note5.md"), "Remote 5");
  });

  void it("enforces 30-day retention and 25 MB size cap in pruneConflictStore and blocks .vault-relay in isProtectedPath", async () => {
    assert.equal(isProtectedPath(".vault-relay/conflicts/a-local.md", true), true);
    assert.equal(isProtectedPath(".vault-relay/conflicts/a-local.md", false), true);

    const vault = new HiddenAwareMemoryVault();
    const data = makeData();
    const nowMs = 2_000_000_000_000;
    const oldMs = nowMs - 31 * 24 * 60 * 60 * 1000;

    // 1 expired record + 2 huge recent records totaling 30 MB (> 25 MB cap)
    const expiredPath = `${CONFLICT_STORE_DIR}/old-local.md`;
    const bigOldPath = `${CONFLICT_STORE_DIR}/big1-local.bin`;
    const bigNewPath = `${CONFLICT_STORE_DIR}/big2-local.bin`;

    vault.hidden.set(expiredPath, { bytes: new Uint8Array(100), mtime: oldMs });
    vault.hidden.set(bigOldPath, { bytes: new Uint8Array(15 * 1024 * 1024), mtime: nowMs - 2000 });
    vault.hidden.set(bigNewPath, { bytes: new Uint8Array(15 * 1024 * 1024), mtime: nowMs - 1000 });

    data.conflictQueue = [
      {
        id: "old",
        path: "Old.md",
        status: "auto-resolved",
        reason: "overlapping-edit",
        winner: "local",
        localBackupPath: expiredPath,
        cloudBackupPath: null,
        localSha: "a",
        cloudSha: "b",
        baseSha: "c",
        commitSha: "d",
        at: oldMs
      },
      {
        id: "big1",
        path: "Big1.bin",
        status: "auto-resolved",
        reason: "non-markdown",
        winner: "local",
        localBackupPath: bigOldPath,
        cloudBackupPath: null,
        localSha: "a",
        cloudSha: "b",
        baseSha: "c",
        commitSha: "d",
        at: nowMs - 2000
      },
      {
        id: "big2",
        path: "Big2.bin",
        status: "auto-resolved",
        reason: "non-markdown",
        winner: "local",
        localBackupPath: bigNewPath,
        cloudBackupPath: null,
        localSha: "a",
        cloudSha: "b",
        baseSha: "c",
        commitSha: "d",
        at: nowMs - 1000
      }
    ];

    await pruneConflictStore(data, vault, nowMs);

    assert.equal(data.conflictQueue.some((c) => c.id === "old"), false);
    assert.equal(vault.hidden.has(expiredPath), false);
    // Oldest 15 MB file evicted so total <= 25 MB; newest 15 MB file kept
    assert.equal(vault.hidden.has(bigOldPath), false);
    assert.equal(vault.hidden.has(bigNewPath), true);
  });

  void it("enforces Outbound URL Firewall (assertAllowedGitHubUrl, assertPinnedRepoUrl, malicious Link header)", () => {
    // Valid URLs pass
    assert.doesNotThrow(() => assertAllowedGitHubUrl("https://api.github.com/user"));
    assert.doesNotThrow(() => assertAllowedGitHubUrl("https://github.com/login/device/code"));
    assert.doesNotThrow(() =>
      assertPinnedRepoUrl("https://api.github.com/repos/nqnhat369/vault/git/blobs", "nqnhat369", "vault")
    );

    // Untrusted hosts, protocols, ports, credentials blocked
    for (const bad of [
      "http://api.github.com/user",
      "https://api.github.com.evil.com/user",
      "https://evil.example/steal",
      "https://user:pass@api.github.com/user",
      "https://api.github.com:8443/user"
    ]) {
      assert.throws(
        () => assertAllowedGitHubUrl(bad),
        (err: unknown) => err instanceof VaultRelayError && err.kind === "untrusted-url"
      );
    }

    // Cross-repo and path traversal blocked by pinned repo firewall
    for (const badRepoUrl of [
      "https://api.github.com/repos/other/vault/git/blobs",
      "https://api.github.com/repos/nqnhat369/vault-other/git/blobs",
      "https://api.github.com/repos/nqnhat369/vault/../other/git/blobs",
      "https://api.github.com/repos/nqnhat369/vault/%2e%2e/other/git/blobs"
    ]) {
      assert.throws(
        () => assertPinnedRepoUrl(badRepoUrl, "nqnhat369", "vault"),
        (err: unknown) => err instanceof VaultRelayError && err.kind === "untrusted-url"
      );
    }

    // Malicious pagination Link header blocked
    assert.throws(
      () => parseNextPageUrl({ link: '<https://evil.example/page=2>; rel="next"' }),
      (err: unknown) => err instanceof VaultRelayError && err.kind === "untrusted-url"
    );
    assert.throws(
      () => parseNextPageUrl({ link: '<https://github.com/login/oauth/access_token>; rel="next"' }),
      (err: unknown) => err instanceof VaultRelayError && err.kind === "untrusted-url"
    );
    assert.equal(
      parseNextPageUrl({ link: '<https://api.github.com/user/repos?page=2>; rel="next"' }),
      "https://api.github.com/user/repos?page=2"
    );
  });
});
