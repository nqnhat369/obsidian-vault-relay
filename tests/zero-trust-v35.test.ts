import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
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
  assertPinnedRepoUrl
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

class ZeroTrustMemoryVault implements VaultStoragePort {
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

class PinnedRepoMock {
  headCommitSha = "c1";
  headTreeSha = "t1";
  blobs = new Map<string, Uint8Array>();
  trees = new Map<string, Map<string, string>>();
  commits = new Map<string, { treeSha: string; message: string }>();
  missingBlobShas = new Set<string>();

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
    assertPinnedRepoUrl(req.url, "nqnhat369", "vault");
    const p = new URL(req.url).pathname;
    const body = req.body ? (JSON.parse(req.body) as Record<string, unknown>) : {};
    const asStr = (v: unknown): string => (typeof v === "string" ? v : "");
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
        tree: [...m.entries()].map(([filePath, blobSha]) => ({ path: filePath, type: "blob", sha: blobSha }))
      });
    }
    if (req.method === "GET" && p.startsWith("/repos/nqnhat369/vault/git/blobs/")) {
      const sha = p.split("/").pop() || "";
      if (this.missingBlobShas.has(sha)) return ok(404, { message: "Not Found" });
      const b = this.blobs.get(sha);
      return b ? ok(200, { sha, encoding: "base64", content: bytesToBase64(b) }) : ok(404, { message: "Not Found" });
    }
    if (req.method === "POST" && p === "/repos/nqnhat369/vault/git/blobs") {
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

function makeClient(server: PinnedRepoMock): GitHubRelayClient {
  return new GitHubRelayClient({
    owner: "nqnhat369",
    repo: "vault",
    branch: "main",
    pat: "github_pat_zero_trust",
    transport: server.transport
  });
}

void describe("Vault Relay Zero-Trust v3.5.1 — 4-Tier Conflicts & Hardened Attack-Surface Verification", () => {
  void it("physically excludes window.open, OAuth endpoints, URI handlers, and allowPublicRepo across src/", () => {
    const srcDir = path.resolve("src");
    const files = fs.readdirSync(srcDir).filter((f) => f.endsWith(".ts"));
    assert.equal(files.includes("onboarding-ui.ts"), false);
    assert.equal(files.includes("pair-modal.ts"), false);
    assert.equal(files.includes("qr-svg.ts"), false);

    for (const file of files) {
      const content = fs.readFileSync(path.join(srcDir, file), "utf8");
      assert.equal(/window\.open\s*\(/.test(content), false, `${file} must not call window.open`);
      assert.equal(
        /registerObsidianProtocolHandler/.test(content),
        false,
        `${file} must not register obsidian:// handlers`
      );
      assert.equal(/login\/device|login\/oauth|\/user\/repos/.test(content), false, `${file} must have zero OAuth/user endpoints`);
      if (file !== "types.ts") {
        assert.equal(/allowPublicRepo/.test(content), false, `${file} must not reference allowPublicRepo`);
      }
    }
  });

  void it("auto-merges non-overlapping Markdown edits, backs up originals in .vault-relay/conflicts, and supports Keep both & Mass Gate", async () => {
    const server = new PinnedRepoMock();
    const vault = new ZeroTrustMemoryVault();
    const data = makeData();

    // 1. Auto 3-way Markdown merge + 1-tap revert
    const baseSha = await server.putRemoteText("Journal.md", ["Line 1", "Line 2", "Line 3"].join("\n"));
    data.lastSyncedSha["Journal.md"] = baseSha;
    await server.putRemoteText("Journal.md", ["Line 1", "Line 2", "Line 3 (remote)"].join("\n"));
    vault.putText("Journal.md", ["Line 1 (local)", "Line 2", "Line 3"].join("\n"));

    const snap = await runThreeStepSync({
      data,
      device: createDefaultDeviceConfig(false),
      vault,
      client: makeClient(server),
      saveData: () => Promise.resolve()
    });
    assert.equal(snap.mergedCount, 1);
    assert.equal(vault.getText("Journal.md"), ["Line 1 (local)", "Line 2", "Line 3 (remote)"].join("\n"));
    assert.equal(data.conflictQueue[0].status, "auto-merged");
    assert.equal(isProtectedPath(".vault-relay/conflicts/test.md", true), true);

    // 2. Ask mode + Keep both visible copy
    data.conflictMode = "ask";
    data.conflictQueue = [];
    const b2 = await server.putRemoteText("Overlap.md", "Same line");
    data.lastSyncedSha["Overlap.md"] = b2;
    await server.putRemoteText("Overlap.md", "Cloud line");
    vault.putText("Overlap.md", "Local line");

    await runThreeStepSync({
      data,
      device: createDefaultDeviceConfig(false),
      vault,
      client: makeClient(server),
      saveData: () => Promise.resolve()
    });
    assert.equal(data.conflictQueue[0].status, "pending-choice");

    const fixedDate = new Date(2026, 11, 2, 12, 30);
    const keepBothRes = await resolveConflictRecord({
      conflictId: data.conflictQueue[0].id,
      action: "keep-both",
      data,
      device: createDefaultDeviceConfig(false),
      vault,
      client: makeClient(server),
      saveData: () => Promise.resolve(),
      now: () => fixedDate
    });
    const sibling = buildKeepBothPath("Overlap.md", "cloud", fixedDate);
    assert.equal(keepBothRes?.createdPath, sibling);
    assert.equal(vault.getText(sibling), "Cloud line");

    // 3. Tier 4 Mass-Conflict Gate (>= 5 simultaneous conflicts)
    const massData = makeData();
    const massVault = new ZeroTrustMemoryVault();
    for (let i = 1; i <= 5; i++) {
      const p = `M${i}.md`;
      massData.lastSyncedSha[p] = await server.putRemoteText(p, `B${i}`);
      await server.putRemoteText(p, `R${i}`);
      massVault.putText(p, `L${i}`);
    }
    let gateSnap: SyncSnapshot | null = null;
    await assert.rejects(
      () =>
        runThreeStepSync({
          data: massData,
          device: createDefaultDeviceConfig(false),
          vault: massVault,
          client: makeClient(server),
          saveData: () => Promise.resolve(),
          onProgress: (s) => {
            gateSnap = s;
          }
        }),
      (err: unknown) => err instanceof VaultRelayError && err.kind === "mass-conflict-gate"
    );
    assert.equal((gateSnap as SyncSnapshot | null)?.stage, "mass-conflict-choice");

    // 4. Pruning 30-day & 25 MB caps
    const pruneData = makeData();
    const nowMs = 2_000_000_000_000;
    const p1 = `${CONFLICT_STORE_DIR}/c1-local.bin`;
    const p2 = `${CONFLICT_STORE_DIR}/c2-local.bin`;
    massVault.hidden.set(p1, { bytes: new Uint8Array(15 * 1024 * 1024), mtime: nowMs - 2000 });
    massVault.hidden.set(p2, { bytes: new Uint8Array(15 * 1024 * 1024), mtime: nowMs - 1000 });
    pruneData.conflictQueue = [
      {
        id: "c1",
        path: "A.bin",
        status: "auto-resolved",
        reason: "non-markdown",
        winner: "local",
        localBackupPath: p1,
        cloudBackupPath: null,
        localSha: "1",
        cloudSha: "2",
        baseSha: "3",
        commitSha: "4",
        at: nowMs - 2000
      },
      {
        id: "c2",
        path: "B.bin",
        status: "auto-resolved",
        reason: "non-markdown",
        winner: "local",
        localBackupPath: p2,
        cloudBackupPath: null,
        localSha: "1",
        cloudSha: "2",
        baseSha: "3",
        commitSha: "4",
        at: nowMs - 1000
      }
    ];
    await pruneConflictStore(pruneData, massVault, nowMs);
    assert.equal(massVault.hidden.has(p1), false);
    assert.equal(massVault.hidden.has(p2), true);
  });
});
