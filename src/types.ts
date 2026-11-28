export type TriggerMode = "manual" | "smart-auto";

export type StepStatus = "idle" | "running" | "done" | "warn" | "error";

export interface StepProgress {
  status: StepStatus;
  headline: string;
  detail: string;
  current?: number;
  total?: number;
}

export interface ThreeStepSnapshot {
  running: boolean;
  offline: boolean;
  step1: StepProgress;
  step2: StepProgress;
  step3: StepProgress;
  pulledCount: number;
  trashedCount: number;
  pushedCount: number;
  deletedRemoteCount: number;
  conflictCount: number;
  skippedLargePaths: string[];
  commitSha: string | null;
  errorMessage: string | null;
  finishedAt: number | null;
}

export interface ConflictEntry {
  id: string;
  originalPath: string;
  conflictPath: string;
  createdAt: number;
  localSha: string;
  remoteSha: string;
  deviceLabel: string;
}

export interface LocalHashCacheEntry {
  mtime: number;
  size: number;
  sha: string;
}

/**
 * Stored in plugin data.json (Vault-scoped).
 * Contains ZERO secrets — Access Token and trigger mode live strictly in device-local storage.
 */
export interface VaultRelayData {
  repo: string;
  branch: string;
  syncObsidianConfig: boolean;
  maxFileSizeMB: number;
  lastSyncedSha: Record<string, string>;
  localHashCache: Record<string, LocalHashCacheEntry>;
  uploadedBlobCache: Record<string, number>;
  activeConflicts: ConflictEntry[];
  lastSyncAt: number | null;
  lastSyncCommitSha: string | null;
  lastSyncSummary: string;
}

/**
 * Stored strictly in Obsidian's device-local storage (app.saveLocalStorage).
 * Never written to disk inside the Vault, preventing accidental token leaks or cross-device trigger collisions.
 */
export interface DeviceLocalConfig {
  pat: string;
  deviceLabel: string;
  triggerMode: TriggerMode;
  autoPullOnOpen: boolean;
  autoPushIdleSec: number;
}

export const DEFAULT_VAULT_RELAY_DATA: VaultRelayData = {
  repo: "",
  branch: "main",
  syncObsidianConfig: false,
  maxFileSizeMB: 15,
  lastSyncedSha: {},
  localHashCache: {},
  uploadedBlobCache: {},
  activeConflicts: [],
  lastSyncAt: null,
  lastSyncCommitSha: null,
  lastSyncSummary: "Chưa đồng bộ lần nào"
};

export function createDefaultDeviceConfig(isMobile: boolean): DeviceLocalConfig {
  return {
    pat: "",
    deviceLabel: isMobile ? "Xiaomi" : "Laptop",
    triggerMode: "manual",
    autoPullOnOpen: true,
    autoPushIdleSec: 20
  };
}

export function createIdleSnapshot(): ThreeStepSnapshot {
  return {
    running: false,
    offline: false,
    step1: {
      status: "idle",
      headline: "Chờ kiểm tra trên GitHub...",
      detail: "Quét danh sách file mới nhất từ kho lưu trữ"
    },
    step2: {
      status: "idle",
      headline: "Chờ kiểm tra thay đổi trên máy này...",
      detail: "Đối chiếu mã băm SHA-1 cục bộ"
    },
    step3: {
      status: "idle",
      headline: "Chờ đẩy lên GitHub...",
      detail: "Gom thay đổi vào 1 commit duy nhất"
    },
    pulledCount: 0,
    trashedCount: 0,
    pushedCount: 0,
    deletedRemoteCount: 0,
    conflictCount: 0,
    skippedLargePaths: [],
    commitSha: null,
    errorMessage: null,
    finishedAt: null
  };
}
