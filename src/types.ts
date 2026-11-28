export type TriggerMode = "manual" | "smart-auto";

export type AuthMethod = "oauth-device" | "manual-pat";

export type SyncStage =
  | "idle"
  | "scan"
  | "diff"
  | "commit"
  | "done"
  | "offline"
  | "first-sync-choice"
  | "error";

export type FirstSyncStrategy = "prefer-cloud" | "prefer-local";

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
  publicRepoBlocked: boolean;
  pulledCount: number;
  trashedCount: number;
  pushedCount: number;
  deletedRemoteCount: number;
  changes: SyncFileChange[];
  overwrites: OverwriteRecord[];
  skippedLargePaths: string[];
  caseCollisionPaths: string[];
  firstSyncConflicts: string[];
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
 * Contains ZERO secrets — credentials and trigger preferences live strictly in device-local storage.
 */
export interface VaultRelayData {
  repo: string;
  branch: string;
  customBranchLocked: boolean;
  allowPublicRepo: boolean;
  lastKnownPrivate: boolean | null;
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
  authMethod: AuthMethod;
  oauthClientId: string;
  githubAppSlug: string;
  githubUserLogin: string;
  pat: string;
  refreshToken: string;
  tokenExpiresAt: number | null;
  deviceLabel: string;
  triggerMode: TriggerMode;
  autoPullOnOpen: boolean;
  autoPushIdleSec: number;
}

export const DEFAULT_VAULT_RELAY_DATA: VaultRelayData = {
  repo: "",
  branch: "main",
  customBranchLocked: false,
  allowPublicRepo: false,
  lastKnownPrivate: null,
  syncObsidianConfig: false,
  maxFileSizeMB: 15,
  lastSyncedSha: {},
  localHashCache: {},
  uploadedBlobCache: {},
  recentOverwrites: [],
  lastSyncAt: null,
  lastSyncCommitSha: null,
  lastSyncSummary: "Ready"
};

export function createDefaultDeviceConfig(isMobile: boolean): DeviceLocalConfig {
  return {
    authMethod: "oauth-device",
    oauthClientId: "",
    githubAppSlug: "",
    githubUserLogin: "",
    pat: "",
    refreshToken: "",
    tokenExpiresAt: null,
    deviceLabel: isMobile ? "Mobile" : "Laptop",
    triggerMode: "manual",
    autoPullOnOpen: true,
    autoPushIdleSec: 20
  };
}

export function createIdleSnapshot(): SyncSnapshot {
  return {
    running: false,
    stage: "idle",
    statusLine: "Ready",
    progressRatio: null,
    publicRepoBlocked: false,
    pulledCount: 0,
    trashedCount: 0,
    pushedCount: 0,
    deletedRemoteCount: 0,
    changes: [],
    overwrites: [],
    skippedLargePaths: [],
    caseCollisionPaths: [],
    firstSyncConflicts: [],
    commitSha: null,
    errorMessage: null,
    finishedAt: null
  };
}
