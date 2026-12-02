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
  type DeviceLocalConfig,
  type FirstSyncStrategy,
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

export interface VaultStoragePort {
  listFiles(includeObsidianConfig: boolean): Promise<LocalFileStat[]>;
  readBinary(path: string): Promise<Uint8Array>;
  writeBinary(path: string, bytes: Uint8Array): Promise<LocalFileStat>;
  trashFile(path: string): Promise<void>;
}

export interface SyncRunContext {
  data: VaultRelayData;
  device: DeviceLocalConfig;
  vault: VaultStoragePort;
  client: GitHubRelayClient;
  saveData: () => Promise<void>;
  configDir?: string;
  firstSyncStrategy?: FirstSyncStrategy;
  paceDelayMs?: number;
  sleepFn?: (ms: number) => Promise<void>;
  onProgress?: (snapshot: SyncSnapshot) => void;
  now?: () => Date;
}

const BLOB_CACHE_TTL_MS = 45 * 60 * 1000;
const MOBILE_SAFE_CONCURRENCY = 3;
const LARGE_VAULT_UPLOAD_THRESHOLD = 40;
const MAX_RECENT_OVERWRITES = 20;

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => window.setTimeout(resolve, ms));

function isMissingFileError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /enoent|not found|does not exist|no such file/i.test(msg);
}

function emit(ctx: SyncRunContext, snap: SyncSnapshot): void {
  ctx.onProgress?.({
    ...snap,
    changes: [...snap.changes],
    overwrites: [...snap.overwrites],
    skippedLargePaths: [...snap.skippedLargePaths],
    caseCollisionPaths: [...snap.caseCollisionPaths],
    firstSyncConflicts: [...snap.firstSyncConflicts]
  });
}

function pruneBlobCache(cache: Record<string, number>, nowMs: number): void {
  for (const [sha, ts] of Object.entries(cache)) {
    if (nowMs - ts > BLOB_CACHE_TTL_MS) {
      delete cache[sha];
    }
  }
}

export async function countPendingLocalChanges(
  data: VaultRelayData,
  vault: VaultStoragePort,
  configDir?: string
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
    if (cached && cached.mtime === st.mtime && cached.size === st.size) {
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
        if (cached && cached.mtime === st.mtime && cached.size === st.size) {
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

      // ─── One-Time First-Sync Safety Gate (Populated 2nd Device vs Cloud) ───
      const isFirstSync = Object.keys(ctx.data.lastSyncedSha).length === 0 && attempt === 0;
      if (isFirstSync) {
        const differingOverlaps: string[] = [];
        for (const path of allPaths) {
          if (oversizedSet.has(path) || caseCollisions.has(path)) continue;
          if (isProtectedPath(path, ctx.data.syncObsidianConfig, configDir)) continue;
          const L = localMap.get(path)?.sha;
          const R = remoteMap.get(path);
          if (L && R && L !== R) {
            differingOverlaps.push(path);
          }
        }
        if (differingOverlaps.length > 0 && !ctx.firstSyncStrategy) {
          differingOverlaps.sort();
          snap.firstSyncConflicts = differingOverlaps;
          throw new VaultRelayError(
            "first-sync-gate",
            `First sync: ${differingOverlaps.length} note${differingOverlaps.length > 1 ? "s" : ""} exist in both this vault and GitHub with different content.`
          );
        }
      }

      const toPull: Array<{ path: string; remoteSha: string; trashLocalFirst?: boolean }> = [];
      const toTrashLocal: string[] = [];
      const toPush: Array<{
        path: string;
        localSha: string;
        isNew: boolean;
        overwrittenRemoteSha?: string;
      }> = [];
      const toDeleteRemote: Array<{
        path: string;
        overwrittenRemoteSha?: string;
      }> = [];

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

        if (L && R && L === R) {
          if (B !== R) {
            ctx.data.lastSyncedSha[path] = R;
            baselineTouched = true;
          }
          continue;
        }

        if (isFirstSync && ctx.firstSyncStrategy === "prefer-cloud" && L && R && L !== R) {
          toPull.push({ path, remoteSha: R, trashLocalFirst: true });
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

        if (L) {
          const didOverwriteNewerRemote = Boolean(R && R !== L && R !== B);
          toPush.push({
            path,
            localSha: L,
            isNew: !R,
            overwrittenRemoteSha: didOverwriteNewerRemote ? R : undefined
          });
        } else {
          if (R) {
            const didDeleteNewerRemote = R !== B;
            toDeleteRemote.push({
              path,
              overwrittenRemoteSha: didDeleteNewerRemote ? R : undefined
            });
          } else {
            delete ctx.data.lastSyncedSha[path];
            baselineTouched = true;
          }
        }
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
            const localEntry = localMap.get(item.path);
            await ctx.vault.trashFile(localEntry?.rawPath ?? item.path);
          }
          const st = await ctx.vault.writeBinary(item.path, bytes);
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
      const modifiedCount = toPush.length - addedCount;
      const msgParts: string[] = [];
      if (addedCount > 0) msgParts.push(`+${addedCount}`);
      if (modifiedCount > 0) msgParts.push(`~${modifiedCount}`);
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
                  // File changed on disk mid-sync: reconcile SHA so commitTreeAtomically & lastSyncedSha match actual uploaded bytes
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
          finalCommitSha = await pushWithBlobCache(true);
        } catch (err) {
          if (err instanceof VaultRelayError && err.kind === "stale-blob") {
            finalCommitSha = await pushWithBlobCache(false);
          } else if (err instanceof VaultRelayError && err.kind === "non-fast-forward" && attempt === 0) {
            continue;
          } else {
            throw err;
          }
        }

        if (finalCommitSha) {
          const commitTs = nowFn().getTime();
          const newOverwrites: OverwriteRecord[] = [];

          for (const item of committedPushes) {
            ctx.data.lastSyncedSha[item.path] = item.localSha;
            snap.pushedCount++;
            snap.changes.push({ path: item.path, kind: "push" });
            if (item.overwrittenRemoteSha && item.overwrittenRemoteSha !== item.localSha) {
              newOverwrites.push({
                id: `${commitTs}-${Math.random().toString(36).slice(2, 7)}`,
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
                id: `${commitTs}-${Math.random().toString(36).slice(2, 7)}`,
                path: del.path,
                previousRemoteSha: del.overwrittenRemoteSha,
                action: "deleted",
                commitSha: finalCommitSha,
                at: commitTs
              });
            }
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
    if (isPubBlocked) {
      ctx.data.lastKnownPrivate = false;
      await safeSaveData();
    }
    snap.publicRepoBlocked = isPubBlocked;
    snap.stage = isFirstSyncGate
      ? "first-sync-choice"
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
  const removed = snap.trashedCount + snap.deletedRemoteCount;
  if (removed > 0) parts.push(`− ${removed}`);
  if (snap.overwrites.length > 0) parts.push(`↺ ${snap.overwrites.length} replaced`);
  if (snap.caseCollisionPaths.length > 0) parts.push(`⚠ ${snap.caseCollisionPaths.length} case-dup`);
  return parts.length > 0 ? parts.join("  •  ") : "All notes synced";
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
  const sha = await gitBlobSha1(bytes);

  params.data.localHashCache[rec.path] = {
    mtime: st.mtime,
    size: st.size,
    sha
  };

  const remoteSnap = await params.client.fetchRemoteSnapshot();
  if (remoteSnap.headCommitSha && remoteSnap.baseTreeSha) {
    let targetBlobSha = rec.previousRemoteSha;
    let commitSha: string;
    try {
      commitSha = await params.client.commitTreeAtomically({
        headCommitSha: remoteSnap.headCommitSha,
        baseTreeSha: remoteSnap.baseTreeSha,
        upserts: [{ path: rec.path, sha: targetBlobSha }],
        deletions: [],
        message: `Vault Relay (${params.device.deviceLabel}): restore ${rec.path}`
      });
    } catch (err) {
      if (err instanceof VaultRelayError && err.kind === "stale-blob") {
        targetBlobSha = await params.client.uploadBlob(bytes);
        commitSha = await params.client.commitTreeAtomically({
          headCommitSha: remoteSnap.headCommitSha,
          baseTreeSha: remoteSnap.baseTreeSha,
          upserts: [{ path: rec.path, sha: targetBlobSha }],
          deletions: [],
          message: `Vault Relay (${params.device.deviceLabel}): restore ${rec.path}`
        });
      } else {
        throw err;
      }
    }
    params.data.lastSyncCommitSha = commitSha;
  }

  params.data.lastSyncedSha[rec.path] = sha;
  params.data.recentOverwrites = params.data.recentOverwrites.filter((o) => o.id !== rec.id);
  await params.saveData();
  return rec;
}
