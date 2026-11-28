export type TriggerMode = "manual" | "smart-auto";

export type SyncStage = "idle" | "scan" | "diff" | "commit" | "done" | "offline" | "error";

export interface SyncFileChange {
  path: string;
  kind: "pull" | "push" | "trash" | "delete-remote";
}

export interface OverwriteRecord {
  id: string;
  path: string;
  previousRemoteSha: string;
  action: "modified" | "deleted";
  commitSha: string;
  at: number;
}

export interface SyncSnapshot {
  running: boolean;
  stage: SyncStage;
  statusLine: string;
  progressRatio: number | null;
  pulledCount: number;
  trashedCount: number;
  pushedCount: number;
  deletedRemoteCount: number;
  changes: SyncFileChange[];
  overwrites: OverwriteRecord[];
  skippedLargePaths: string[];
  commitSha: string | null;
  errorMessage: string | null;
  finishedAt: number | null;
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
  recentOverwrites: OverwriteRecord[];
  lastSyncAt: number | null;
  lastSyncCommitSha: string | null;
  lastSyncSummary: string;
}

/**
 * Stored strictly in Obsidian's device-local storage (app.saveLocalStorage).
 * Never written to disk inside the Vault.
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
  recentOverwrites: [],
  lastSyncAt: null,
  lastSyncCommitSha: null,
  lastSyncSummary: "Sẵn sàng"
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

export function createIdleSnapshot(): SyncSnapshot {
  return {
    running: false,
    stage: "idle",
    statusLine: "Sẵn sàng",
    progressRatio: null,
    pulledCount: 0,
    trashedCount: 0,
    pushedCount: 0,
    deletedRemoteCount: 0,
    changes: [],
    overwrites: [],
    skippedLargePaths: [],
    commitSha: null,
    errorMessage: null,
    finishedAt: null
  };
}
