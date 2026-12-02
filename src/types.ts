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

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === "object" && val !== null && !Array.isArray(val);
}

/**
 * Validates and sanitizes Vault-scoped data.json, recovering gracefully from malformed or legacy files.
 */
export function sanitizeVaultRelayData(raw: unknown): {
  data: VaultRelayData;
  hadLegacyFields: boolean;
} {
  if (!isPlainRecord(raw)) {
    return {
      data: {
        ...DEFAULT_VAULT_RELAY_DATA,
        lastSyncedSha: {},
        localHashCache: {},
        uploadedBlobCache: {},
        recentOverwrites: []
      },
      hadLegacyFields: false
    };
  }

  const hadLegacyFields = "pat" in raw || "activeConflicts" in raw;

  const lastSyncedSha: Record<string, string> = {};
  if (isPlainRecord(raw.lastSyncedSha)) {
    for (const [k, v] of Object.entries(raw.lastSyncedSha)) {
      if (typeof v === "string" && v.length > 0) {
        lastSyncedSha[k] = v;
      }
    }
  }

  const localHashCache: Record<string, LocalHashCacheEntry> = {};
  if (isPlainRecord(raw.localHashCache)) {
    for (const [k, v] of Object.entries(raw.localHashCache)) {
      if (
        isPlainRecord(v) &&
        typeof v.mtime === "number" &&
        Number.isFinite(v.mtime) &&
        typeof v.size === "number" &&
        Number.isFinite(v.size) &&
        typeof v.sha === "string" &&
        v.sha.length > 0
      ) {
        localHashCache[k] = { mtime: v.mtime, size: v.size, sha: v.sha };
      }
    }
  }

  const uploadedBlobCache: Record<string, number> = {};
  if (isPlainRecord(raw.uploadedBlobCache)) {
    for (const [k, v] of Object.entries(raw.uploadedBlobCache)) {
      if (typeof v === "number" && Number.isFinite(v)) {
        uploadedBlobCache[k] = v;
      }
    }
  }

  const recentOverwrites: OverwriteRecord[] = [];
  if (Array.isArray(raw.recentOverwrites)) {
    for (const item of raw.recentOverwrites) {
      if (
        isPlainRecord(item) &&
        typeof item.id === "string" &&
        typeof item.path === "string" &&
        typeof item.previousRemoteSha === "string" &&
        (item.action === "modified" || item.action === "deleted") &&
        typeof item.commitSha === "string" &&
        typeof item.at === "number" &&
        Number.isFinite(item.at)
      ) {
        recentOverwrites.push({
          id: item.id,
          path: item.path,
          previousRemoteSha: item.previousRemoteSha,
          action: item.action,
          commitSha: item.commitSha,
          at: item.at
        });
      }
    }
  }

  const rawMaxMb = typeof raw.maxFileSizeMB === "number" ? raw.maxFileSizeMB : DEFAULT_VAULT_RELAY_DATA.maxFileSizeMB;
  const maxFileSizeMB = Number.isFinite(rawMaxMb) ? Math.min(50, Math.max(1, rawMaxMb)) : 15;

  return {
    data: {
      repo: typeof raw.repo === "string" ? raw.repo.trim() : "",
      branch: typeof raw.branch === "string" && raw.branch.trim() ? raw.branch.trim() : "main",
      customBranchLocked: Boolean(raw.customBranchLocked),
      allowPublicRepo: Boolean(raw.allowPublicRepo),
      lastKnownPrivate: typeof raw.lastKnownPrivate === "boolean" ? raw.lastKnownPrivate : null,
      syncObsidianConfig: Boolean(raw.syncObsidianConfig),
      maxFileSizeMB,
      lastSyncedSha,
      localHashCache,
      uploadedBlobCache,
      recentOverwrites,
      lastSyncAt: typeof raw.lastSyncAt === "number" && Number.isFinite(raw.lastSyncAt) ? raw.lastSyncAt : null,
      lastSyncCommitSha: typeof raw.lastSyncCommitSha === "string" ? raw.lastSyncCommitSha : null,
      lastSyncSummary:
        typeof raw.lastSyncSummary === "string" && raw.lastSyncSummary.trim()
          ? raw.lastSyncSummary
          : "Ready"
    },
    hadLegacyFields
  };
}

/**
 * Validates and sanitizes device-local configuration loaded from localStorage.
 */
export function sanitizeDeviceConfig(raw: unknown, isMobile: boolean): DeviceLocalConfig {
  const defaults = createDefaultDeviceConfig(isMobile);
  if (!isPlainRecord(raw)) {
    return defaults;
  }

  const rawIdle = typeof raw.autoPushIdleSec === "number" ? raw.autoPushIdleSec : defaults.autoPushIdleSec;
  const autoPushIdleSec = Number.isFinite(rawIdle) ? Math.min(300, Math.max(10, rawIdle)) : defaults.autoPushIdleSec;

  return {
    authMethod: raw.authMethod === "manual-pat" ? "manual-pat" : "oauth-device",
    oauthClientId: typeof raw.oauthClientId === "string" ? raw.oauthClientId.trim() : "",
    githubAppSlug: typeof raw.githubAppSlug === "string" ? raw.githubAppSlug.trim() : "",
    githubUserLogin: typeof raw.githubUserLogin === "string" ? raw.githubUserLogin.trim() : "",
    pat: typeof raw.pat === "string" ? raw.pat.trim() : "",
    refreshToken: typeof raw.refreshToken === "string" ? raw.refreshToken.trim() : "",
    tokenExpiresAt:
      typeof raw.tokenExpiresAt === "number" && Number.isFinite(raw.tokenExpiresAt)
        ? raw.tokenExpiresAt
        : null,
    deviceLabel:
      typeof raw.deviceLabel === "string" && raw.deviceLabel.trim()
        ? raw.deviceLabel.trim()
        : defaults.deviceLabel,
    triggerMode: raw.triggerMode === "smart-auto" ? "smart-auto" : "manual",
    autoPullOnOpen: typeof raw.autoPullOnOpen === "boolean" ? raw.autoPullOnOpen : defaults.autoPullOnOpen,
    autoPushIdleSec
  };
}
