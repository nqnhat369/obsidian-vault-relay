import {
  createAsyncQueue,
  findCaseCollisions,
  gitBlobSha1,
  isProtectedPath,
  mapConcurrent,
  normalizeVaultPath
} from "./crypto-git.ts";
import { GitHubRelayClient, VaultRelayError } from "./github-api.ts";
import {
  isAutoMergeEligiblePath,
  normalizeLineEndings,
  threeWayMergeMarkdown
} from "./merge-3way.ts";
import {
  type ConflictAction,
  type ConflictReason,
  type ConflictRecord,
  type ConflictResolutionMode,
  type DeviceLocalConfig,
  type FirstSyncStrategy,
  type LocalHashCacheEntry,
  type MassConflictStrategy,
  type MassDeleteStrategy,
  type OverwriteRecord,
  type SyncSnapshot,
  type VaultRelayData,
  createIdleSnapshot
} from "./types.ts";

export interface LocalFileStat {
  path: string;
  mtime: number;
  size: number;
}

export interface HiddenFileStat {
  path: string;
  mtime: number;
  size: number;
}

export interface VaultStoragePort {
  listFiles(includeObsidianConfig: boolean): Promise<LocalFileStat[]>;
  readBinary(path: string): Promise<Uint8Array>;
  writeBinary(path: string, bytes: Uint8Array): Promise<LocalFileStat>;
  trashFile(path: string): Promise<void>;
  readHidden?(path: string): Promise<Uint8Array | null>;
  writeHidden?(path: string, bytes: Uint8Array): Promise<void>;
  deleteHidden?(path: string): Promise<void>;
  listHidden?(dir: string): Promise<HiddenFileStat[]>;
}

export interface SyncRunContext {
  data: VaultRelayData;
  device: DeviceLocalConfig;
  vault: VaultStoragePort;
  client: GitHubRelayClient;
  saveData: () => Promise<void>;
  configDir?: string;
  firstSyncStrategy?: FirstSyncStrategy;
  massConflictStrategy?: MassConflictStrategy;
  massDeleteStrategy?: MassDeleteStrategy;
  paceDelayMs?: number;
  sleepFn?: (ms: number) => Promise<void>;
  onProgress?: (snapshot: SyncSnapshot) => void;
  now?: () => Date;
}

export const CONFLICT_STORE_DIR = ".vault-relay/conflicts";
export const MASS_CONFLICT_THRESHOLD = 5;
export const MASS_DELETE_THRESHOLD = 5;

const BLOB_CACHE_TTL_MS = 45 * 60 * 1000;
const MTIME_FRESHNESS_GUARD_MS = 2_000;
const MOBILE_SAFE_CONCURRENCY = 3;
const LARGE_VAULT_UPLOAD_THRESHOLD = 40;
const MAX_RECENT_OVERWRITES = 20;
const CONFLICT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_CONFLICT_RECORDS = 50;
const MAX_CONFLICT_STORE_BYTES = 25 * 1024 * 1024;

const utf8Decoder = new TextDecoder("utf-8", { fatal: false });
const utf8Encoder = new TextEncoder();

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => window.setTimeout(resolve, ms));

function isMissingFileError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /enoent|not found|does not exist|no such file/i.test(msg);
}

function canUseLocalHashCache(
  cached: LocalHashCacheEntry | undefined,
  stat: LocalFileStat,
  nowMs: number
): cached is LocalHashCacheEntry {
  return Boolean(
    cached &&
      cached.mtime === stat.mtime &&
      cached.size === stat.size &&
      Math.abs(nowMs - stat.mtime) >= MTIME_FRESHNESS_GUARD_MS
  );
}

function emit(ctx: SyncRunContext, snap: SyncSnapshot): void {
  ctx.onProgress?.({
    ...snap,
    changes: [...snap.changes],
    overwrites: [...snap.overwrites],
    conflicts: [...snap.conflicts],
    skippedLargePaths: [...snap.skippedLargePaths],
    caseCollisionPaths: [...snap.caseCollisionPaths],
    firstSyncConflicts: [...snap.firstSyncConflicts],
    massConflictPaths: [...snap.massConflictPaths],
    massDeleteRemotePaths: [...snap.massDeleteRemotePaths],
    massDeleteLocalPaths: [...snap.massDeleteLocalPaths]
  });
}

function pruneBlobCache(cache: Record<string, number>, nowMs: number): void {
  for (const [sha, ts] of Object.entries(cache)) {
    if (nowMs - ts > BLOB_CACHE_TTL_MS) {
      delete cache[sha];
    }
  }
}

function makeRecordId(ts: number): string {
  return `${ts}-${Math.random().toString(36).slice(2, 7)}`;
}

function safeExtension(filePath: string): string {
  const slash = filePath.lastIndexOf("/");
  const base = slash >= 0 ? filePath.slice(slash + 1) : filePath;
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return ".bin";
  const ext = base.slice(dot).replace(/[^a-zA-Z0-9._-]/g, "");
  return ext.length > 1 && ext.length <= 16 ? ext : ".bin";
}

function makeBackupPath(recordId: string, side: "local" | "cloud", origPath: string): string {
  return `${CONFLICT_STORE_DIR}/${recordId}-${side}${safeExtension(origPath)}`;
}

async function saveBackup(
  vault: VaultStoragePort,
  recordId: string,
  side: "local" | "cloud",
  origPath: string,
  bytes: Uint8Array
): Promise<string | null> {
  if (!vault.writeHidden) return null;
  const target = makeBackupPath(recordId, side, origPath);
  try {
    await vault.writeHidden(target, bytes);
    return target;
  } catch {
    return null;
  }
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

/**
 * Builds a readable sibling path inside the vault when a user explicitly chooses "Keep both".
 * Example: `notes/daily.md` -> `notes/daily (cloud 2026-12-02 1045).md`
 */
export function buildKeepBothPath(origPath: string, side: "local" | "cloud", date: Date): string {
  const stamp = `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}${pad2(date.getMinutes())}`;
  const slash = origPath.lastIndexOf("/");
  const dir = slash >= 0 ? origPath.slice(0, slash + 1) : "";
  const base = slash >= 0 ? origPath.slice(slash + 1) : origPath;
  const dot = base.lastIndexOf(".");
  if (dot > 0) {
    return `${dir}${base.slice(0, dot)} (${side} ${stamp})${base.slice(dot)}`;
  }
  return `${dir}${base} (${side} ${stamp})`;
}

/**
 * Enforces retention limits on the hidden conflict store:
 * - Drops records older than 30 days and caps queue at 50 records.
 * - Deletes orphaned or expired files in `.vault-relay/conflicts/`.
 * - Enforces a 25 MB total cap by evicting oldest backup files first.
 */
export async function pruneConflictStore(
  data: VaultRelayData,
  vault: VaultStoragePort,
  nowMs: number
): Promise<void> {
  const cutoff = nowMs - CONFLICT_RETENTION_MS;
  data.conflictQueue = data.conflictQueue
    .filter((rec) => rec.at >= cutoff)
    .sort((a, b) => b.at - a.at)
    .slice(0, MAX_CONFLICT_RECORDS);

  if (!vault.listHidden || !vault.deleteHidden) return;

  let files: HiddenFileStat[];
  try {
    files = await vault.listHidden(CONFLICT_STORE_DIR);
  } catch {
    return;
  }

  const referenced = new Set<string>();
  for (const rec of data.conflictQueue) {
    if (rec.localBackupPath) referenced.add(rec.localBackupPath);
    if (rec.cloudBackupPath) referenced.add(rec.cloudBackupPath);
  }

  const kept: HiddenFileStat[] = [];
  for (const file of files) {
    if (!referenced.has(file.path) || (file.mtime > 0 && file.mtime < cutoff)) {
      try {
        await vault.deleteHidden(file.path);
      } catch {
        // Ignore single-file cleanup error
      }
    } else {
      kept.push(file);
    }
  }

  let totalBytes = kept.reduce((sum, f) => sum + Math.max(0, f.size), 0);
  if (totalBytes > MAX_CONFLICT_STORE_BYTES) {
    kept.sort((a, b) => a.mtime - b.mtime);
    const evicted = new Set<string>();
    for (const file of kept) {
      if (totalBytes <= MAX_CONFLICT_STORE_BYTES) break;
      try {
        await vault.deleteHidden(file.path);
        totalBytes -= Math.max(0, file.size);
        evicted.add(file.path);
      } catch {
        // Ignore delete failure
      }
    }
    if (evicted.size > 0) {
      for (const rec of data.conflictQueue) {
        if (rec.localBackupPath && evicted.has(rec.localBackupPath)) {
          rec.localBackupPath = null;
        }
        if (rec.cloudBackupPath && evicted.has(rec.cloudBackupPath)) {
          rec.cloudBackupPath = null;
        }
      }
    }
  }
}

function upsertConflictRecords(data: VaultRelayData, incoming: ConflictRecord[]): void {
  if (incoming.length === 0) return;
  const incomingPaths = new Set(incoming.map((c) => c.path));
  data.conflictQueue = [
    ...incoming,
    ...data.conflictQueue.filter((c) => !incomingPaths.has(c.path))
  ].slice(0, MAX_CONFLICT_RECORDS);
}

export async function countPendingLocalChanges(
  data: VaultRelayData,
  vault: VaultStoragePort,
  configDir?: string,
  nowMs = Date.now()
): Promise<number> {
  const rawStats = await vault.listFiles(data.syncObsidianConfig);
  const maxBytes = Math.max(1, data.maxFileSizeMB) * 1024 * 1024;
  const seenPaths = new Set<string>();
  let changed = 0;

  for (const st of rawStats) {
    const norm = normalizeVaultPath(st.path);
    if (!norm || isProtectedPath(norm, data.syncObsidianConfig, configDir)) continue;
    seenPaths.add(norm);
    if (st.size > maxBytes) continue;

    let sha: string;
    const cached = data.localHashCache[norm];
    if (canUseLocalHashCache(cached, st, nowMs)) {
      sha = cached.sha;
    } else {
      try {
        const bytes = await vault.readBinary(st.path);
        sha = await gitBlobSha1(bytes);
        data.localHashCache[norm] = { mtime: st.mtime, size: st.size, sha };
      } catch (err) {
        if (isMissingFileError(err)) continue;
        throw err;
      }
    }

    if (data.lastSyncedSha[norm] !== sha) {
      changed++;
    }
  }

  for (const basePath of Object.keys(data.lastSyncedSha)) {
    if (!isProtectedPath(basePath, data.syncObsidianConfig, configDir) && !seenPaths.has(basePath)) {
      changed++;
    }
  }

  return changed;
}

export async function runThreeStepSync(ctx: SyncRunContext): Promise<SyncSnapshot> {
  const snap = createIdleSnapshot();
  snap.running = true;
  const nowFn = ctx.now ?? (() => new Date());
  const sleepFn = ctx.sleepFn ?? defaultSleep;
  const maxBytes = Math.max(1, ctx.data.maxFileSizeMB) * 1024 * 1024;
  const configDir = ctx.configDir;
  const enqueueSave = createAsyncQueue();
  const safeSaveData = (): Promise<void> => enqueueSave(() => ctx.saveData());
  const effectiveMode: ConflictResolutionMode = ctx.massConflictStrategy ?? ctx.data.conflictMode;

  // Preserve original pre-merge local bytes across a 422 non-fast-forward retry so user edits are never lost.
  const attemptOriginalLocalBytes = new Map<string, Uint8Array>();

  const prevRateHandler = ctx.client.onRateLimitWait;
  ctx.client.onRateLimitWait = (waitSec: number) => {
    prevRateHandler?.(waitSec);
    snap.statusLine = `GitHub burst pause — resuming in ${waitSec}s...`;
    emit(ctx, snap);
  };

  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      // ─── STAGE 1: Check Cloud & Download Untouched Updates ───
      snap.stage = "scan";
      snap.statusLine = attempt === 0 ? "Checking cloud..." : "Merging latest cloud updates...";
      snap.progressRatio = 0.1;
      emit(ctx, snap);

      const remoteSnap = await ctx.client.fetchRemoteSnapshot();
      let metaChanged = false;
      if (ctx.data.lastKnownPrivate !== remoteSnap.isPrivate) {
        ctx.data.lastKnownPrivate = remoteSnap.isPrivate;
        metaChanged = true;
      }
      if (!ctx.data.customBranchLocked && remoteSnap.resolvedBranch && ctx.data.branch !== remoteSnap.resolvedBranch) {
        ctx.data.branch = remoteSnap.resolvedBranch;
        metaChanged = true;
      }

      const remoteMap = new Map<string, string>();
      for (const [rawPath, sha] of remoteSnap.files.entries()) {
        const norm = normalizeVaultPath(rawPath);
        if (norm && !isProtectedPath(norm, ctx.data.syncObsidianConfig, configDir)) {
          remoteMap.set(norm, sha);
        }
      }

      const rawLocalStats = await ctx.vault.listFiles(ctx.data.syncObsidianConfig);
      const localMap = new Map<string, { sha: string; stat: LocalFileStat; rawPath: string }>();
      const oversizedSet = new Set<string>();
      snap.skippedLargePaths = [];
      const scanNowMs = nowFn().getTime();

      for (const st of rawLocalStats) {
        const norm = normalizeVaultPath(st.path);
        if (!norm || isProtectedPath(norm, ctx.data.syncObsidianConfig, configDir)) continue;

        if (st.size > maxBytes) {
          oversizedSet.add(norm);
          snap.skippedLargePaths.push(norm);
          continue;
        }

        const cached = ctx.data.localHashCache[norm];
        let sha: string;
        if (canUseLocalHashCache(cached, st, scanNowMs)) {
          sha = cached.sha;
        } else {
          try {
            const bytes = await ctx.vault.readBinary(st.path);
            sha = await gitBlobSha1(bytes);
            ctx.data.localHashCache[norm] = { mtime: st.mtime, size: st.size, sha };
          } catch (err) {
            if (isMissingFileError(err)) continue;
            throw err;
          }
        }
        localMap.set(norm, { sha, stat: st, rawPath: st.path });
      }

      for (const cachedPath of Object.keys(ctx.data.localHashCache)) {
        if (!localMap.has(cachedPath)) {
          delete ctx.data.localHashCache[cachedPath];
        }
      }

      const caseCollisions = findCaseCollisions([...remoteMap.keys(), ...localMap.keys()]);
      snap.caseCollisionPaths = [...caseCollisions].sort();

      const allPaths = new Set<string>([
        ...remoteMap.keys(),
        ...localMap.keys(),
        ...Object.keys(ctx.data.lastSyncedSha)
      ]);

      // ─── One-Time First-Sync Safety Gate (Populated Local vs Populated Cloud) ───
      const isFirstSync = Object.keys(ctx.data.lastSyncedSha).length === 0 && attempt === 0;
      if (isFirstSync) {
        const differingOverlaps: string[] = [];
        const localOnlyPaths: string[] = [];
        const remoteOnlyPaths: string[] = [];
        for (const path of allPaths) {
          if (oversizedSet.has(path) || caseCollisions.has(path)) continue;
          if (isProtectedPath(path, ctx.data.syncObsidianConfig, configDir)) continue;
          const L = localMap.get(path)?.sha;
          const R = remoteMap.get(path);
          if (L && R && L !== R) {
            differingOverlaps.push(path);
          } else if (L && !R) {
            localOnlyPaths.push(path);
          } else if (!L && R) {
            remoteOnlyPaths.push(path);
          }
        }
        const bothPopulatedWithDiff =
          differingOverlaps.length > 0 || (localOnlyPaths.length > 0 && remoteOnlyPaths.length > 0);
        if (bothPopulatedWithDiff && !ctx.firstSyncStrategy) {
          const preview =
            differingOverlaps.length > 0
              ? differingOverlaps.sort()
              : [...localOnlyPaths, ...remoteOnlyPaths].sort();
          snap.firstSyncConflicts = preview;
          const gateMsg =
            differingOverlaps.length > 0
              ? `First sync: ${differingOverlaps.length} note${differingOverlaps.length > 1 ? "s" : ""} exist in both this vault and GitHub with different content.`
              : `First sync: this vault (${localOnlyPaths.length}) and GitHub (${remoteOnlyPaths.length}) contain different sets of notes.`;
          throw new VaultRelayError("first-sync-gate", gateMsg);
        }
      }

      interface ConflictCandidate {
        path: string;
        kind: "both-modified" | "delete-vs-modify" | "remote-delete-vs-modify";
        localSha: string | null;
        remoteSha: string | null;
        baseSha: string | null;
      }

      const toPull: Array<{ path: string; remoteSha: string; trashLocalFirst?: boolean }> = [];
      const toTrashLocal: string[] = [];
      const toPush: Array<{
        path: string;
        localSha: string;
        isNew: boolean;
        isMerged?: boolean;
        overwrittenRemoteSha?: string;
      }> = [];
      const toDeleteRemote: Array<{
        path: string;
        overwrittenRemoteSha?: string;
      }> = [];
      const conflictCandidates: ConflictCandidate[] = [];

      let baselineTouched = metaChanged;

      for (const path of allPaths) {
        if (oversizedSet.has(path) || caseCollisions.has(path)) continue;
        if (isProtectedPath(path, ctx.data.syncObsidianConfig, configDir)) {
          if (ctx.data.lastSyncedSha[path]) {
            delete ctx.data.lastSyncedSha[path];
            baselineTouched = true;
          }
          continue;
        }

        const L = localMap.get(path)?.sha;
        const R = remoteMap.get(path);
        const B = ctx.data.lastSyncedSha[path];

        if (!L && !R) {
          if (B) {
            delete ctx.data.lastSyncedSha[path];
            baselineTouched = true;
          }
          continue;
        }

        // Tier 1: Identical content on both sides -> sync baseline only.
        if (L && R && L === R) {
          if (B !== R) {
            ctx.data.lastSyncedSha[path] = R;
            baselineTouched = true;
          }
          continue;
        }

        if (isFirstSync && ctx.firstSyncStrategy === "prefer-cloud") {
          if (L && R && L !== R) {
            toPull.push({ path, remoteSha: R, trashLocalFirst: true });
          } else if (L && !R) {
            toTrashLocal.push(path);
          } else if (!L && R) {
            toPull.push({ path, remoteSha: R });
          }
          continue;
        }

        if (isFirstSync && ctx.firstSyncStrategy === "prefer-local") {
          if (L && R && L !== R) {
            toPush.push({
              path,
              localSha: L,
              isNew: false,
              overwrittenRemoteSha: R
            });
          } else if (L && !R) {
            toPush.push({ path, localSha: L, isNew: true });
          } else if (!L && R) {
            toDeleteRemote.push({ path, overwrittenRemoteSha: R });
          }
          continue;
        }

        if (isFirstSync && ctx.firstSyncStrategy === "merge-both") {
          if (L && R && L !== R) {
            conflictCandidates.push({
              path,
              kind: "both-modified",
              localSha: L,
              remoteSha: R,
              baseSha: null
            });
          } else if (L && !R) {
            toPush.push({ path, localSha: L, isNew: true });
          } else if (!L && R) {
            toPull.push({ path, remoteSha: R });
          }
          continue;
        }

        if (L === B) {
          if (!L && R) {
            toPull.push({ path, remoteSha: R });
          } else if (L && R && R !== B) {
            toPull.push({ path, remoteSha: R });
          } else if (L && !R) {
            if (remoteSnap.isEmptyRepo) {
              toPush.push({ path, localSha: L, isNew: true });
            } else {
              toTrashLocal.push(path);
            }
          }
          continue;
        }

        // Both modified (L !== B and R !== B and L !== R)
        if (L && R && R !== B) {
          conflictCandidates.push({
            path,
            kind: "both-modified",
            localSha: L,
            remoteSha: R,
            baseSha: B ?? null
          });
          continue;
        }

        // Local delete vs remote modify (!L && B && R && R !== B)
        if (!L && B && R && R !== B) {
          conflictCandidates.push({
            path,
            kind: "delete-vs-modify",
            localSha: null,
            remoteSha: R,
            baseSha: B
          });
          continue;
        }

        // Remote delete vs local modify (L && B && !R && L !== B)
        if (L && B && !R && !remoteSnap.isEmptyRepo) {
          conflictCandidates.push({
            path,
            kind: "remote-delete-vs-modify",
            localSha: L,
            remoteSha: null,
            baseSha: B
          });
          continue;
        }

        if (L) {
          toPush.push({
            path,
            localSha: L,
            isNew: !R
          });
        } else if (R) {
          toDeleteRemote.push({ path });
        } else {
          delete ctx.data.lastSyncedSha[path];
          baselineTouched = true;
        }
      }

      // ─── Tier 4: Mass-Overwrite Safety Gate (>= 5 simultaneous conflicts) ───
      if (
        !isFirstSync &&
        attempt === 0 &&
        !ctx.massConflictStrategy &&
        conflictCandidates.length >= MASS_CONFLICT_THRESHOLD
      ) {
        const sortedPaths = conflictCandidates.map((c) => c.path).sort();
        snap.massConflictPaths = sortedPaths;
        throw new VaultRelayError(
          "mass-conflict-gate",
          `${sortedPaths.length} notes were edited on another device since your last sync. Choose how to handle them.`
        );
      }

      // ─── Tier 4b: Mass-Delete Safety Gate (remote deletions & local trashing) ───
      if (!isFirstSync && attempt === 0) {
        const trackedCount = Object.keys(ctx.data.lastSyncedSha).filter(
          (p) => !isProtectedPath(p, ctx.data.syncObsidianConfig, configDir)
        ).length;
        const remoteMassDelete =
          toDeleteRemote.length >= MASS_DELETE_THRESHOLD ||
          (trackedCount > 0 && toDeleteRemote.length === trackedCount);
        const localMassDelete =
          toTrashLocal.length >= MASS_DELETE_THRESHOLD ||
          (trackedCount > 0 && toTrashLocal.length === trackedCount);

        if (remoteMassDelete || localMassDelete) {
          if (!ctx.massDeleteStrategy) {
            snap.massDeleteRemotePaths = toDeleteRemote.map((d) => d.path).sort();
            snap.massDeleteLocalPaths = [...toTrashLocal].sort();
            snap.massDeleteDirection =
              remoteMassDelete && localMassDelete ? "both" : remoteMassDelete ? "remote" : "local";
            const msg =
              snap.massDeleteDirection === "both"
                ? `Safety pause: ${snap.massDeleteRemotePaths.length} cloud deletions and ${snap.massDeleteLocalPaths.length} local deletions detected.`
                : snap.massDeleteDirection === "remote"
                  ? `Safety pause: ${snap.massDeleteRemotePaths.length} note${snap.massDeleteRemotePaths.length > 1 ? "s" : ""} would be deleted from GitHub.`
                  : `Safety pause: ${snap.massDeleteLocalPaths.length} note${snap.massDeleteLocalPaths.length > 1 ? "s" : ""} would be moved to local Trash.`;
            throw new VaultRelayError("mass-delete-gate", msg);
          }

          if (ctx.massDeleteStrategy === "restore-all") {
            for (const del of toDeleteRemote) {
              const rSha = remoteMap.get(del.path);
              if (rSha) {
                toPull.push({ path: del.path, remoteSha: rSha });
              }
            }
            toDeleteRemote.length = 0;

            for (const trashPath of toTrashLocal) {
              const lEntry = localMap.get(trashPath);
              if (lEntry) {
                toPush.push({ path: trashPath, localSha: lEntry.sha, isNew: true });
              }
            }
            toTrashLocal.length = 0;
          }
        }
      }

      // ─── Tiers 2 & 3: Resolve Conflict Candidates (3-Way Merge / Backup / Queue) ───
      const pendingCommitConflicts: ConflictRecord[] = [];
      const immediateConflicts: ConflictRecord[] = [];

      if (conflictCandidates.length > 0) {
        snap.statusLine = `Resolving ${conflictCandidates.length} conflict${conflictCandidates.length > 1 ? "s" : ""}...`;
        snap.progressRatio = 0.25;
        emit(ctx, snap);

        for (const cand of conflictCandidates) {
          const ts = nowFn().getTime();
          const recId = makeRecordId(ts);

          if (cand.kind === "delete-vs-modify") {
            if (!cand.remoteSha) continue;
            const remoteBytes = await ctx.client.downloadBlob(cand.remoteSha);
            const cloudBackupPath = await saveBackup(ctx.vault, recId, "cloud", cand.path, remoteBytes);

            if (effectiveMode === "prefer-cloud") {
              const st = await ctx.vault.writeBinary(cand.path, remoteBytes);
              ctx.data.lastSyncedSha[cand.path] = cand.remoteSha;
              ctx.data.localHashCache[cand.path] = {
                mtime: st.mtime,
                size: st.size,
                sha: cand.remoteSha
              };
              baselineTouched = true;
              snap.pulledCount++;
              snap.changes.push({ path: cand.path, kind: "pull" });
              immediateConflicts.push({
                id: recId,
                path: cand.path,
                status: "auto-resolved",
                reason: "delete-vs-modify",
                winner: "cloud",
                localBackupPath: null,
                cloudBackupPath,
                localSha: null,
                cloudSha: cand.remoteSha,
                baseSha: cand.baseSha,
                commitSha: remoteSnap.headCommitSha,
                at: ts
              });
            } else if (effectiveMode === "ask") {
              immediateConflicts.push({
                id: recId,
                path: cand.path,
                status: "pending-choice",
                reason: "delete-vs-modify",
                winner: "none",
                localBackupPath: null,
                cloudBackupPath,
                localSha: null,
                cloudSha: cand.remoteSha,
                baseSha: cand.baseSha,
                commitSha: null,
                at: ts
              });
            } else {
              toDeleteRemote.push({ path: cand.path, overwrittenRemoteSha: cand.remoteSha });
              pendingCommitConflicts.push({
                id: recId,
                path: cand.path,
                status: "auto-resolved",
                reason: "delete-vs-modify",
                winner: "local",
                localBackupPath: null,
                cloudBackupPath,
                localSha: null,
                cloudSha: cand.remoteSha,
                baseSha: cand.baseSha,
                commitSha: null,
                at: ts
              });
            }
            continue;
          }

          if (cand.kind === "remote-delete-vs-modify") {
            const localEntry = localMap.get(cand.path);
            if (!localEntry || !cand.localSha) continue;

            let localBytes = attemptOriginalLocalBytes.get(cand.path);
            if (!localBytes) {
              localBytes = await ctx.vault.readBinary(localEntry.rawPath);
              attemptOriginalLocalBytes.set(cand.path, localBytes);
            }
            const localBackupPath = await saveBackup(ctx.vault, recId, "local", cand.path, localBytes);

            if (effectiveMode === "prefer-cloud") {
              await ctx.vault.trashFile(localEntry.rawPath);
              delete ctx.data.lastSyncedSha[cand.path];
              delete ctx.data.localHashCache[cand.path];
              baselineTouched = true;
              snap.trashedCount++;
              snap.changes.push({ path: cand.path, kind: "trash" });
              immediateConflicts.push({
                id: recId,
                path: cand.path,
                status: "auto-resolved",
                reason: "delete-vs-modify",
                winner: "cloud",
                localBackupPath,
                cloudBackupPath: null,
                localSha: cand.localSha,
                cloudSha: null,
                baseSha: cand.baseSha,
                commitSha: remoteSnap.headCommitSha,
                at: ts
              });
            } else if (effectiveMode === "ask") {
              immediateConflicts.push({
                id: recId,
                path: cand.path,
                status: "pending-choice",
                reason: "delete-vs-modify",
                winner: "none",
                localBackupPath,
                cloudBackupPath: null,
                localSha: cand.localSha,
                cloudSha: null,
                baseSha: cand.baseSha,
                commitSha: null,
                at: ts
              });
            } else {
              toPush.push({
                path: cand.path,
                localSha: cand.localSha,
                isNew: true
              });
              pendingCommitConflicts.push({
                id: recId,
                path: cand.path,
                status: "auto-resolved",
                reason: "delete-vs-modify",
                winner: "local",
                localBackupPath,
                cloudBackupPath: null,
                localSha: cand.localSha,
                cloudSha: null,
                baseSha: cand.baseSha,
                commitSha: null,
                at: ts
              });
            }
            continue;
          }

          // both-modified
          const localEntry = localMap.get(cand.path);
          if (!localEntry || !cand.localSha || !cand.remoteSha) continue;

          let localBytes = attemptOriginalLocalBytes.get(cand.path);
          if (!localBytes) {
            localBytes = await ctx.vault.readBinary(localEntry.rawPath);
            attemptOriginalLocalBytes.set(cand.path, localBytes);
          }
          const remoteBytes = await ctx.client.downloadBlob(cand.remoteSha);

          if (effectiveMode === "prefer-local") {
            const cloudBackupPath = await saveBackup(ctx.vault, recId, "cloud", cand.path, remoteBytes);
            toPush.push({
              path: cand.path,
              localSha: cand.localSha,
              isNew: false,
              overwrittenRemoteSha: cand.remoteSha
            });
            pendingCommitConflicts.push({
              id: recId,
              path: cand.path,
              status: "auto-resolved",
              reason: "prefer-local",
              winner: "local",
              localBackupPath: null,
              cloudBackupPath,
              localSha: cand.localSha,
              cloudSha: cand.remoteSha,
              baseSha: cand.baseSha,
              commitSha: null,
              at: ts
            });
            continue;
          }

          if (effectiveMode === "prefer-cloud") {
            const localBackupPath = await saveBackup(ctx.vault, recId, "local", cand.path, localBytes);
            const st = await ctx.vault.writeBinary(cand.path, remoteBytes);
            ctx.data.lastSyncedSha[cand.path] = cand.remoteSha;
            ctx.data.localHashCache[cand.path] = {
              mtime: st.mtime,
              size: st.size,
              sha: cand.remoteSha
            };
            baselineTouched = true;
            snap.pulledCount++;
            snap.changes.push({ path: cand.path, kind: "pull" });
            immediateConflicts.push({
              id: recId,
              path: cand.path,
              status: "auto-resolved",
              reason: "prefer-cloud",
              winner: "cloud",
              localBackupPath,
              cloudBackupPath: null,
              localSha: cand.localSha,
              cloudSha: cand.remoteSha,
              baseSha: cand.baseSha,
              commitSha: remoteSnap.headCommitSha,
              at: ts
            });
            continue;
          }

          // smart-merge or ask -> attempt Tier 2 Auto 3-Way Merge for eligible Markdown files
          let fallbackReason: ConflictReason = "non-markdown";
          if (isAutoMergeEligiblePath(cand.path)) {
            const localText = utf8Decoder.decode(localBytes);
            const remoteText = utf8Decoder.decode(remoteBytes);

            if (
              normalizeLineEndings(localText).normalized ===
              normalizeLineEndings(remoteText).normalized
            ) {
              ctx.data.lastSyncedSha[cand.path] = cand.remoteSha;
              baselineTouched = true;
              continue;
            }

            if (cand.baseSha) {
              let baseBytes: Uint8Array | null = null;
              try {
                baseBytes = await ctx.client.downloadBlob(cand.baseSha);
              } catch {
                baseBytes = null;
              }

              if (baseBytes) {
                const baseText = utf8Decoder.decode(baseBytes);
                const mergeRes = threeWayMergeMarkdown({
                  path: cand.path,
                  baseText,
                  localText,
                  remoteText
                });

                if (mergeRes.ok && mergeRes.identicalAfterNormalize) {
                  ctx.data.lastSyncedSha[cand.path] = cand.remoteSha;
                  baselineTouched = true;
                  continue;
                }

                if (mergeRes.ok) {
                  const localBackupPath = await saveBackup(ctx.vault, recId, "local", cand.path, localBytes);
                  const cloudBackupPath = await saveBackup(ctx.vault, recId, "cloud", cand.path, remoteBytes);
                  const mergedBytes = utf8Encoder.encode(mergeRes.mergedText);
                  const mergedSha = await gitBlobSha1(mergedBytes);
                  const st = await ctx.vault.writeBinary(cand.path, mergedBytes);
                  ctx.data.localHashCache[cand.path] = {
                    mtime: st.mtime,
                    size: st.size,
                    sha: mergedSha
                  };

                  toPush.push({
                    path: cand.path,
                    localSha: mergedSha,
                    isNew: false,
                    isMerged: true
                  });
                  pendingCommitConflicts.push({
                    id: recId,
                    path: cand.path,
                    status: "auto-merged",
                    reason: "auto-merged",
                    winner: "merged",
                    localBackupPath,
                    cloudBackupPath,
                    localSha: cand.localSha,
                    cloudSha: cand.remoteSha,
                    baseSha: cand.baseSha,
                    commitSha: null,
                    at: ts
                  });
                  continue;
                }

                fallbackReason = mergeRes.reason;
              } else {
                fallbackReason = "missing-base";
              }
            } else {
              fallbackReason = "missing-base";
            }
          }

          // Tier 3 Fallback: Backup both sides and apply mode policy
          const localBackupPath = await saveBackup(ctx.vault, recId, "local", cand.path, localBytes);
          const cloudBackupPath = await saveBackup(ctx.vault, recId, "cloud", cand.path, remoteBytes);

          if (effectiveMode === "ask") {
            immediateConflicts.push({
              id: recId,
              path: cand.path,
              status: "pending-choice",
              reason: fallbackReason,
              winner: "none",
              localBackupPath,
              cloudBackupPath,
              localSha: cand.localSha,
              cloudSha: cand.remoteSha,
              baseSha: cand.baseSha,
              commitSha: null,
              at: ts
            });
          } else {
            toPush.push({
              path: cand.path,
              localSha: cand.localSha,
              isNew: false,
              overwrittenRemoteSha: cand.remoteSha
            });
            pendingCommitConflicts.push({
              id: recId,
              path: cand.path,
              status: "auto-resolved",
              reason: fallbackReason,
              winner: "local",
              localBackupPath,
              cloudBackupPath,
              localSha: cand.localSha,
              cloudSha: cand.remoteSha,
              baseSha: cand.baseSha,
              commitSha: null,
              at: ts
            });
          }
        }
      }

      if (immediateConflicts.length > 0) {
        snap.conflicts.push(...immediateConflicts);
        upsertConflictRecords(ctx.data, immediateConflicts);
        baselineTouched = true;
      }

      if (baselineTouched) {
        await safeSaveData();
      }

      if (toPull.length > 0) {
        let pulledDone = 0;
        const batchSavePull = toPull.length > 25;
        await mapConcurrent(toPull, MOBILE_SAFE_CONCURRENCY, async (item) => {
          const bytes = await ctx.client.downloadBlob(item.remoteSha);
          if (item.trashLocalFirst) {
            const downloadedSha = await gitBlobSha1(bytes);
            if (downloadedSha !== item.remoteSha) {
              throw new VaultRelayError(
                "api",
                `Downloaded content integrity mismatch for '${item.path}' — local copy left untouched`
              );
            }
            const localEntry = localMap.get(item.path);
            await ctx.vault.trashFile(localEntry?.rawPath ?? item.path);
          }
          let st: LocalFileStat;
          try {
            st = await ctx.vault.writeBinary(item.path, bytes);
          } catch (err) {
            if (item.trashLocalFirst) {
              const reason = err instanceof Error ? err.message : String(err);
              throw new VaultRelayError(
                "api",
                `Failed to write '${item.path}' after moving previous copy to Trash (${reason})`
              );
            }
            throw err;
          }
          ctx.data.lastSyncedSha[item.path] = item.remoteSha;
          ctx.data.localHashCache[item.path] = {
            mtime: st.mtime,
            size: st.size,
            sha: item.remoteSha
          };
          pulledDone++;
          snap.pulledCount++;
          snap.changes.push({ path: item.path, kind: "pull" });
          snap.statusLine = `Downloading ${pulledDone}/${toPull.length}: ${item.path}`;
          snap.progressRatio = 0.15 + 0.35 * (pulledDone / toPull.length);
          emit(ctx, snap);
          if (!batchSavePull || pulledDone % 10 === 0) {
            await safeSaveData();
          }
        });
        if (batchSavePull) {
          await safeSaveData();
        }
      }

      for (const delPath of toTrashLocal) {
        const localEntry = localMap.get(delPath);
        await ctx.vault.trashFile(localEntry?.rawPath ?? delPath);
        delete ctx.data.lastSyncedSha[delPath];
        delete ctx.data.localHashCache[delPath];
        snap.trashedCount++;
        snap.changes.push({ path: delPath, kind: "trash" });
        await safeSaveData();
      }

      // ─── STAGE 2: Sync Preparation ───
      snap.stage = "diff";
      const totalLocalOps = toPush.length + toDeleteRemote.length;
      snap.progressRatio = totalLocalOps > 0 ? 0.55 : 1;
      snap.statusLine =
        totalLocalOps > 0
          ? `Syncing ${totalLocalOps} note${totalLocalOps > 1 ? "s" : ""}...`
          : "All notes synced";
      emit(ctx, snap);

      if (totalLocalOps === 0) {
        break;
      }

      // ─── STAGE 3: Save to Cloud ───
      snap.stage = "commit";
      const addedCount = toPush.filter((x) => x.isNew).length;
      const mergedOpCount = toPush.filter((x) => x.isMerged).length;
      const modifiedCount = toPush.length - addedCount - mergedOpCount;
      const msgParts: string[] = [];
      if (addedCount > 0) msgParts.push(`+${addedCount}`);
      if (modifiedCount > 0) msgParts.push(`~${modifiedCount}`);
      if (mergedOpCount > 0) msgParts.push(`⇄${mergedOpCount}`);
      if (toDeleteRemote.length > 0) msgParts.push(`-${toDeleteRemote.length}`);
      const commitMsg = `Vault Relay (${ctx.device.deviceLabel}): ${msgParts.join(" ")}`;

      let headCommitSha = remoteSnap.headCommitSha;
      let baseTreeSha = remoteSnap.baseTreeSha;
      let remainingPushes = [...toPush];

      while ((remoteSnap.isEmptyRepo || !headCommitSha || !baseTreeSha) && remainingPushes.length > 0) {
        const first = remainingPushes[0];
        const firstRawPath = localMap.get(first.path)?.rawPath ?? first.path;
        let firstBytes: Uint8Array;
        try {
          firstBytes = await ctx.vault.readBinary(firstRawPath);
        } catch (err) {
          if (isMissingFileError(err)) {
            delete ctx.data.localHashCache[first.path];
            remainingPushes = remainingPushes.slice(1);
            continue;
          }
          throw err;
        }
        const boot = await ctx.client.bootstrapEmptyRepoFirstFile(first.path, firstBytes, commitMsg);
        headCommitSha = boot.commitSha;
        baseTreeSha = boot.treeSha;
        if (boot.blobSha !== first.localSha) {
          delete ctx.data.localHashCache[first.path];
        }
        ctx.data.lastSyncedSha[first.path] = boot.blobSha;
        snap.pushedCount++;
        snap.changes.push({ path: first.path, kind: "push" });
        snap.commitSha = boot.commitSha;
        remainingPushes = remainingPushes.slice(1);
        await safeSaveData();
        break;
      }

      if ((remainingPushes.length > 0 || toDeleteRemote.length > 0) && headCommitSha && baseTreeSha) {
        const currentHeadSha = headCommitSha;
        const currentBaseTreeSha = baseTreeSha;
        let committedPushes = remainingPushes;

        const pushWithBlobCache = async (allowCache: boolean): Promise<string | null> => {
          const nowMs = nowFn().getTime();
          if (allowCache) {
            pruneBlobCache(ctx.data.uploadedBlobCache, nowMs);
          } else {
            ctx.data.uploadedBlobCache = {};
          }

          const inFlightUploads = new Map<string, Promise<string>>();
          const missingPaths = new Set<string>();
          let processedSoFar = 0;

          if (remainingPushes.length > 0) {
            const isLargeUpload = remainingPushes.length > LARGE_VAULT_UPLOAD_THRESHOLD;
            const uploadConcurrency = isLargeUpload ? 2 : MOBILE_SAFE_CONCURRENCY;
            const paceMs = isLargeUpload ? (ctx.paceDelayMs ?? 50) : 0;
            const batchSaveUpload = remainingPushes.length > 25;

            try {
              await mapConcurrent(remainingPushes, uploadConcurrency, async (item) => {
                const rawItemPath = localMap.get(item.path)?.rawPath ?? item.path;
                let bytes: Uint8Array;
                try {
                  bytes = await ctx.vault.readBinary(rawItemPath);
                } catch (err) {
                  if (isMissingFileError(err)) {
                    missingPaths.add(item.path);
                    delete ctx.data.localHashCache[item.path];
                    return;
                  }
                  throw err;
                }

                const actualSha = await gitBlobSha1(bytes);
                if (actualSha !== item.localSha) {
                  delete ctx.data.localHashCache[item.path];
                  item.localSha = actualSha;
                }

                let didUploadNetwork = false;
                if (allowCache && ctx.data.uploadedBlobCache[actualSha]) {
                  item.localSha = actualSha;
                } else {
                  let pending = inFlightUploads.get(actualSha);
                  if (!pending) {
                    didUploadNetwork = true;
                    pending = ctx.client.uploadBlob(bytes);
                    inFlightUploads.set(actualSha, pending);
                  }
                  const remoteBlobSha = await pending;
                  item.localSha = remoteBlobSha;
                  ctx.data.uploadedBlobCache[remoteBlobSha] = nowFn().getTime();
                }

                processedSoFar++;
                snap.statusLine = `Saving ${processedSoFar}/${remainingPushes.length}: ${item.path}`;
                snap.progressRatio = 0.6 + 0.32 * (processedSoFar / remainingPushes.length);
                emit(ctx, snap);

                if (didUploadNetwork) {
                  if (!batchSaveUpload || processedSoFar % 10 === 0) {
                    await safeSaveData();
                  }
                  if (paceMs > 0) {
                    await sleepFn(paceMs);
                  }
                }
              });
            } finally {
              if (batchSaveUpload && processedSoFar > 0) {
                await safeSaveData();
              }
            }
          }

          const activePushes = remainingPushes.filter((p) => !missingPaths.has(p.path));
          const activeDeletions = toDeleteRemote
            .map((d) => d.path)
            .filter((p) => remoteMap.has(p));
          committedPushes = activePushes;

          if (activePushes.length === 0 && activeDeletions.length === 0) {
            return null;
          }

          snap.statusLine = "Finalizing cloud save...";
          snap.progressRatio = 0.95;
          emit(ctx, snap);

          return ctx.client.commitTreeAtomically({
            headCommitSha: currentHeadSha,
            baseTreeSha: currentBaseTreeSha,
            upserts: activePushes.map((p) => ({ path: p.path, sha: p.localSha })),
            deletions: activeDeletions,
            message: commitMsg
          });
        };

        let finalCommitSha: string | null;
        try {
          try {
            finalCommitSha = await pushWithBlobCache(true);
          } catch (err) {
            if (err instanceof VaultRelayError && err.kind === "stale-blob") {
              finalCommitSha = await pushWithBlobCache(false);
            } else {
              throw err;
            }
          }
        } catch (err) {
          if (err instanceof VaultRelayError && err.kind === "non-fast-forward" && attempt === 0) {
            continue;
          }
          throw err;
        }

        if (finalCommitSha) {
          const commitTs = nowFn().getTime();
          const newOverwrites: OverwriteRecord[] = [];

          for (const item of committedPushes) {
            ctx.data.lastSyncedSha[item.path] = item.localSha;
            if (item.isMerged) {
              snap.mergedCount++;
              snap.changes.push({ path: item.path, kind: "merge" });
            } else {
              snap.pushedCount++;
              snap.changes.push({ path: item.path, kind: "push" });
            }
            if (item.overwrittenRemoteSha && item.overwrittenRemoteSha !== item.localSha) {
              newOverwrites.push({
                id: makeRecordId(commitTs),
                path: item.path,
                previousRemoteSha: item.overwrittenRemoteSha,
                action: "modified",
                commitSha: finalCommitSha,
                at: commitTs
              });
            }
          }

          for (const del of toDeleteRemote) {
            delete ctx.data.lastSyncedSha[del.path];
            snap.deletedRemoteCount++;
            snap.changes.push({ path: del.path, kind: "delete-remote" });
            if (del.overwrittenRemoteSha) {
              newOverwrites.push({
                id: makeRecordId(commitTs),
                path: del.path,
                previousRemoteSha: del.overwrittenRemoteSha,
                action: "deleted",
                commitSha: finalCommitSha,
                at: commitTs
              });
            }
          }

          if (pendingCommitConflicts.length > 0) {
            for (const c of pendingCommitConflicts) {
              c.commitSha = finalCommitSha;
            }
            snap.conflicts.push(...pendingCommitConflicts);
            upsertConflictRecords(ctx.data, pendingCommitConflicts);
          }

          if (newOverwrites.length > 0) {
            snap.overwrites.push(...newOverwrites);
            const overwrittenPaths = new Set(newOverwrites.map((o) => o.path));
            ctx.data.recentOverwrites = [
              ...newOverwrites,
              ...ctx.data.recentOverwrites.filter((o) => !overwrittenPaths.has(o.path))
            ].slice(0, MAX_RECENT_OVERWRITES);
          }

          ctx.data.uploadedBlobCache = {};
          snap.commitSha = finalCommitSha;
        }
      }

      break;
    }

    const finishedMs = nowFn().getTime();
    await pruneConflictStore(ctx.data, ctx.vault, finishedMs);
    ctx.data.lastSyncAt = finishedMs;
    if (snap.commitSha) {
      ctx.data.lastSyncCommitSha = snap.commitSha;
    }
    ctx.data.lastSyncSummary = buildLastSyncSummary(snap);
    await safeSaveData();

    snap.running = false;
    snap.stage = "done";
    snap.progressRatio = 1;
    snap.statusLine = ctx.data.lastSyncSummary;
    snap.finishedAt = finishedMs;
    emit(ctx, snap);
    return snap;
  } catch (err) {
    snap.running = false;
    snap.finishedAt = nowFn().getTime();
    const isOffline = err instanceof VaultRelayError && err.kind === "offline";
    const isPubBlocked = err instanceof VaultRelayError && err.kind === "public-repo-blocked";
    const isFirstSyncGate = err instanceof VaultRelayError && err.kind === "first-sync-gate";
    const isMassConflictGate = err instanceof VaultRelayError && err.kind === "mass-conflict-gate";
    const isMassDeleteGate = err instanceof VaultRelayError && err.kind === "mass-delete-gate";
    if (isPubBlocked) {
      ctx.data.lastKnownPrivate = false;
      await safeSaveData();
    }
    snap.publicRepoBlocked = isPubBlocked;
    snap.stage = isFirstSyncGate
      ? "first-sync-choice"
      : isMassConflictGate
        ? "mass-conflict-choice"
        : isMassDeleteGate
          ? "mass-delete-choice"
          : isOffline
            ? "offline"
            : "error";
    snap.errorMessage = err instanceof Error ? err.message : String(err);
    snap.statusLine = snap.errorMessage;
    emit(ctx, snap);
    throw err;
  } finally {
    ctx.client.onRateLimitWait = prevRateHandler;
  }
}

export function buildLastSyncSummary(snap: SyncSnapshot): string {
  const parts: string[] = [];
  if (snap.pulledCount > 0) parts.push(`↓ ${snap.pulledCount}`);
  if (snap.pushedCount > 0) parts.push(`↑ ${snap.pushedCount}`);
  if (snap.mergedCount > 0) parts.push(`⇄ ${snap.mergedCount} merged`);
  const removed = snap.trashedCount + snap.deletedRemoteCount;
  if (removed > 0) parts.push(`− ${removed}`);
  const actionableConflicts = snap.conflicts.filter((c) => c.status !== "auto-merged").length;
  if (actionableConflicts > 0) {
    parts.push(`⚠ ${actionableConflicts} conflict${actionableConflicts > 1 ? "s" : ""}`);
  } else if (snap.overwrites.length > 0) {
    parts.push(`↺ ${snap.overwrites.length} replaced`);
  }
  if (snap.caseCollisionPaths.length > 0) parts.push(`⚠ ${snap.caseCollisionPaths.length} case-dup`);
  return parts.length > 0 ? parts.join("  •  ") : "All notes synced";
}

async function commitUpsertsOrDeletions(params: {
  client: GitHubRelayClient;
  device: DeviceLocalConfig;
  data: VaultRelayData;
  upserts: Array<{ path: string; bytes: Uint8Array; preferredSha?: string | null }>;
  deletions: string[];
  message: string;
}): Promise<Array<{ path: string; sha: string }>> {
  const remoteSnap = await params.client.fetchRemoteSnapshot();
  const resolved: Array<{ path: string; sha: string }> = [];

  for (const u of params.upserts) {
    const sha = await gitBlobSha1(u.bytes);
    resolved.push({ path: u.path, sha });
  }

  if (remoteSnap.headCommitSha && remoteSnap.baseTreeSha) {
    const uploadedUpserts: Array<{ path: string; sha: string }> = [];
    for (let i = 0; i < params.upserts.length; i++) {
      const u = params.upserts[i];
      const computedSha = resolved[i].sha;
      if (u.preferredSha && u.preferredSha === computedSha) {
        uploadedUpserts.push({ path: u.path, sha: u.preferredSha });
      } else {
        const blobSha = await params.client.uploadBlob(u.bytes);
        uploadedUpserts.push({ path: u.path, sha: blobSha });
        resolved[i].sha = blobSha;
      }
    }

    const activeDeletions = params.deletions.filter((p) => remoteSnap.files.has(p));
    if (uploadedUpserts.length > 0 || activeDeletions.length > 0) {
      let commitSha: string;
      try {
        commitSha = await params.client.commitTreeAtomically({
          headCommitSha: remoteSnap.headCommitSha,
          baseTreeSha: remoteSnap.baseTreeSha,
          upserts: uploadedUpserts,
          deletions: activeDeletions,
          message: params.message
        });
      } catch (err) {
        if (err instanceof VaultRelayError && err.kind === "stale-blob") {
          const freshUpserts: Array<{ path: string; sha: string }> = [];
          for (let i = 0; i < params.upserts.length; i++) {
            const blobSha = await params.client.uploadBlob(params.upserts[i].bytes);
            freshUpserts.push({ path: params.upserts[i].path, sha: blobSha });
            resolved[i].sha = blobSha;
          }
          commitSha = await params.client.commitTreeAtomically({
            headCommitSha: remoteSnap.headCommitSha,
            baseTreeSha: remoteSnap.baseTreeSha,
            upserts: freshUpserts,
            deletions: activeDeletions,
            message: params.message
          });
        } else {
          throw err;
        }
      }
      params.data.lastSyncCommitSha = commitSha;
    }
  }

  return resolved;
}

/**
 * Resolves a queued conflict record using the hidden `.vault-relay/conflicts/` backups
 * (falling back to GitHub blobs or current vault file if a backup was pruned).
 */
export async function resolveConflictRecord(params: {
  conflictId: string;
  action: ConflictAction;
  data: VaultRelayData;
  device: DeviceLocalConfig;
  vault: VaultStoragePort;
  client: GitHubRelayClient;
  saveData: () => Promise<void>;
  now?: () => Date;
}): Promise<{ record: ConflictRecord; createdPath?: string } | null> {
  const rec = params.data.conflictQueue.find((c) => c.id === params.conflictId);
  if (!rec) return null;

  const removeRecord = async (): Promise<void> => {
    params.data.conflictQueue = params.data.conflictQueue.filter((c) => c.id !== rec.id);
    params.data.recentOverwrites = params.data.recentOverwrites.filter((o) => o.path !== rec.path);
    await params.saveData();
  };

  if (params.action === "dismiss") {
    await removeRecord();
    return { record: rec };
  }

  const loadLocalBytes = async (): Promise<Uint8Array | null> => {
    if (rec.localBackupPath && params.vault.readHidden) {
      const hidden = await params.vault.readHidden(rec.localBackupPath);
      if (hidden) return hidden;
    }
    try {
      return await params.vault.readBinary(rec.path);
    } catch {
      return null;
    }
  };

  const loadCloudBytes = async (): Promise<Uint8Array | null> => {
    if (rec.cloudBackupPath && params.vault.readHidden) {
      const hidden = await params.vault.readHidden(rec.cloudBackupPath);
      if (hidden) return hidden;
    }
    if (rec.cloudSha) {
      return params.client.downloadBlob(rec.cloudSha);
    }
    return null;
  };

  if (params.action === "keep-local") {
    if (rec.reason === "delete-vs-modify" && rec.localSha === null) {
      try {
        await params.vault.trashFile(rec.path);
      } catch {
        // Already deleted locally
      }
      await commitUpsertsOrDeletions({
        client: params.client,
        device: params.device,
        data: params.data,
        upserts: [],
        deletions: [rec.path],
        message: `Vault Relay (${params.device.deviceLabel}): keep local delete ${rec.path}`
      });
      delete params.data.lastSyncedSha[rec.path];
      delete params.data.localHashCache[rec.path];
      await removeRecord();
      return { record: rec };
    }

    const localBytes = await loadLocalBytes();
    if (!localBytes) {
      throw new VaultRelayError("api", `Local backup for ${rec.path} is no longer available`);
    }
    const st = await params.vault.writeBinary(rec.path, localBytes);
    const [committed] = await commitUpsertsOrDeletions({
      client: params.client,
      device: params.device,
      data: params.data,
      upserts: [{ path: rec.path, bytes: localBytes }],
      deletions: [],
      message: `Vault Relay (${params.device.deviceLabel}): keep local ${rec.path}`
    });
    params.data.lastSyncedSha[rec.path] = committed.sha;
    params.data.localHashCache[rec.path] = { mtime: st.mtime, size: st.size, sha: committed.sha };
    await removeRecord();
    return { record: rec };
  }

  if (params.action === "use-cloud") {
    if (rec.reason === "delete-vs-modify" && rec.cloudSha === null) {
      try {
        await params.vault.trashFile(rec.path);
      } catch {
        // Already deleted locally
      }
      await commitUpsertsOrDeletions({
        client: params.client,
        device: params.device,
        data: params.data,
        upserts: [],
        deletions: [rec.path],
        message: `Vault Relay (${params.device.deviceLabel}): accept cloud delete ${rec.path}`
      });
      delete params.data.lastSyncedSha[rec.path];
      delete params.data.localHashCache[rec.path];
      await removeRecord();
      return { record: rec };
    }

    const cloudBytes = await loadCloudBytes();
    if (!cloudBytes) {
      throw new VaultRelayError("api", `Cloud version for ${rec.path} is no longer available`);
    }
    const st = await params.vault.writeBinary(rec.path, cloudBytes);
    const [committed] = await commitUpsertsOrDeletions({
      client: params.client,
      device: params.device,
      data: params.data,
      upserts: [{ path: rec.path, bytes: cloudBytes, preferredSha: rec.cloudSha }],
      deletions: [],
      message: `Vault Relay (${params.device.deviceLabel}): use cloud ${rec.path}`
    });
    params.data.lastSyncedSha[rec.path] = committed.sha;
    params.data.localHashCache[rec.path] = { mtime: st.mtime, size: st.size, sha: committed.sha };
    await removeRecord();
    return { record: rec };
  }

  // action === "keep-both"
  if (rec.reason === "delete-vs-modify" && rec.cloudSha === null) {
    const localBytes = await loadLocalBytes();
    if (!localBytes) {
      throw new VaultRelayError("api", `Local version for ${rec.path} is no longer available`);
    }
    const st = await params.vault.writeBinary(rec.path, localBytes);
    const [committed] = await commitUpsertsOrDeletions({
      client: params.client,
      device: params.device,
      data: params.data,
      upserts: [{ path: rec.path, bytes: localBytes }],
      deletions: [],
      message: `Vault Relay (${params.device.deviceLabel}): restore local ${rec.path}`
    });
    params.data.lastSyncedSha[rec.path] = committed.sha;
    params.data.localHashCache[rec.path] = { mtime: st.mtime, size: st.size, sha: committed.sha };
    await removeRecord();
    return { record: rec, createdPath: rec.path };
  }

  const cloudBytes = await loadCloudBytes();
  if (!cloudBytes) {
    throw new VaultRelayError("api", `Cloud version for ${rec.path} is no longer available`);
  }

  if (rec.reason === "delete-vs-modify" && rec.localSha === null) {
    const st = await params.vault.writeBinary(rec.path, cloudBytes);
    const [committed] = await commitUpsertsOrDeletions({
      client: params.client,
      device: params.device,
      data: params.data,
      upserts: [{ path: rec.path, bytes: cloudBytes, preferredSha: rec.cloudSha }],
      deletions: [],
      message: `Vault Relay (${params.device.deviceLabel}): restore cloud ${rec.path}`
    });
    params.data.lastSyncedSha[rec.path] = committed.sha;
    params.data.localHashCache[rec.path] = { mtime: st.mtime, size: st.size, sha: committed.sha };
    await removeRecord();
    return { record: rec, createdPath: rec.path };
  }

  const localBytes = await loadLocalBytes();
  if (!localBytes) {
    throw new VaultRelayError("api", `Local version for ${rec.path} is no longer available`);
  }

  const nowDate = (params.now ?? (() => new Date()))();
  const siblingPath = buildKeepBothPath(rec.path, "cloud", nowDate);
  const stLocal = await params.vault.writeBinary(rec.path, localBytes);
  const stSibling = await params.vault.writeBinary(siblingPath, cloudBytes);

  const committed = await commitUpsertsOrDeletions({
    client: params.client,
    device: params.device,
    data: params.data,
    upserts: [
      { path: rec.path, bytes: localBytes },
      { path: siblingPath, bytes: cloudBytes, preferredSha: rec.cloudSha }
    ],
    deletions: [],
    message: `Vault Relay (${params.device.deviceLabel}): keep both ${rec.path}`
  });

  params.data.lastSyncedSha[rec.path] = committed[0].sha;
  params.data.localHashCache[rec.path] = { mtime: stLocal.mtime, size: stLocal.size, sha: committed[0].sha };
  params.data.lastSyncedSha[siblingPath] = committed[1].sha;
  params.data.localHashCache[siblingPath] = { mtime: stSibling.mtime, size: stSibling.size, sha: committed[1].sha };

  await removeRecord();
  return { record: rec, createdPath: siblingPath };
}

export async function undoOverwriteFromGitHub(params: {
  overwriteId: string;
  data: VaultRelayData;
  device: DeviceLocalConfig;
  vault: VaultStoragePort;
  client: GitHubRelayClient;
  saveData: () => Promise<void>;
}): Promise<OverwriteRecord | null> {
  const rec = params.data.recentOverwrites.find((o) => o.id === params.overwriteId);
  if (!rec) return null;

  const bytes = await params.client.downloadBlob(rec.previousRemoteSha);
  const st = await params.vault.writeBinary(rec.path, bytes);
  const [committed] = await commitUpsertsOrDeletions({
    client: params.client,
    device: params.device,
    data: params.data,
    upserts: [{ path: rec.path, bytes, preferredSha: rec.previousRemoteSha }],
    deletions: [],
    message: `Vault Relay (${params.device.deviceLabel}): restore ${rec.path}`
  });

  params.data.lastSyncedSha[rec.path] = committed.sha;
  params.data.localHashCache[rec.path] = {
    mtime: st.mtime,
    size: st.size,
    sha: committed.sha
  };
  params.data.recentOverwrites = params.data.recentOverwrites.filter((o) => o.id !== rec.id);
  await params.saveData();
  return rec;
}
