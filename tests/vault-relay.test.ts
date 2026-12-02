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
  createDefaultDeviceConfig,
  sanitizeDeviceConfig,
  sanitizeVaultRelayData
} from "../src/types.ts";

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
  secondaryRateLimitNextUploads = 0;
  transient5xxNextGets = 0;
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
    assertPinnedRepoUrl(req.url, "nqnhat369", "vault");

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

    if (req.method === "GET" && this.transient5xxNextGets > 0) {
      this.transient5xxNextGets--;
      return reply(502, { message: "Bad Gateway" });
    }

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
      return reply(200, { sha: tSha, truncated: false, tree });
    }

    if (req.method === "GET" && p.startsWith("/repos/nqnhat369/vault/git/blobs/")) {
      this.downloadBlobCalls++;
      const bSha = p.split("/").pop() ?? "";
      const bytes = this.blobs.get(bSha);
      if (!bytes) return reply(404, { message: "Blob not found" });
      const rawB64 = bytesToBase64(bytes).replace(/(.{60})/g, "$1\n");
      return reply(200, { sha: bSha, content: rawB64, encoding: "base64" });
    }

    if (req.method === "POST" && p === "/repos/nqnhat369/vault/git/blobs") {
      if (this.isEmpty) return reply(409, { message: "Git Repository is empty." });
      if (this.secondaryRateLimitNextUploads > 0) {
        this.secondaryRateLimitNextUploads--;
        return reply(403, { message: "Secondary rate limit" }, { "retry-after": "2" });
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
      const msgStr = typeof body.message === "string" ? body.message : "init";
      const bytes = base64ToBytes(contentStr);
      const blobSha = await gitBlobSha1(bytes);
      this.blobs.set(blobSha, bytes);
      const nextTree = `tree-${this.trees.size + 1}`;
      const nextCommit = `commit-${this.commits.size + 1}`;
      this.trees.set(nextTree, new Map([[relPath, blobSha]]));
      this.commits.set(nextCommit, { treeSha: nextTree, message: msgStr, parents: [] });
      this.headTreeSha = nextTree;
      this.headCommitSha = nextCommit;
      this.isEmpty = false;
      return reply(201, {
        content: { sha: blobSha },
        commit: { sha: nextCommit, tree: { sha: nextTree } }
      });
    }

    if (req.method === "POST" && p === "/repos/nqnhat369/vault/git/trees") {
      const baseId = typeof body.base_tree === "string" ? body.base_tree : "";
      const base = new Map(this.trees.get(baseId) || []);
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
      this.commits.set(nextCommit, { treeSha: treeId, message: msg, parents });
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
    lastKnownPrivate: null,
    lastSyncedSha: {},
    localHashCache: {},
    uploadedBlobCache: {},
    recentOverwrites: []
  };
}

void describe("Vault Relay (Zero-Trust Edition) — Firewall, Path Locks & Crypto", () => {
  void it("computes exact Git blob SHA-1 & round-trips boundary Base64 slices", async () => {
    const sample = "Zero-Trust Vault Relay v3.4 check — Tiếng Việt & English!\n";
    const expectedGitSha = execFileSync("git", ["hash-object", "--stdin"], { input: sample })
      .toString("utf8")
      .trim();
    assert.equal(await gitBlobSha1(utf8ToBytes(sample)), expectedGitSha);

    for (const len of [0, 1, 2, 3, 12_287, 12_288, 12_289, 80_000]) {
      const buf = new Uint8Array(len);
      for (let i = 0; i < len; i++) buf[i] = (i * 31) & 0xff;
      assert.deepEqual(base64ToBytes(bytesToBase64(buf)), buf);
    }
  });

  void it("enforces hard Outbound URL Firewall pinned strictly to https://api.github.com/repos/<owner>/<repo>", () => {
    assert.doesNotThrow(() =>
      assertPinnedRepoUrl("https://api.github.com/repos/nqnhat369/vault", "nqnhat369", "vault")
    );
    const blockedUrls = [
      "http://api.github.com/repos/nqnhat369/vault",
      "https://evil.example.com/repos/nqnhat369/vault",
      "https://api.github.com:8443/repos/nqnhat369/vault",
      "https://leak@api.github.com/repos/nqnhat369/vault",
      "https://api.github.com/user",
      "https://api.github.com/user/repos",
      "https://api.github.com/repos/nqnhat369/other-repo",
      "https://api.github.com/repos/nqnhat369/vault-spoof",
      "https://api.github.com/repos/nqnhat369/vault/../../user",
      "https://api.github.com/repos/nqnhat369/vault/%2e%2e/other"
    ];
    for (const bad of blockedUrls) {
      assert.throws(
        () => assertPinnedRepoUrl(bad, "nqnhat369", "vault"),
        (err: unknown) => err instanceof VaultRelayError && err.kind === "untrusted-url"
      );
    }
  });

  void it("protects third-party plugin data.json, honors custom Vault#configDir, and sanitizes corrupted state", () => {
    const devCfg = createDefaultDeviceConfig(false);
    assert.equal(devCfg.tokenPersistence, "device-local");
    assert.equal("allowPublicRepo" in DEFAULT_VAULT_RELAY_DATA, false);

    assert.equal(normalizeVaultPath("Ghi chú/Tiếng Việt.md".normalize("NFD")), "Ghi chú/Tiếng Việt.md".normalize("NFC"));
    assert.equal(findCaseCollisions(["A.md", "a.md"]).size, 2);
    assert.deepEqual(parseRepoSlug("nqnhat369/vault"), {
      owner: "nqnhat369",
      repo: "vault",
      normalized: "nqnhat369/vault"
    });

    assert.equal(isProtectedPath(".obsidian-work/plugins/copilot/data.json", true, ".obsidian-work"), true);
    assert.equal(isProtectedPath(".obsidian-work/plugins/copilot/main.js", true, ".obsidian-work"), false);
    assert.equal(isProtectedPath(".obsidian-work/workspace.json", true, ".obsidian-work"), true);

    const sanitized = sanitizeVaultRelayData({ pat: "leak", allowPublicRepo: true, repo: " nqnhat369/vault " });
    assert.equal(sanitized.hadLegacyFields, true);
    assert.equal("allowPublicRepo" in sanitized.data, false);
    assert.equal(sanitizeDeviceConfig({ tokenPersistence: "session-ram", pat: "should-wipe" }, true).pat, "");
  });
});

void describe("Vault Relay (Zero-Trust Edition) — Permanent Private Lock, Mid-Sync Edits & 5xx Retry", () => {
  void it("permanently blocks non-private repositories with zero override", async () => {
    const server = new FakeGitHubServer();
    server.isPrivate = false;
    const vault = new MemoryVault();
    vault.putText("PrivateNote.md", "Secret");
    const data = createFreshData();
    const client = new GitHubRelayClient({
      owner: "nqnhat369",
      repo: "vault",
      branch: "main",
      pat: "github_pat_test",
      transport: server.transport
    });
    await assert.rejects(
      () =>
        runThreeStepSync({
          data,
          device: createDefaultDeviceConfig(true),
          vault,
          client,
          saveData: () => Promise.resolve()
        }),
      (err: unknown) => err instanceof VaultRelayError && err.kind === "public-repo-blocked"
    );
    assert.equal(server.uploadBlobCalls, 0);
  });

  void it("reconciles mid-sync edits, recovers from 502 + 403 Retry-After, and supports 1-tap Restore", async () => {
    const server = new FakeGitHubServer();
    server.defaultBranch = "master";
    server.transient5xxNextGets = 1;
    server.secondaryRateLimitNextUploads = 1;
    server.forceZeroRepoSize = true;
    const baseSha = await server.putRemoteText("Today.md", "Initial");

    const vault = new MemoryVault();
    vault.putText("Today.md", "Edited v1");
    const data = createFreshData();
    data.lastSyncedSha["Today.md"] = baseSha;
    await server.putRemoteText("Today.md", "Cloud newer version");

    const client = new GitHubRelayClient({
      owner: "nqnhat369",
      repo: "vault",
      branch: data.branch,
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
    assert.equal(data.branch, "master");
    assert.equal(snap.overwrites.length, 1);

    await undoOverwriteFromGitHub({
      overwriteId: data.recentOverwrites[0].id,
      data,
      device: createDefaultDeviceConfig(false),
      vault,
      client,
      saveData: () => Promise.resolve()
    });
    assert.equal(vault.getText("Today.md"), "Cloud newer version");
    assert.equal(await countPendingLocalChanges(data, vault), 0);
  });
});
