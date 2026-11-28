import { gitBlobSha1, isProtectedPath, mapConcurrent, normalizeVaultPath } from "./crypto-git.ts";
import { GitHubRelayClient, VaultRelayError } from "./github-api.ts";
import {
  type DeviceLocalConfig,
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
  exists(path: string): Promise<boolean>;
}

export interface SyncRunContext {
  data: VaultRelayData;
  device: DeviceLocalConfig;
  vault: VaultStoragePort;
  client: GitHubRelayClient;
  saveData: () => Promise<void>;
  onProgress?: (snapshot: SyncSnapshot) => void;
  now?: () => Date;
}

const BLOB_CACHE_TTL_MS = 45 * 60 * 1000;
const MOBILE_SAFE_CONCURRENCY = 3;
const MAX_RECENT_OVERWRITES = 20;

function emit(ctx: SyncRunContext, snap: SyncSnapshot): void {
  ctx.onProgress?.({
    ...snap,
    changes: [...snap.changes],
    overwrites: [...snap.overwrites],
    skippedLargePaths: [...snap.skippedLargePaths]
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
  vault: VaultStoragePort
): Promise<number> {
  const rawStats = await vault.listFiles(data.syncObsidianConfig);
  const maxBytes = Math.max(1, data.maxFileSizeMB) * 1024 * 1024;
  const seenPaths = new Set<string>();
  let changed = 0;

  for (const st of rawStats) {
    const norm = normalizeVaultPath(st.path);
    if (!norm || isProtectedPath(norm, data.syncObsidianConfig)) continue;
    seenPaths.add(norm);
    if (st.size > maxBytes) continue;

    let sha: string;
    const cached = data.localHashCache[norm];
    if (cached && cached.mtime === st.mtime && cached.size === st.size) {
      sha = cached.sha;
    } else {
      const bytes = await vault.readBinary(norm);
      sha = await gitBlobSha1(bytes);
      data.localHashCache[norm] = { mtime: st.mtime, size: st.size, sha };
    }

    if (data.lastSyncedSha[norm] !== sha) {
      changed++;
    }
  }

  for (const basePath of Object.keys(data.lastSyncedSha)) {
    if (!isProtectedPath(basePath, data.syncObsidianConfig) && !seenPaths.has(basePath)) {
      changed++;
    }
  }

  return changed;
}

/**
 * Active-Node-Wins ("Ông bấm đồng bộ là cửa trên") reconciliation engine:
 * - Untouched files on this device (L === B): Pull new/updated remote files, move remotely-deleted files to .trash.
 * - Touched files on this device (L !== B): Active device wins 100% (pushes new/edited, deletes locally-removed on GitHub).
 *   Zero (conflict-...) files are ever created. If a touched file overwrites or deletes newer remote work (R !== B),
 *   records an OverwriteRecord pointing to the exact GitHub blob SHA for 1-tap instant undo.
 * - Simultaneous 3-node online safety: Automatically rebases once on HTTP 422 non-fast-forward without re-uploading blobs.
 */
export async function runThreeStepSync(ctx: SyncRunContext): Promise<SyncSnapshot> {
  const snap = createIdleSnapshot();
  snap.running = true;
  const nowFn = ctx.now ?? (() => new Date());
  const maxBytes = Math.max(1, ctx.data.maxFileSizeMB) * 1024 * 1024;

  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      // ─── STAGE 1: Scan GitHub & Pull Untouched Remote Changes ───
      snap.stage = "scan";
      snap.statusLine = attempt === 0 ? "Đang quét kho GitHub..." : "Đang đồng bộ gộp đầu nhánh mới...";
      snap.progressRatio = 0.1;
      emit(ctx, snap);

      const remoteSnap = await ctx.client.fetchRemoteSnapshot();
      const remoteMap = new Map<string, string>();
      for (const [rawPath, sha] of remoteSnap.files.entries()) {
        const norm = normalizeVaultPath(rawPath);
        if (norm && !isProtectedPath(norm, ctx.data.syncObsidianConfig)) {
          remoteMap.set(norm, sha);
        }
      }

      // Hash local files via mtime/size cache
      const rawLocalStats = await ctx.vault.listFiles(ctx.data.syncObsidianConfig);
      const localMap = new Map<string, { sha: string; stat: LocalFileStat }>();
      const oversizedSet = new Set<string>();
      snap.skippedLargePaths = [];

      for (const st of rawLocalStats) {
        const norm = normalizeVaultPath(st.path);
        if (!norm || isProtectedPath(norm, ctx.data.syncObsidianConfig)) continue;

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
          const bytes = await ctx.vault.readBinary(norm);
          sha = await gitBlobSha1(bytes);
          ctx.data.localHashCache[norm] = { mtime: st.mtime, size: st.size, sha };
        }
        localMap.set(norm, { sha, stat: st });
      }

      for (const cachedPath of Object.keys(ctx.data.localHashCache)) {
        if (!localMap.has(cachedPath)) {
          delete ctx.data.localHashCache[cachedPath];
        }
      }

      const allPaths = new Set<string>([
        ...remoteMap.keys(),
        ...localMap.keys(),
        ...Object.keys(ctx.data.lastSyncedSha)
      ]);

      const toPull: Array<{ path: string; remoteSha: string }> = [];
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

      let baselineTouched = false;

      for (const path of allPaths) {
        if (oversizedSet.has(path)) continue;
        if (isProtectedPath(path, ctx.data.syncObsidianConfig)) {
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

        // 1. Untouched on this device (L === B, including both undefined): GitHub flows in!
        if (L === B) {
          if (!L && R) {
            toPull.push({ path, remoteSha: R });
          } else if (L && R && R !== B) {
            toPull.push({ path, remoteSha: R });
          } else if (L && !R) {
            toTrashLocal.push(path);
          }
          continue;
        }

        // 2. Touched on this device (L !== B): ACTIVE NODE IS BOSS!
        if (L) {
          // Local added (!B) or local modified (B && L !== B) -> Push local to GitHub
          const didOverwriteNewerRemote = Boolean(R && R !== L && R !== B);
          toPush.push({
            path,
            localSha: L,
            isNew: !R,
            overwrittenRemoteSha: didOverwriteNewerRemote ? R : undefined
          });
        } else {
          // Local deleted (!L && B exists)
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
        await ctx.saveData();
      }

      // Pull untouched new/updated files from GitHub (per-file checkpointed for 4G resilience)
      if (toPull.length > 0) {
        let pulledDone = 0;
        await mapConcurrent(toPull, MOBILE_SAFE_CONCURRENCY, async (item) => {
          const bytes = await ctx.client.downloadBlob(item.remoteSha);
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
          snap.statusLine = `Đang kéo ${pulledDone}/${toPull.length}: ${item.path}`;
          snap.progressRatio = 0.15 + 0.35 * (pulledDone / toPull.length);
          emit(ctx, snap);
          await ctx.saveData();
        });
      }

      for (const delPath of toTrashLocal) {
        await ctx.vault.trashFile(delPath);
        delete ctx.data.lastSyncedSha[delPath];
        delete ctx.data.localHashCache[delPath];
        snap.trashedCount++;
        snap.changes.push({ path: delPath, kind: "trash" });
        await ctx.saveData();
      }

      // ─── STAGE 2: Local Diff Summary ───
      snap.stage = "diff";
      const totalLocalOps = toPush.length + toDeleteRemote.length;
      snap.progressRatio = totalLocalOps > 0 ? 0.55 : 1;
      snap.statusLine =
        totalLocalOps > 0 ? `Chuẩn bị đẩy ${totalLocalOps} thay đổi...` : "Không có thay đổi cần đẩy";
      emit(ctx, snap);

      if (totalLocalOps === 0) {
        break;
      }

      // ─── STAGE 3: Push Blobs & Atomic Commit ───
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

      if (remoteSnap.isEmptyRepo || !headCommitSha || !baseTreeSha) {
        if (remainingPushes.length > 0) {
          const first = remainingPushes[0];
          const firstBytes = await ctx.vault.readBinary(first.path);
          const boot = await ctx.client.bootstrapEmptyRepoFirstFile(first.path, firstBytes, commitMsg);
          headCommitSha = boot.commitSha;
          baseTreeSha = boot.treeSha;
          ctx.data.lastSyncedSha[first.path] = boot.blobSha;
          snap.pushedCount++;
          snap.changes.push({ path: first.path, kind: "push" });
          snap.commitSha = boot.commitSha;
          remainingPushes = remainingPushes.slice(1);
          await ctx.saveData();
        }
      }

      if ((remainingPushes.length > 0 || toDeleteRemote.length > 0) && headCommitSha && baseTreeSha) {
        const pushWithBlobCache = async (allowCache: boolean): Promise<string> => {
          const nowMs = nowFn().getTime();
          if (allowCache) {
            pruneBlobCache(ctx.data.uploadedBlobCache, nowMs);
          } else {
            ctx.data.uploadedBlobCache = {};
          }

          const uniqueShaToSamplePath = new Map<string, string>();
          for (const item of remainingPushes) {
            if (!allowCache || !ctx.data.uploadedBlobCache[item.localSha]) {
              if (!uniqueShaToSamplePath.has(item.localSha)) {
                uniqueShaToSamplePath.set(item.localSha, item.path);
              }
            }
          }

          const toUploadEntries = [...uniqueShaToSamplePath.entries()];
          let uploadedSoFar = 0;

          if (toUploadEntries.length > 0) {
            await mapConcurrent(toUploadEntries, MOBILE_SAFE_CONCURRENCY, async ([, samplePath]) => {
              const bytes = await ctx.vault.readBinary(samplePath);
              const remoteBlobSha = await ctx.client.uploadBlob(bytes);
              ctx.data.uploadedBlobCache[remoteBlobSha] = nowFn().getTime();
              uploadedSoFar++;
              snap.statusLine = `Đang đẩy ${uploadedSoFar}/${toUploadEntries.length}: ${samplePath}`;
              snap.progressRatio = 0.6 + 0.32 * (uploadedSoFar / toUploadEntries.length);
              emit(ctx, snap);
              await ctx.saveData();
            });
          }

          snap.statusLine = "Đang chốt commit trên GitHub...";
          snap.progressRatio = 0.95;
          emit(ctx, snap);

          return ctx.client.commitTreeAtomically({
            headCommitSha: headCommitSha!,
            baseTreeSha: baseTreeSha!,
            upserts: remainingPushes.map((p) => ({ path: p.path, sha: p.localSha })),
            deletions: toDeleteRemote.map((d) => d.path).filter((p) => remoteMap.has(p)),
            message: commitMsg
          });
        };

        let finalCommitSha: string;
        try {
          finalCommitSha = await pushWithBlobCache(true);
        } catch (err) {
          if (err instanceof VaultRelayError && err.kind === "stale-blob") {
            finalCommitSha = await pushWithBlobCache(false);
          } else if (err instanceof VaultRelayError && err.kind === "non-fast-forward" && attempt === 0) {
            // Simultaneous push from the other online device! Loop to attempt=1, pull new untouched files & commit cleanly on top.
            continue;
          } else {
            throw err;
          }
        }

        const commitTs = nowFn().getTime();
        const newOverwrites: OverwriteRecord[] = [];

        for (const item of remainingPushes) {
          ctx.data.lastSyncedSha[item.path] = item.localSha;
          snap.pushedCount++;
          snap.changes.push({ path: item.path, kind: "push" });
          if (item.overwrittenRemoteSha) {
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

      break;
    }

    const finishedMs = nowFn().getTime();
    ctx.data.lastSyncAt = finishedMs;
    if (snap.commitSha) {
      ctx.data.lastSyncCommitSha = snap.commitSha;
    }
    ctx.data.lastSyncSummary = buildLastSyncSummary(snap);
    await ctx.saveData();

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
    snap.stage = isOffline ? "offline" : "error";
    snap.errorMessage = err instanceof Error ? err.message : String(err);
    snap.statusLine = snap.errorMessage;
    emit(ctx, snap);
    throw err;
  }
}

export function buildLastSyncSummary(snap: SyncSnapshot): string {
  const parts: string[] = [];
  if (snap.pulledCount > 0) parts.push(`↓ ${snap.pulledCount}`);
  if (snap.pushedCount > 0) parts.push(`↑ ${snap.pushedCount}`);
  const removed = snap.trashedCount + snap.deletedRemoteCount;
  if (removed > 0) parts.push(`✕ ${removed}`);
  if (snap.overwrites.length > 0) parts.push(`↺ ${snap.overwrites.length} ghi đè`);
  return parts.length > 0 ? parts.join("  •  ") : "Đã đồng bộ";
}

/**
 * 1-Tap Undo from GitHub storage layer:
 * Downloads the exact historical blob SHA overwritten during active-node push,
 * restores it locally, and updates the GitHub branch in 1 instant commit.
 */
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
        message: `Vault Relay (${params.device.deviceLabel}): hoàn tác ${rec.path}`
      });
    } catch (err) {
      if (err instanceof VaultRelayError && err.kind === "stale-blob") {
        targetBlobSha = await params.client.uploadBlob(bytes);
        commitSha = await params.client.commitTreeAtomically({
          headCommitSha: remoteSnap.headCommitSha,
          baseTreeSha: remoteSnap.baseTreeSha,
          upserts: [{ path: rec.path, sha: targetBlobSha }],
          deletions: [],
          message: `Vault Relay (${params.device.deviceLabel}): hoàn tác ${rec.path}`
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
