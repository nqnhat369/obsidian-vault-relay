import {
  buildConflictPath,
  gitBlobSha1,
  isProtectedPath,
  mapConcurrent,
  normalizeVaultPath
} from "./crypto-git.ts";
import { GitHubRelayClient, VaultRelayError } from "./github-api.ts";
import {
  type ConflictEntry,
  createIdleSnapshot,
  type DeviceLocalConfig,
  type ThreeStepSnapshot,
  type VaultRelayData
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
  onProgress?: (snapshot: ThreeStepSnapshot) => void;
  now?: () => Date;
}

const BLOB_CACHE_TTL_MS = 45 * 60 * 1000;
const MOBILE_SAFE_CONCURRENCY = 3;

function emit(ctx: SyncRunContext, snap: ThreeStepSnapshot): void {
  ctx.onProgress?.({
    ...snap,
    step1: { ...snap.step1 },
    step2: { ...snap.step2 },
    step3: { ...snap.step3 },
    skippedLargePaths: [...snap.skippedLargePaths]
  });
}

function pruneBlobCache(cache: Record<string, number>, nowMs: number): void {
  const entries = Object.entries(cache);
  for (const [sha, ts] of entries) {
    if (nowMs - ts > BLOB_CACHE_TTL_MS) {
      delete cache[sha];
    }
  }
}

async function resolveUniqueConflictPath(
  vault: VaultStoragePort,
  originalPath: string,
  deviceLabel: string,
  now: Date
): Promise<string> {
  const base = buildConflictPath(originalPath, deviceLabel, now);
  if (!(await vault.exists(base))) return base;

  const dotIdx = base.lastIndexOf(".");
  for (let n = 2; n <= 50; n++) {
    const candidate =
      dotIdx > 0 ? `${base.slice(0, dotIdx)}-${n}${base.slice(dotIdx)}` : `${base}-${n}`;
    if (!(await vault.exists(candidate))) return candidate;
  }
  return `${base}-${Date.now()}`;
}

/**
 * Computes how many local files differ from lastSyncedSha without touching the network.
 * Used for offline dirty-counter badge on Laptop & Xiaomi.
 */
export async function countPendingLocalChanges(
  data: VaultRelayData,
  vault: VaultStoragePort
): Promise<number> {
  const conflictSet = new Set(data.activeConflicts.map((c) => c.conflictPath));
  const rawStats = await vault.listFiles(data.syncObsidianConfig);
  const maxBytes = Math.max(1, data.maxFileSizeMB) * 1024 * 1024;
  const seenPaths = new Set<string>();
  let changed = 0;

  for (const st of rawStats) {
    const norm = normalizeVaultPath(st.path);
    if (!norm || isProtectedPath(norm, data.syncObsidianConfig, conflictSet)) continue;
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
    if (!isProtectedPath(basePath, data.syncObsidianConfig, conflictSet) && !seenPaths.has(basePath)) {
      changed++;
    }
  }

  return changed;
}

/**
 * Executes the 3-step zero-.git reconciliation:
 * Step 1: Fetch GitHub tree, split conflicts safely, pull remote updates & trash remote deletions (checkpointed per file).
 * Step 2: Diff local changes & deletions against remote tree.
 * Step 3: Upload missing blobs (with 45-min 4G drop cache) and create 1 atomic GitHub commit.
 */
export async function runThreeStepSync(ctx: SyncRunContext): Promise<ThreeStepSnapshot> {
  const snap = createIdleSnapshot();
  snap.running = true;
  const nowFn = ctx.now ?? (() => new Date());
  const conflictPathsSet = new Set(ctx.data.activeConflicts.map((c) => c.conflictPath));
  const maxBytes = Math.max(1, ctx.data.maxFileSizeMB) * 1024 * 1024;

  try {
    // ═══════════════════════════════════════════════════════════════════════
    // BƯỚC 1: Kiểm tra xem trên GitHub có gì mới không...
    // ═══════════════════════════════════════════════════════════════════════
    snap.step1 = {
      status: "running",
      headline: "Bước 1: Đang kiểm tra xem trên GitHub có gì mới không...",
      detail: "Quét cây thư mục từ xa qua 1 yêu cầu duy nhất"
    };
    emit(ctx, snap);

    const remoteSnap = await ctx.client.fetchRemoteSnapshot();
    const remoteMap = new Map<string, string>();
    for (const [rawPath, sha] of remoteSnap.files.entries()) {
      const norm = normalizeVaultPath(rawPath);
      if (norm && !isProtectedPath(norm, ctx.data.syncObsidianConfig, conflictPathsSet)) {
        remoteMap.set(norm, sha);
      }
    }

    // Scan local files & compute cached Git SHA-1 before modifying disk so conflicts are caught 100%
    const rawLocalStats = await ctx.vault.listFiles(ctx.data.syncObsidianConfig);
    const localMap = new Map<string, { sha: string; stat: LocalFileStat }>();
    const oversizedSet = new Set<string>();

    for (const st of rawLocalStats) {
      const norm = normalizeVaultPath(st.path);
      if (!norm || isProtectedPath(norm, ctx.data.syncObsidianConfig, conflictPathsSet)) continue;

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

    // Prune stale localHashCache entries for files no longer on disk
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
    const toConflict: Array<{ path: string; localSha: string; remoteSha: string }> = [];
    const toPush: Array<{ path: string; localSha: string; isNew: boolean }> = [];
    const toDeleteRemote: string[] = [];

    let baselineTouched = false;

    for (const path of allPaths) {
      if (oversizedSet.has(path)) continue;
      if (isProtectedPath(path, ctx.data.syncObsidianConfig, conflictPathsSet)) {
        if (ctx.data.lastSyncedSha[path]) {
          delete ctx.data.lastSyncedSha[path];
          baselineTouched = true;
        }
        continue;
      }

      const localEntry = localMap.get(path);
      const L = localEntry?.sha;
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

      if (L && !R) {
        if (!B) {
          toPush.push({ path, localSha: L, isNew: true });
        } else if (L === B) {
          // Deleted on GitHub, untouched locally -> move to Obsidian .trash
          toTrashLocal.push(path);
        } else {
          // Deleted on GitHub, BUT edited offline on this device -> keep local edits & re-push!
          toPush.push({ path, localSha: L, isNew: true });
        }
        continue;
      }

      if (!L && R) {
        if (!B) {
          toPull.push({ path, remoteSha: R });
        } else if (R === B) {
          // Deleted locally, untouched on GitHub -> delete on GitHub
          toDeleteRemote.push(path);
        } else {
          // Deleted locally, BUT edited on GitHub -> pull newer remote version safely
          toPull.push({ path, remoteSha: R });
        }
        continue;
      }

      // Both L and R exist, and L !== R
      if (L && R) {
        if (B === L) {
          toPull.push({ path, remoteSha: R });
        } else if (B === R) {
          toPush.push({ path, localSha: L, isNew: false });
        } else {
          toConflict.push({ path, localSha: L, remoteSha: R });
        }
      }
    }

    if (baselineTouched) {
      await ctx.saveData();
    }

    const totalRemoteOps = toPull.length + toConflict.length + toTrashLocal.length;
    let completedRemoteOps = 0;

    // 1a. Handle Conflicts first (split local copy -> write remote copy -> checkpoint immediately)
    for (const item of toConflict) {
      snap.step1 = {
        status: "running",
        headline: "Bước 1: Phát hiện xung đột — đang tách bản sao an toàn...",
        detail: item.path,
        current: completedRemoteOps,
        total: totalRemoteOps
      };
      emit(ctx, snap);

      const [localBytes, remoteBytes] = await Promise.all([
        ctx.vault.readBinary(item.path),
        ctx.client.downloadBlob(item.remoteSha)
      ]);

      const now = nowFn();
      const conflictPath = await resolveUniqueConflictPath(
        ctx.vault,
        item.path,
        ctx.device.deviceLabel,
        now
      );

      await ctx.vault.writeBinary(conflictPath, localBytes);
      const writtenStat = await ctx.vault.writeBinary(item.path, remoteBytes);

      ctx.data.lastSyncedSha[item.path] = item.remoteSha;
      ctx.data.localHashCache[item.path] = {
        mtime: writtenStat.mtime,
        size: writtenStat.size,
        sha: item.remoteSha
      };

      const conflictEntry: ConflictEntry = {
        id: `${now.getTime()}-${Math.random().toString(36).slice(2, 7)}`,
        originalPath: item.path,
        conflictPath,
        createdAt: now.getTime(),
        localSha: item.localSha,
        remoteSha: item.remoteSha,
        deviceLabel: ctx.device.deviceLabel
      };
      ctx.data.activeConflicts = [
        conflictEntry,
        ...ctx.data.activeConflicts.filter((c) => c.originalPath !== item.path)
      ];
      conflictPathsSet.add(conflictPath);

      snap.conflictCount++;
      completedRemoteOps++;
      await ctx.saveData();
    }

    // 1b. Pull new/updated files from GitHub (bounded 3x concurrency + per-file checkpoint for 4G drops)
    if (toPull.length > 0) {
      await mapConcurrent(toPull, MOBILE_SAFE_CONCURRENCY, async (item) => {
        const bytes = await ctx.client.downloadBlob(item.remoteSha);
        const writtenStat = await ctx.vault.writeBinary(item.path, bytes);
        ctx.data.lastSyncedSha[item.path] = item.remoteSha;
        ctx.data.localHashCache[item.path] = {
          mtime: writtenStat.mtime,
          size: writtenStat.size,
          sha: item.remoteSha
        };
        snap.pulledCount++;
        completedRemoteOps++;
        snap.step1 = {
          status: "running",
          headline: `Bước 1: Đang tải file mới từ GitHub (${snap.pulledCount}/${toPull.length})...`,
          detail: item.path,
          current: completedRemoteOps,
          total: totalRemoteOps
        };
        emit(ctx, snap);
        await ctx.saveData();
      });
    }

    // 1c. Move remotely-deleted files to Obsidian .trash (never permanent delete)
    for (const delPath of toTrashLocal) {
      await ctx.vault.trashFile(delPath);
      delete ctx.data.lastSyncedSha[delPath];
      delete ctx.data.localHashCache[delPath];
      snap.trashedCount++;
      completedRemoteOps++;
      await ctx.saveData();
    }

    if (totalRemoteOps === 0) {
      snap.step1 = {
        status: "done",
        headline: "Không có gì mới trên GitHub.",
        detail: "Bạn chưa sửa gì trên thiết bị khác hoặc web"
      };
    } else {
      const parts: string[] = [];
      if (snap.pulledCount > 0) parts.push(`Đã kéo ${snap.pulledCount} file về máy`);
      if (snap.trashedCount > 0) parts.push(`Đưa ${snap.trashedCount} file đã xoá vào Thùng rác`);
      if (snap.conflictCount > 0) parts.push(`Tách ${snap.conflictCount} bản xung đột an toàn`);
      snap.step1 = {
        status: snap.conflictCount > 0 ? "warn" : "done",
        headline: parts.join(" • "),
        detail:
          snap.conflictCount > 0
            ? "Không có chữ nào bị ghi đè — hãy chọn bản muốn giữ ở thẻ bên dưới"
            : "Đã cập nhật xong thay đổi từ GitHub"
      };
    }
    emit(ctx, snap);

    // ═══════════════════════════════════════════════════════════════════════
    // BƯỚC 2: Kiểm tra thay đổi trên máy này...
    // ═══════════════════════════════════════════════════════════════════════
    const totalLocalOps = toPush.length + toDeleteRemote.length;
    const skipNote =
      snap.skippedLargePaths.length > 0
        ? ` (đã bỏ qua ${snap.skippedLargePaths.length} file > ${ctx.data.maxFileSizeMB} MB)`
        : "";

    if (totalLocalOps === 0) {
      snap.step2 = {
        status: snap.skippedLargePaths.length > 0 ? "warn" : "done",
        headline: `Không có thay đổi mới trên ${ctx.device.deviceLabel}.`,
        detail: `Bạn chưa sửa gì kể từ lần đồng bộ trước${skipNote}`
      };
    } else {
      const p2: string[] = [];
      if (toPush.length > 0) p2.push(`${toPush.length} file thêm/sửa`);
      if (toDeleteRemote.length > 0) p2.push(`${toDeleteRemote.length} file đã xoá`);
      snap.step2 = {
        status: snap.skippedLargePaths.length > 0 ? "warn" : "done",
        headline: `Phát hiện ${p2.join(" • ")} trên ${ctx.device.deviceLabel}.`,
        detail: `Sẵn sàng gom vào 1 commit sạch${skipNote}`
      };
    }
    emit(ctx, snap);

    // ═══════════════════════════════════════════════════════════════════════
    // BƯỚC 3: Đẩy lên GitHub...
    // ═══════════════════════════════════════════════════════════════════════
    if (totalLocalOps === 0) {
      snap.step3 = {
        status: "done",
        headline: "Không cần đẩy lên vì không có gì mới.",
        detail: "Kho lưu trữ đã đồng bộ hoàn toàn"
      };
    } else {
      snap.step3 = {
        status: "running",
        headline: "Bước 3: Đang đẩy thay đổi lên GitHub...",
        detail: `Chuẩn bị tải ${toPush.length} file`,
        current: 0,
        total: toPush.length + 1
      };
      emit(ctx, snap);

      const addedCount = toPush.filter((x) => x.isNew).length;
      const modifiedCount = toPush.length - addedCount;
      const summaryTokens: string[] = [];
      if (addedCount > 0) summaryTokens.push(`+${addedCount}`);
      if (modifiedCount > 0) summaryTokens.push(`~${modifiedCount}`);
      if (toDeleteRemote.length > 0) summaryTokens.push(`-${toDeleteRemote.length}`);
      const commitMsg = `Vault Relay (${ctx.device.deviceLabel}): ${summaryTokens.join(" ")}`;

      let headCommitSha = remoteSnap.headCommitSha;
      let baseTreeSha = remoteSnap.baseTreeSha;
      let remainingPushes = [...toPush];

      // Handle brand-new empty private GitHub repo transparently on first sync
      if (remoteSnap.isEmptyRepo || !headCommitSha || !baseTreeSha) {
        if (remainingPushes.length > 0) {
          const first = remainingPushes[0];
          const firstBytes = await ctx.vault.readBinary(first.path);
          const boot = await ctx.client.bootstrapEmptyRepoFirstFile(first.path, firstBytes, commitMsg);
          headCommitSha = boot.commitSha;
          baseTreeSha = boot.treeSha;
          ctx.data.lastSyncedSha[first.path] = boot.blobSha;
          snap.pushedCount++;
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

          // Deduplicate identical local blob SHAs so duplicate files upload only once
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
            await mapConcurrent(toUploadEntries, MOBILE_SAFE_CONCURRENCY, async ([localSha, samplePath]) => {
              const bytes = await ctx.vault.readBinary(samplePath);
              const remoteBlobSha = await ctx.client.uploadBlob(bytes);
              ctx.data.uploadedBlobCache[remoteBlobSha] = nowFn().getTime();
              uploadedSoFar++;
              snap.step3 = {
                status: "running",
                headline: `Bước 3: Đang đẩy nội dung lên GitHub (${uploadedSoFar}/${toUploadEntries.length})...`,
                detail: samplePath,
                current: uploadedSoFar,
                total: toUploadEntries.length + 1
              };
              emit(ctx, snap);
              await ctx.saveData();
            });
          }

          snap.step3 = {
            status: "running",
            headline: "Bước 3: Đang chốt commit nguyên tử trên GitHub...",
            detail: commitMsg,
            current: toUploadEntries.length,
            total: toUploadEntries.length + 1
          };
          emit(ctx, snap);

          return ctx.client.commitTreeAtomically({
            headCommitSha: headCommitSha!,
            baseTreeSha: baseTreeSha!,
            upserts: remainingPushes.map((p) => ({ path: p.path, sha: p.localSha })),
            deletions: toDeleteRemote.filter((p) => remoteMap.has(p)),
            message: commitMsg
          });
        };

        let finalCommitSha: string;
        try {
          finalCommitSha = await pushWithBlobCache(true);
        } catch (err) {
          // If a cached blob expired on GitHub, retry once with fresh blob uploads
          if (
            err instanceof VaultRelayError &&
            err.kind === "conflict-ref" &&
            Object.keys(ctx.data.uploadedBlobCache).length > 0 &&
            err.message.includes("blob")
          ) {
            finalCommitSha = await pushWithBlobCache(false);
          } else {
            throw err;
          }
        }

        for (const item of remainingPushes) {
          ctx.data.lastSyncedSha[item.path] = item.localSha;
          snap.pushedCount++;
        }
        for (const delPath of toDeleteRemote) {
          delete ctx.data.lastSyncedSha[delPath];
          snap.deletedRemoteCount++;
        }
        ctx.data.uploadedBlobCache = {};
        snap.commitSha = finalCommitSha;
      }

      snap.step3 = {
        status: "done",
        headline: `Đã đẩy thành công lên GitHub (${snap.commitSha ? snap.commitSha.slice(0, 7) : "ok"}).`,
        detail: `${snap.pushedCount} file cập nhật${snap.deletedRemoteCount > 0 ? ` • ${snap.deletedRemoteCount} file xoá trên repo` : ""}`
      };
    }

    const nowMs = nowFn().getTime();
    ctx.data.lastSyncAt = nowMs;
    if (snap.commitSha) {
      ctx.data.lastSyncCommitSha = snap.commitSha;
    }
    ctx.data.lastSyncSummary = buildLastSyncSummary(snap);
    await ctx.saveData();

    snap.running = false;
    snap.finishedAt = nowMs;
    emit(ctx, snap);
    return snap;
  } catch (err) {
    snap.running = false;
    snap.finishedAt = nowFn().getTime();

    const isOffline = err instanceof VaultRelayError && err.kind === "offline";
    snap.offline = isOffline;
    snap.errorMessage = err instanceof Error ? err.message : String(err);

    const activeKey: "step1" | "step2" | "step3" =
      snap.step3.status === "running"
        ? "step3"
        : snap.step2.status === "running"
          ? "step2"
          : "step1";

    snap[activeKey] = {
      status: isOffline ? "warn" : "error",
      headline: isOffline ? "Tạm dừng do chưa có mạng / đứt 4G" : "Đồng bộ chưa hoàn tất",
      detail: snap.errorMessage
    };

    emit(ctx, snap);
    throw err;
  }
}

export function buildLastSyncSummary(snap: ThreeStepSnapshot): string {
  const parts: string[] = [];
  if (snap.pulledCount > 0) parts.push(`↓${snap.pulledCount}`);
  if (snap.pushedCount > 0) parts.push(`↑${snap.pushedCount}`);
  if (snap.trashedCount > 0 || snap.deletedRemoteCount > 0) {
    parts.push(`✕${snap.trashedCount + snap.deletedRemoteCount}`);
  }
  if (snap.conflictCount > 0) parts.push(`⚠ ${snap.conflictCount} xung đột`);
  return parts.length > 0 ? parts.join(" • ") : "Không có thay đổi mới";
}

export type ConflictResolutionChoice = "keep-local" | "keep-remote" | "open-both";

export async function resolveConflictEntry(params: {
  conflictId: string;
  choice: ConflictResolutionChoice;
  data: VaultRelayData;
  vault: VaultStoragePort;
  saveData: () => Promise<void>;
}): Promise<ConflictEntry | null> {
  const entry = params.data.activeConflicts.find((c) => c.id === params.conflictId);
  if (!entry) return null;

  if (params.choice === "keep-local") {
    if (await params.vault.exists(entry.conflictPath)) {
      const localBytes = await params.vault.readBinary(entry.conflictPath);
      const sha = await gitBlobSha1(localBytes);
      const st = await params.vault.writeBinary(entry.originalPath, localBytes);
      params.data.localHashCache[entry.originalPath] = {
        mtime: st.mtime,
        size: st.size,
        sha
      };
      await params.vault.trashFile(entry.conflictPath);
    }
  } else if (params.choice === "keep-remote") {
    if (await params.vault.exists(entry.conflictPath)) {
      await params.vault.trashFile(entry.conflictPath);
    }
  }
  // For "open-both", both files remain untouched on disk for manual side-by-side merge;
  // CONFLICT_FILENAME_RE ensures the temporary (conflict-...) copy is never pushed to GitHub.

  params.data.activeConflicts = params.data.activeConflicts.filter((c) => c.id !== params.conflictId);
  await params.saveData();
  return entry;
}

