export type TriggerMode = "manual" | "smart-auto";

export type AuthMethod = "oauth-device" | "manual-pat";

export type ConflictResolutionMode =
  | "smart-merge"
  | "ask"
  | "prefer-local"
  | "prefer-cloud";

export type MassConflictStrategy = "smart-merge" | "prefer-cloud" | "prefer-local";

export type ConflictStatus = "pending-choice" | "auto-resolved" | "auto-merged";

export type ConflictReason =
  | "overlapping-edit"
  | "non-markdown"
  | "yaml-invalid"
  | "delete-vs-modify"
  | "missing-base"
  | "prefer-local"
  | "prefer-cloud"
  | "auto-merged";

export type ConflictAction = "keep-local" | "use-cloud" | "keep-both" | "dismiss";

export type SyncStage =
  | "idle"
  | "scan"
  | "diff"
  | "commit"
  | "done"
  | "offline"
  | "first-sync-choice"
  | "mass-conflict-choice"
  | "error";

export type FirstSyncStrategy = "prefer-cloud" | "prefer-local";

export interface SyncFileChange {
  path: string;
  kind: "pull" | "push" | "trash" | "delete-remote" | "merge";
}

export interface OverwriteRecord {
  id: string;
  path: string;
  previousRemoteSha: string;
  action: "modified" | "deleted";
  commitSha: string;
  at: number;
}

export interface ConflictRecord {
  id: string;
  path: string;
  status: ConflictStatus;
  reason: ConflictReason;
  winner: "local" | "cloud" | "merged" | "none";
  localBackupPath: string | null;
  cloudBackupPath: string | null;
  localSha: string | null;
  cloudSha: string | null;
  baseSha: string | null;
  commitSha: string | null;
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
  mergedCount: number;
  changes: SyncFileChange[];
  overwrites: OverwriteRecord[];
  conflicts: ConflictRecord[];
  skippedLargePaths: string[];
  caseCollisionPaths: string[];
  firstSyncConflicts: string[];
  massConflictPaths: string[];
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
  conflictMode: ConflictResolutionMode;
  lastSyncedSha: Record<string, string>;
  localHashCache: Record<string, LocalHashCacheEntry>;
  uploadedBlobCache: Record<string, number>;
  recentOverwrites: OverwriteRecord[];
  conflictQueue: ConflictRecord[];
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
  conflictMode: "smart-merge",
  lastSyncedSha: {},
  localHashCache: {},
  uploadedBlobCache: {},
  recentOverwrites: [],
  conflictQueue: [],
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
    mergedCount: 0,
    changes: [],
    overwrites: [],
    conflicts: [],
    skippedLargePaths: [],
    caseCollisionPaths: [],
    firstSyncConflicts: [],
    massConflictPaths: [],
    commitSha: null,
    errorMessage: null,
    finishedAt: null
  };
}

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === "object" && val !== null && !Array.isArray(val);
}

const VALID_CONFLICT_MODES = new Set<string>([
  "smart-merge",
  "ask",
  "prefer-local",
  "prefer-cloud"
]);

const VALID_CONFLICT_STATUSES = new Set<string>([
  "pending-choice",
  "auto-resolved",
  "auto-merged"
]);

const VALID_CONFLICT_REASONS = new Set<string>([
  "overlapping-edit",
  "non-markdown",
  "yaml-invalid",
  "delete-vs-modify",
  "missing-base",
  "prefer-local",
  "prefer-cloud",
  "auto-merged"
]);

const VALID_CONFLICT_WINNERS = new Set<string>(["local", "cloud", "merged", "none"]);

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
        recentOverwrites: [],
        conflictQueue: []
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

  const conflictQueue: ConflictRecord[] = [];
  if (Array.isArray(raw.conflictQueue)) {
    for (const item of raw.conflictQueue) {
      if (
        isPlainRecord(item) &&
        typeof item.id === "string" &&
        typeof item.path === "string" &&
        typeof item.status === "string" &&
        VALID_CONFLICT_STATUSES.has(item.status) &&
        typeof item.reason === "string" &&
        VALID_CONFLICT_REASONS.has(item.reason) &&
        typeof item.winner === "string" &&
        VALID_CONFLICT_WINNERS.has(item.winner) &&
        typeof item.at === "number" &&
        Number.isFinite(item.at)
      ) {
        conflictQueue.push({
          id: item.id,
          path: item.path,
          status: item.status as ConflictStatus,
          reason: item.reason as ConflictReason,
          winner: item.winner as ConflictRecord["winner"],
          localBackupPath: typeof item.localBackupPath === "string" ? item.localBackupPath : null,
          cloudBackupPath: typeof item.cloudBackupPath === "string" ? item.cloudBackupPath : null,
          localSha: typeof item.localSha === "string" ? item.localSha : null,
          cloudSha: typeof item.cloudSha === "string" ? item.cloudSha : null,
          baseSha: typeof item.baseSha === "string" ? item.baseSha : null,
          commitSha: typeof item.commitSha === "string" ? item.commitSha : null,
          at: item.at
        });
      }
    }
  }

  const rawMaxMb = typeof raw.maxFileSizeMB === "number" ? raw.maxFileSizeMB : DEFAULT_VAULT_RELAY_DATA.maxFileSizeMB;
  const maxFileSizeMB = Number.isFinite(rawMaxMb) ? Math.min(50, Math.max(1, rawMaxMb)) : 15;
  const conflictMode: ConflictResolutionMode =
    typeof raw.conflictMode === "string" && VALID_CONFLICT_MODES.has(raw.conflictMode)
      ? (raw.conflictMode as ConflictResolutionMode)
      : "smart-merge";

  return {
    data: {
      repo: typeof raw.repo === "string" ? raw.repo.trim() : "",
      branch: typeof raw.branch === "string" && raw.branch.trim() ? raw.branch.trim() : "main",
      customBranchLocked: Boolean(raw.customBranchLocked),
      allowPublicRepo: Boolean(raw.allowPublicRepo),
      lastKnownPrivate: typeof raw.lastKnownPrivate === "boolean" ? raw.lastKnownPrivate : null,
      syncObsidianConfig: Boolean(raw.syncObsidianConfig),
      maxFileSizeMB,
      conflictMode,
      lastSyncedSha,
      localHashCache,
      uploadedBlobCache,
      recentOverwrites,
      conflictQueue,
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
