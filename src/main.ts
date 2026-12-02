import {
  Notice,
  Platform,
  Plugin,
  TFile,
  normalizePath,
   requestUrl,
  requireApiVersion
} from "obsidian";
import {
  createAsyncQueue,
  isProtectedPath,
  normalizeConfigDir,
  normalizeVaultPath,
  parseRepoSlug
} from "./crypto-git.ts";
import {
  DEFAULT_GITHUB_APP_CLIENT_ID,
  type DeviceFlowPollResult,
  type DeviceFlowStart,
  GitHubRelayClient,
  type HttpRequestOptions,
  type HttpResponseResult,
  type RepoAccessReport,
  type UserRepoSummary,
  VaultRelayError,
  assertAllowedGitHubUrl,
  fetchGitHubUser,
  listGitHubRepos,
  parseAppSlugInput,
  pollGitHubDeviceFlowToken,
  refreshGitHubDeviceToken,
  startGitHubDeviceFlow
} from "./github-api.ts";
import { PairDeviceModal, type PairModalHost, type PairModalMode } from "./pair-modal.ts";
import {
  type PairingPayload,
  decodePairingInput,
  validatePairingPayload
} from "./qr-svg.ts";
import { VaultRelaySettingTab } from "./settings.ts";
import {
  type HiddenFileStat,
  type LocalFileStat,
  type VaultStoragePort,
  countPendingLocalChanges,
  resolveConflictRecord,
  runThreeStepSync,
  undoOverwriteFromGitHub
} from "./sync-engine.ts";
import { SyncPulseModal, type SyncPulseModalHost } from "./sync-modal.ts";
import {
  type ConflictAction,
  type ConflictRecord,
  DEFAULT_VAULT_RELAY_DATA,
  type DeviceLocalConfig,
  type FirstSyncStrategy,
  type MassConflictStrategy,
  type OverwriteRecord,
  type SyncSnapshot,
  type VaultRelayData,
  createDefaultDeviceConfig,
  createIdleSnapshot,
  sanitizeDeviceConfig,
  sanitizeVaultRelayData
} from "./types.ts";

const DEVICE_STORAGE_KEY = "vault-relay:device-config-v1";
const FOCUS_RESUME_COOLDOWN_MS = 45_000;

function toExactArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

async function obsidianHttpTransport(req: HttpRequestOptions): Promise<HttpResponseResult> {
  assertAllowedGitHubUrl(req.url);
  const res = await requestUrl({
    url: req.url,
    method: req.method,
    headers: req.headers,
    body: req.body,
    throw: false
  });

  let parsedJson: unknown = null;
  if (res.text && res.text.trim().length > 0) {
    try {
      parsedJson = JSON.parse(res.text) as unknown;
    } catch {
      parsedJson = null;
    }
  }

  return {
    status: res.status,
    headers: res.headers || {},
    text: res.text || "",
    json: parsedJson
  };
}

export default class VaultRelayPlugin
  extends Plugin
  implements SyncPulseModalHost, PairModalHost
{
  dataState: VaultRelayData = { ...DEFAULT_VAULT_RELAY_DATA };
  deviceConfig: DeviceLocalConfig = createDefaultDeviceConfig(Platform.isMobile);

  private snapshot: SyncSnapshot = createIdleSnapshot();
  private modalListeners = new Set<() => void>();
  private activeModals = new Set<{ close: () => void }>();
  private settingTab: VaultRelaySettingTab | null = null;
  private statusBarPillEl: HTMLElement | null = null;
  private statusDotEl: HTMLElement | null = null;
  private statusTextEl: HTMLElement | null = null;
  private ribbonIconEl: HTMLElement | null = null;

  private readonly saveQueue = createAsyncQueue();
  private readonly mutatingPaths = new Set<string>();
  private syncBusy = false;
  private userEditedDuringSync = false;
  private pendingLocalChanges = 0;
  private lastAutoResumeAt = 0;
  private dirtyCountTimer: number | null = null;
  private autoPushTimer: number | null = null;

  async onload(): Promise<void> {
    await this.loadAllConfigs();

    this.ribbonIconEl = this.addRibbonIcon("refresh-cw", "Vault Relay", () => {
      this.openSyncPulseModal(true);
    });

    if (!Platform.isMobile) {
      const statusItem = this.addStatusBarItem();
      statusItem.addClass("plugin-vault-relay");
      const pill = statusItem.createDiv({
        cls: "vr-statusbar-pill",
        attr: {
          role: "button",
          tabindex: "0",
          "aria-label": "Vault Relay"
        }
      });
      this.statusDotEl = pill.createSpan({ cls: "vr-dot" });
      this.statusTextEl = pill.createSpan({ text: "Vault Relay" });
      this.statusBarPillEl = pill;

      this.registerDomEvent(pill, "click", () => this.openSyncPulseModal(false));
      this.registerDomEvent(pill, "keydown", (ev: KeyboardEvent) => {
        if (ev.key === "Enter" || ev.key === " ") {
          ev.preventDefault();
          this.openSyncPulseModal(false);
        }
      });
    }

    this.addCommand({
      id: "sync-now",
      name: "Sync now",
      callback: () => this.openSyncPulseModal(true)
    });

    this.addCommand({
      id: "open-sync-center",
      name: "Open status window",
      callback: () => this.openSyncPulseModal(false)
    });

    this.addCommand({
      id: "pair-device",
      name: "Pair another device (QR or code)",
      callback: () => this.openPairModal()
    });

    // Security Gate (Issue #1 & #5): Never apply deep-link credentials without PIN unlock (if encrypted) + explicit user confirmation!
    this.registerObsidianProtocolHandler("vault-relay-pair", (params) => {
      if (params.e) {
        this.openPairModal(
          "unlock",
          undefined,
          `obsidian://vault-relay-pair?e=${encodeURIComponent(String(params.e))}`
        );
        return;
      }
      if (!params.d) return;
      const decoded = decodePairingInput(String(params.d));
      const check = validatePairingPayload(decoded, this.dataState.repo);
      if (!check.ok) {
        new Notice(`Vault Relay: ${check.error}`);
        return;
      }
      this.openPairModal("confirm", check.normalized);
    });

    this.settingTab = new VaultRelaySettingTab(this.app, this);
    this.addSettingTab(this.settingTab);

    this.registerEvent(this.app.vault.on("create", (f) => this.onLocalVaultActivity(f.path)));
    this.registerEvent(this.app.vault.on("modify", (f) => this.onLocalVaultActivity(f.path)));
    this.registerEvent(this.app.vault.on("delete", (f) => this.onLocalVaultActivity(f.path)));
    this.registerEvent(
      this.app.vault.on("rename", (f, oldPath) => this.onLocalVaultActivity(f.path, oldPath))
    );

    this.registerDomEvent(activeDocument, "visibilitychange", () => {
      if (activeDocument.visibilityState === "visible") {
        this.maybeRunAutoResumeSync();
      }
    });
    this.registerDomEvent(window, "focus", () => {
      this.maybeRunAutoResumeSync();
    });

    this.app.workspace.onLayoutReady(() => {
      void this.onWorkspaceReady();
    });

    this.refreshStatusPill();
  }

  private async onWorkspaceReady(): Promise<void> {
    await this.refreshPendingCountQuietly();
    if (
      this.deviceConfig.triggerMode === "smart-auto" &&
      this.deviceConfig.autoPullOnOpen &&
      this.isConfigured() &&
      !this.isPublicRepoBlocked()
    ) {
      this.lastAutoResumeAt = Date.now();
      void this.executeSync({ silentBackground: true });
    }
  }

  onunload(): void {
    this.clearTimers();
    this.settingTab?.hide();
    for (const modal of [...this.activeModals]) {
      modal.close();
    }
    this.activeModals.clear();
    this.modalListeners.clear();
  }

  registerActiveModal(modal: { close: () => void }): () => void {
    this.activeModals.add(modal);
    return () => {
      this.activeModals.delete(modal);
    };
  }

  private clearTimers(): void {
    if (this.dirtyCountTimer !== null) {
      window.clearTimeout(this.dirtyCountTimer);
      this.dirtyCountTimer = null;
    }
    if (this.autoPushTimer !== null) {
      window.clearTimeout(this.autoPushTimer);
      this.autoPushTimer = null;
    }
  }

  reconfigureAutomationTimers(): void {
    if (this.deviceConfig.triggerMode !== "smart-auto" && this.autoPushTimer !== null) {
      window.clearTimeout(this.autoPushTimer);
      this.autoPushTimer = null;
    }
  }

  private maybeRunAutoResumeSync(): void {
    if (
      this.deviceConfig.triggerMode !== "smart-auto" ||
      !this.deviceConfig.autoPullOnOpen ||
      !this.isConfigured() ||
      this.isPublicRepoBlocked() ||
      this.syncBusy ||
      this.snapshot.running
    ) {
      return;
    }
    const now = Date.now();
    if (now - this.lastAutoResumeAt < FOCUS_RESUME_COOLDOWN_MS) return;
    this.lastAutoResumeAt = now;
    void this.executeSync({ silentBackground: true });
  }

  private isPathSuppressed(rawPath?: string): boolean {
    if (!rawPath) return false;
    const norm = normalizeVaultPath(rawPath);
    return norm !== null && this.mutatingPaths.has(norm);
  }

  private async withMutatingPath<T>(rawPath: string, fn: () => Promise<T>): Promise<T> {
    const norm = normalizeVaultPath(rawPath);
    if (norm) this.mutatingPaths.add(norm);
    try {
      return await fn();
    } finally {
      if (norm) this.mutatingPaths.delete(norm);
    }
  }

  private onLocalVaultActivity(changedPath?: string, oldPath?: string): void {
    if (this.isPathSuppressed(changedPath) || this.isPathSuppressed(oldPath)) {
      return;
    }

    if (this.syncBusy) {
      this.userEditedDuringSync = true;
      return;
    }

    this.schedulePostEditTimers();
  }

  private schedulePostEditTimers(): void {
    if (this.dirtyCountTimer !== null) window.clearTimeout(this.dirtyCountTimer);
    this.dirtyCountTimer = window.setTimeout(() => {
      void this.refreshPendingCountQuietly();
    }, 1200);

    if (
      this.deviceConfig.triggerMode === "smart-auto" &&
      this.isConfigured() &&
      !this.isPublicRepoBlocked()
    ) {
      if (this.autoPushTimer !== null) window.clearTimeout(this.autoPushTimer);
      const waitMs = Math.max(10, this.deviceConfig.autoPushIdleSec) * 1000;
      this.autoPushTimer = window.setTimeout(() => {
        if (!this.syncBusy && !this.snapshot.running) {
          void this.executeSync({ silentBackground: true });
        }
      }, waitMs);
    }
  }

  private getFallbackStorageKey(): string {
    return `${DEVICE_STORAGE_KEY}:${this.app.vault.getName()}`;
  }

  private readRawDeviceStorage(): unknown {
    if (requireApiVersion("1.8.7")) {
      return this.app.loadLocalStorage(DEVICE_STORAGE_KEY) as unknown;
    }
    try {
      const rawText = window.localStorage.getItem(this.getFallbackStorageKey());
      return rawText ? (JSON.parse(rawText) as unknown) : null;
    } catch {
      return null;
    }
  }

  private writeRawDeviceStorage(value: DeviceLocalConfig): void {
    if (requireApiVersion("1.8.7")) {
      this.app.saveLocalStorage(DEVICE_STORAGE_KEY, value);
      return;
    }
    try {
      window.localStorage.setItem(this.getFallbackStorageKey(), JSON.stringify(value));
    } catch {
      // Storage unavailable
    }
  }

  private async loadAllConfigs(): Promise<void> {
    const rawVault: unknown = await this.loadData();
    const { data, hadLegacyFields } = sanitizeVaultRelayData(rawVault);
    this.dataState = data;

    if (hadLegacyFields) {
      await this.persistVaultData();
    }

    this.deviceConfig = sanitizeDeviceConfig(this.readRawDeviceStorage(), Platform.isMobile);
  }

  async persistVaultData(): Promise<void> {
    await this.saveQueue(() => this.saveData(this.dataState));
  }

  saveDeviceConfig(): void {
    this.writeRawDeviceStorage(this.deviceConfig);
  }

  async resetSyncBaselineCache(): Promise<void> {
    this.dataState.lastSyncedSha = {};
    this.dataState.localHashCache = {};
    this.dataState.uploadedBlobCache = {};
    this.dataState.recentOverwrites = [];
    this.dataState.conflictQueue = [];
    await this.persistVaultData();
    await this.refreshPendingCountQuietly();
    new Notice("Sync index rebuilt.");
  }

  // ─── GitHub App Device Flow & Repo Selection ───

  hasEffectiveClientId(): boolean {
    return Boolean((this.deviceConfig.oauthClientId || DEFAULT_GITHUB_APP_CLIENT_ID).trim());
  }

  saveClientIdFromOnboarding(clientId: string, appSlug?: string): void {
    this.deviceConfig.oauthClientId = clientId.trim();
    const cleanedSlug = parseAppSlugInput(appSlug || "");
    if (cleanedSlug) {
      this.deviceConfig.githubAppSlug = cleanedSlug;
    }
    this.saveDeviceConfig();
  }

  async saveManualTokenFromOnboarding(pat: string): Promise<void> {
    const clean = pat.trim();
    this.deviceConfig.authMethod = "manual-pat";
    this.deviceConfig.pat = clean;
    this.deviceConfig.refreshToken = "";
    this.deviceConfig.tokenExpiresAt = null;
    try {
      this.deviceConfig.githubUserLogin = await fetchGitHubUser(clean, obsidianHttpTransport);
    } catch {
      this.deviceConfig.githubUserLogin = "";
    }
    this.saveDeviceConfig();
    this.refreshStatusPill();
    this.notifyModalListeners();
  }

  private async ensureFreshAccessToken(force = false): Promise<string | null> {
    const { oauthClientId, refreshToken, tokenExpiresAt } = this.deviceConfig;
    const effectiveId = (oauthClientId || DEFAULT_GITHUB_APP_CLIENT_ID).trim();
    if (!effectiveId || !refreshToken.trim()) {
      return null;
    }
    const expiringSoon =
      typeof tokenExpiresAt === "number" && Date.now() + 5 * 60_000 >= tokenExpiresAt;
    if (!force && !expiringSoon) {
      return this.deviceConfig.pat;
    }

    const refreshed = await refreshGitHubDeviceToken(
      effectiveId,
      refreshToken,
      obsidianHttpTransport
    );
    this.deviceConfig.pat = refreshed.accessToken;
    this.deviceConfig.refreshToken = refreshed.refreshToken;
    this.deviceConfig.tokenExpiresAt =
      refreshed.expiresIn !== null ? Date.now() + refreshed.expiresIn * 1000 : null;
    this.saveDeviceConfig();
    return refreshed.accessToken;
  }

  async beginDeviceFlow(): Promise<DeviceFlowStart> {
    return startGitHubDeviceFlow(this.deviceConfig.oauthClientId, obsidianHttpTransport);
  }

  async pollDeviceFlowStep(deviceCode: string): Promise<DeviceFlowPollResult> {
    const res = await pollGitHubDeviceFlowToken(
      this.deviceConfig.oauthClientId,
      deviceCode,
      obsidianHttpTransport
    );
    if (res.status === "authorized") {
      this.deviceConfig.authMethod = "oauth-device";
      this.deviceConfig.pat = res.accessToken;
      this.deviceConfig.refreshToken = res.refreshToken || "";
      this.deviceConfig.tokenExpiresAt =
        typeof res.expiresIn === "number" ? Date.now() + res.expiresIn * 1000 : null;
      try {
        this.deviceConfig.githubUserLogin = await fetchGitHubUser(
          res.accessToken,
          obsidianHttpTransport
        );
      } catch {
        this.deviceConfig.githubUserLogin = "GitHub";
      }
      this.saveDeviceConfig();
      this.refreshStatusPill();
      this.notifyModalListeners();
    }
    return res;
  }

  async fetchAccessibleRepos(): Promise<UserRepoSummary[]> {
    try {
      await this.ensureFreshAccessToken(false);
    } catch {
      // Fallback to live request error handling below
    }

    const captureSlug = (slug: string) => {
      const cleaned = parseAppSlugInput(slug);
      if (cleaned && this.deviceConfig.githubAppSlug !== cleaned) {
        this.deviceConfig.githubAppSlug = cleaned;
        this.saveDeviceConfig();
      }
    };

    try {
      return await listGitHubRepos(this.deviceConfig.pat, obsidianHttpTransport, captureSlug);
    } catch (err) {
      if (
        err instanceof VaultRelayError &&
        err.status === 401 &&
        this.deviceConfig.refreshToken.trim()
      ) {
        const nextToken = await this.ensureFreshAccessToken(true);
        if (nextToken) {
          return listGitHubRepos(nextToken, obsidianHttpTransport, captureSlug);
        }
      }
      throw err;
    }
  }

  async selectRepository(
    nextRepo: string,
    knownDefaultBranch?: string,
    knownPrivate?: boolean
  ): Promise<void> {
    if (this.dataState.repo && nextRepo && nextRepo !== this.dataState.repo) {
      this.dataState.lastSyncedSha = {};
      this.dataState.uploadedBlobCache = {};
      this.dataState.recentOverwrites = [];
      this.dataState.conflictQueue = [];
      this.dataState.lastKnownPrivate = null;
    }
    this.dataState.repo = nextRepo;
    if (knownDefaultBranch && !this.dataState.customBranchLocked) {
      this.dataState.branch = knownDefaultBranch;
    }
    if (knownPrivate !== undefined) {
      this.dataState.lastKnownPrivate = knownPrivate;
    }
    await this.persistVaultData();
    this.refreshStatusPill();
    this.notifyModalListeners();
  }

  // ─── PairModalHost ───

  openPairModal(
    mode?: PairModalMode,
    incomingPayload?: PairingPayload,
    encryptedRawUri?: string
  ): void {
    new PairDeviceModal(this.app, this, mode, incomingPayload, encryptedRawUri).open();
  }

  openPairReceiveModal(): void {
    this.openPairModal("receive");
  }

  canExportPairing(): boolean {
    return this.isConfigured();
  }

  getExistingRepo(): string {
    return this.dataState.repo;
  }

  buildPairingPayload(): PairingPayload {
    return {
      repo: this.dataState.repo,
      branch: this.dataState.branch,
      customBranchLocked: this.dataState.customBranchLocked,
      authMethod: this.deviceConfig.authMethod,
      oauthClientId: this.deviceConfig.oauthClientId || DEFAULT_GITHUB_APP_CLIENT_ID,
      githubAppSlug: this.deviceConfig.githubAppSlug,
      pat: this.deviceConfig.pat,
      refreshToken: this.deviceConfig.refreshToken || undefined,
      tokenExpiresAt: this.deviceConfig.tokenExpiresAt
    };
  }

  async applyPairingPayload(payload: PairingPayload): Promise<void> {
    const check = validatePairingPayload(payload, this.dataState.repo);
    if (!check.ok) {
      throw new VaultRelayError("not-found", check.error);
    }
    const { normalized, replacesExistingRepo } = check;
    if (replacesExistingRepo) {
      this.dataState.lastSyncedSha = {};
      this.dataState.uploadedBlobCache = {};
      this.dataState.recentOverwrites = [];
      this.dataState.conflictQueue = [];
      this.dataState.lastKnownPrivate = null;
    }
    this.dataState.repo = normalized.repo;
    this.dataState.branch = normalized.branch;
    this.dataState.customBranchLocked = normalized.customBranchLocked;
    await this.persistVaultData();

    this.deviceConfig.authMethod = normalized.authMethod;
    if (normalized.oauthClientId) {
      this.deviceConfig.oauthClientId = normalized.oauthClientId;
    }
    if (normalized.githubAppSlug) {
      this.deviceConfig.githubAppSlug = parseAppSlugInput(normalized.githubAppSlug);
    }
    this.deviceConfig.pat = normalized.pat;
    this.deviceConfig.refreshToken = normalized.refreshToken || "";
    this.deviceConfig.tokenExpiresAt = normalized.tokenExpiresAt ?? null;
    this.saveDeviceConfig();

    try {
      const report = await this.verifyConnection();
      new Notice(`Vault Relay: Paired with '${report.fullName}' (${this.dataState.branch}).`);
    } catch {
      new Notice(`Vault Relay: Paired credentials saved for '${this.dataState.repo}'.`);
    }
    this.refreshStatusPill();
    this.notifyModalListeners();
  }

  // ─── SyncPulseModalHost ───

  getRepoLabel(): string {
    return this.dataState.repo || "owner/repo";
  }

  getBranchLabel(): string {
    return this.dataState.branch || "main";
  }

  isCustomBranchLocked(): boolean {
    return this.dataState.customBranchLocked;
  }

  isPublicRepoBlocked(): boolean {
    return this.dataState.lastKnownPrivate === false && !this.dataState.allowPublicRepo;
  }

  getDeviceConfig(): DeviceLocalConfig {
    return this.deviceConfig;
  }

  getSnapshot(): SyncSnapshot {
    return this.snapshot;
  }

  getRecentOverwrites(): OverwriteRecord[] {
    return this.dataState.recentOverwrites;
  }

  getConflictQueue(): ConflictRecord[] {
    return this.dataState.conflictQueue;
  }

  hasToken(): boolean {
    return this.deviceConfig.pat.trim().length > 0;
  }

  isConfigured(): boolean {
    return Boolean(parseRepoSlug(this.dataState.repo) && this.hasToken());
  }

  openPluginSettings(): void {
    const settingApi = (this.app as unknown as { setting?: { open(): void; openTabById(id: string): void } }).setting;
    if (settingApi) {
      settingApi.open();
      settingApi.openTabById(this.manifest.id);
    }
  }

  subscribeModal(listener: () => void): () => void {
    this.modalListeners.add(listener);
    return () => {
      this.modalListeners.delete(listener);
    };
  }

  private notifyModalListeners(): void {
    for (const fn of this.modalListeners) {
      fn();
    }
  }

  openSyncPulseModal(autoStart: boolean): void {
    new SyncPulseModal(this.app, this, autoStart).open();
  }

  async triggerSyncFromModal(
    firstSyncStrategy?: FirstSyncStrategy,
    massConflictStrategy?: MassConflictStrategy
  ): Promise<void> {
    await this.executeSync({ silentBackground: false, firstSyncStrategy, massConflictStrategy });
  }

  async handleResolveConflict(conflictId: string, action: ConflictAction): Promise<void> {
    if (action === "dismiss") {
      this.dataState.conflictQueue = this.dataState.conflictQueue.filter((c) => c.id !== conflictId);
      this.snapshot.conflicts = this.snapshot.conflicts.filter((c) => c.id !== conflictId);
      await this.persistVaultData();
      this.refreshStatusPill();
      this.notifyModalListeners();
      return;
    }

    if (this.syncBusy || this.snapshot.running) {
      new Notice("Vault Relay: Wait for the current sync to finish before resolving conflicts.");
      return;
    }

    this.syncBusy = true;
    this.snapshot = { ...this.snapshot, running: true, statusLine: "Resolving conflict..." };
    this.refreshStatusPill();
    this.notifyModalListeners();

    try {
      const result = await resolveConflictRecord({
        conflictId,
        action,
        data: this.dataState,
        device: this.deviceConfig,
        vault: this.createVaultPort(),
        client: this.buildGitHubClient(),
        saveData: () => this.persistVaultData()
      });
      if (result) {
        this.snapshot.conflicts = this.snapshot.conflicts.filter((c) => c.id !== conflictId);
        if (result.createdPath) {
          new Notice(`Saved both copies: '${result.createdPath}'.`);
        } else {
          new Notice(`Resolved '${result.record.path}'.`);
        }
      }
    } catch (err) {
      new Notice(`Conflict action failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      this.syncBusy = false;
      this.snapshot = {
        ...this.snapshot,
        running: false,
        statusLine: this.dataState.lastSyncSummary
      };
      await this.refreshPendingCountQuietly();
      this.refreshStatusPill();
      this.notifyModalListeners();
      if (this.userEditedDuringSync) {
        this.userEditedDuringSync = false;
        this.schedulePostEditTimers();
      }
    }
  }

  async handleBulkResolveConflicts(action: ConflictAction): Promise<void> {
    const ids = this.dataState.conflictQueue
      .filter((c) => c.status !== "auto-merged")
      .map((c) => c.id);
    if (ids.length === 0) return;

    if (this.syncBusy || this.snapshot.running) {
      new Notice("Vault Relay: Wait for the current sync to finish before resolving conflicts.");
      return;
    }

    this.syncBusy = true;
    this.snapshot = {
      ...this.snapshot,
      running: true,
      statusLine: `Resolving ${ids.length} conflicts...`
    };
    this.refreshStatusPill();
    this.notifyModalListeners();

    let doneCount = 0;
    try {
      const vaultPort = this.createVaultPort();
      const client = this.buildGitHubClient();
      for (const id of ids) {
        const res = await resolveConflictRecord({
          conflictId: id,
          action,
          data: this.dataState,
          device: this.deviceConfig,
          vault: vaultPort,
          client,
          saveData: () => this.persistVaultData()
        });
        if (res) {
          doneCount++;
          this.snapshot.conflicts = this.snapshot.conflicts.filter((c) => c.id !== id);
        }
      }
      if (doneCount > 0) {
        new Notice(`Resolved ${doneCount} conflict${doneCount > 1 ? "s" : ""}.`);
      }
    } catch (err) {
      new Notice(`Bulk conflict action stopped: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      this.syncBusy = false;
      this.snapshot = {
        ...this.snapshot,
        running: false,
        statusLine: this.dataState.lastSyncSummary
      };
      await this.refreshPendingCountQuietly();
      this.refreshStatusPill();
      this.notifyModalListeners();
      if (this.userEditedDuringSync) {
        this.userEditedDuringSync = false;
        this.schedulePostEditTimers();
      }
    }
  }

  async handleUndoOverwrite(overwriteId: string): Promise<void> {
    if (this.syncBusy || this.snapshot.running) {
      new Notice("Vault Relay: Wait for the current sync to finish before restoring.");
      return;
    }
    this.syncBusy = true;
    this.snapshot = { ...this.snapshot, running: true, statusLine: "Restoring note..." };
    this.refreshStatusPill();
    this.notifyModalListeners();

    try {
      const restored = await undoOverwriteFromGitHub({
        overwriteId,
        data: this.dataState,
        device: this.deviceConfig,
        vault: this.createVaultPort(),
        client: this.buildGitHubClient(),
        saveData: () => this.persistVaultData()
      });
      if (restored) {
        this.snapshot.overwrites = this.snapshot.overwrites.filter((o) => o.id !== overwriteId);
        new Notice(`Restored '${restored.path}'.`);
      }
    } catch (err) {
      new Notice(`Restore failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      this.syncBusy = false;
      this.snapshot = {
        ...this.snapshot,
        running: false,
        statusLine: this.dataState.lastSyncSummary
      };
      await this.refreshPendingCountQuietly();
      this.refreshStatusPill();
      this.notifyModalListeners();
      if (this.userEditedDuringSync) {
        this.userEditedDuringSync = false;
        this.schedulePostEditTimers();
      }
    }
  }

  async dismissOverwrite(overwriteId: string): Promise<void> {
    this.dataState.recentOverwrites = this.dataState.recentOverwrites.filter((o) => o.id !== overwriteId);
    this.snapshot.overwrites = this.snapshot.overwrites.filter((o) => o.id !== overwriteId);
    await this.persistVaultData();
    this.refreshStatusPill();
    this.notifyModalListeners();
  }

  openCommitOnGitHub(commitSha: string): void {
    try {
      const url = this.buildGitHubClient().buildCommitUrl(commitSha);
      window.open(url, "_blank");
    } catch {
      // Ignore if unconfigured
    }
  }

  private buildGitHubClient(): GitHubRelayClient {
    const parsed = parseRepoSlug(this.dataState.repo);
    if (!parsed) {
      throw new VaultRelayError("not-found", "Choose a repository first");
    }
    if (!this.hasToken()) {
      throw new VaultRelayError("auth", "Sign in with GitHub first");
    }
    return new GitHubRelayClient({
      owner: parsed.owner,
      repo: parsed.repo,
      branch: this.dataState.branch || "main",
      customBranchLocked: this.dataState.customBranchLocked,
      allowPublicRepo: this.dataState.allowPublicRepo,
      pat: this.deviceConfig.pat,
      transport: obsidianHttpTransport,
      onAuthRefresh: async () => {
        try {
          return await this.ensureFreshAccessToken(true);
        } catch {
          return null;
        }
      }
    });
  }

  async verifyConnection(): Promise<RepoAccessReport> {
    try {
      await this.ensureFreshAccessToken(false);
    } catch {
      // Handled on request
    }
    const report = await this.buildGitHubClient().verifyRepoAccess();
    this.dataState.lastKnownPrivate = report.isPrivate;
    if (!this.dataState.customBranchLocked && report.defaultBranch) {
      this.dataState.branch = report.defaultBranch;
    }
    await this.persistVaultData();
    this.refreshStatusPill();

    if (!report.isPrivate && !this.dataState.allowPublicRepo) {
      throw new VaultRelayError(
        "public-repo-blocked",
        `'${report.fullName}' is a public repository — blocked to protect your private notes.`
      );
    }
    return report;
  }

  async executeSync(opts: {
    silentBackground: boolean;
    firstSyncStrategy?: FirstSyncStrategy;
    massConflictStrategy?: MassConflictStrategy;
  }): Promise<void> {
    if (this.syncBusy || this.snapshot.running) return;
    if (!this.isConfigured()) {
      if (!opts.silentBackground) {
        this.openSyncPulseModal(false);
      }
      return;
    }

    if (this.autoPushTimer !== null) {
      window.clearTimeout(this.autoPushTimer);
      this.autoPushTimer = null;
    }

    this.syncBusy = true;
    this.userEditedDuringSync = false;

    try {
      try {
        await this.ensureFreshAccessToken(false);
      } catch {
        // Handled reactively during client request if needed
      }

      const client = this.buildGitHubClient();
      const vaultPort = this.createVaultPort();

      const finalSnap = await runThreeStepSync({
        data: this.dataState,
        device: this.deviceConfig,
        vault: vaultPort,
        client,
        configDir: this.app.vault.configDir,
        saveData: () => this.persistVaultData(),
        firstSyncStrategy: opts.firstSyncStrategy,
        massConflictStrategy: opts.massConflictStrategy,
        onProgress: (nextSnap) => {
          this.snapshot = nextSnap;
          this.refreshStatusPill();
          this.notifyModalListeners();
        }
      });

      this.snapshot = finalSnap;
      await this.refreshPendingCountQuietly();

      if (opts.silentBackground) {
        const actionableCount = finalSnap.conflicts.filter((c) => c.status !== "auto-merged").length;
        if (actionableCount > 0) {
          new Notice(
            `Vault Relay: ${actionableCount} conflict${actionableCount > 1 ? "s" : ""} backed up — open Vault Relay to choose if needed.`
          );
        } else if (finalSnap.overwrites.length > 0) {
          new Notice(
            `Vault Relay: Replaced ${finalSnap.overwrites.length} cloud note(s) — open Vault Relay to restore if needed.`
          );
        } else if (finalSnap.changes.length > 0) {
          new Notice(`Vault Relay: ${this.dataState.lastSyncSummary}`);
        }
      }
    } catch (err) {
      const isOffline = err instanceof VaultRelayError && err.kind === "offline";
      const isFirstGate = err instanceof VaultRelayError && err.kind === "first-sync-gate";
      const isMassGate = err instanceof VaultRelayError && err.kind === "mass-conflict-gate";
      if (isFirstGate) {
        if (opts.silentBackground) {
          new Notice(
            "Vault Relay: Open Vault Relay once to choose cloud vs this device for your first sync."
          );
        }
      } else if (isMassGate) {
        if (opts.silentBackground) {
          new Notice(
            "Vault Relay: Multiple notes changed on another device — open Vault Relay to choose how to resolve."
          );
        }
      } else if (!opts.silentBackground && !this.modalListeners.size) {
        new Notice(`Vault Relay: ${err instanceof Error ? err.message : String(err)}`);
      } else if (opts.silentBackground && !isOffline) {
        new Notice(`Vault Relay: ${err instanceof Error ? err.message : String(err)}`);
      }
    } finally {
      this.syncBusy = false;
      this.refreshStatusPill();
      this.notifyModalListeners();
      if (this.userEditedDuringSync) {
        this.userEditedDuringSync = false;
        this.schedulePostEditTimers();
      }
    }
  }

  async refreshPendingCountQuietly(): Promise<number> {
    try {
      this.pendingLocalChanges = await countPendingLocalChanges(
        this.dataState,
        this.createVaultPort(),
        this.app.vault.configDir
      );
    } catch {
      // Ignore transient rename error
    }
    this.refreshStatusPill();
    return this.pendingLocalChanges;
  }

  refreshStatusPill(): void {
    const actionableConflicts = this.dataState.conflictQueue.filter((c) => c.status !== "auto-merged");
    const conflictPaths = new Set(actionableConflicts.map((c) => c.path));
    const legacyOwCount = this.dataState.recentOverwrites.filter((o) => !conflictPaths.has(o.path)).length;
    const totalConflictBadge = actionableConflicts.length + legacyOwCount;
    const pubBlocked = this.isPublicRepoBlocked();

    if (this.ribbonIconEl) {
      const tip = !this.isConfigured()
        ? "Vault Relay: Click to sign in & set up"
        : pubBlocked
          ? "Vault Relay: Public repo blocked"
          : this.snapshot.running
            ? "Vault Relay: Syncing..."
            : totalConflictBadge > 0
              ? `Vault Relay: ${totalConflictBadge} conflict${totalConflictBadge > 1 ? "s" : ""}`
              : this.pendingLocalChanges > 0
                ? `Vault Relay: ${this.pendingLocalChanges} unsaved`
                : "Vault Relay: All notes synced";
      this.ribbonIconEl.setAttribute("aria-label", tip);
    }

    if (!this.statusBarPillEl || !this.statusDotEl || !this.statusTextEl) return;

    this.statusDotEl.className = "vr-dot";
    if (!this.isConfigured()) {
      this.statusDotEl.addClass("is-dirty");
      this.statusTextEl.setText("Vault Relay • Sign in");
      return;
    }

    if (pubBlocked) {
      this.statusDotEl.addClass("is-error");
      this.statusTextEl.setText("Vault Relay • Public blocked");
      return;
    }

    if (this.snapshot.running) {
      this.statusDotEl.addClass("is-running");
      this.statusTextEl.setText("Vault Relay • Syncing");
      return;
    }

    if (totalConflictBadge > 0) {
      this.statusDotEl.addClass("is-dirty");
      this.statusTextEl.setText(
        `Vault Relay • ⚠ ${totalConflictBadge} conflict${totalConflictBadge > 1 ? "s" : ""}`
      );
      return;
    }

    if (this.pendingLocalChanges > 0) {
      this.statusDotEl.addClass("is-dirty");
      this.statusTextEl.setText(`Vault Relay • ↑${this.pendingLocalChanges}`);
      return;
    }

    this.statusTextEl.setText("Vault Relay");
  }

  private createVaultPort(): VaultStoragePort {
    const { vault, fileManager } = this.app;
    const adapter = vault.adapter;
    const cfgDir = normalizeConfigDir(vault.configDir);
    const cfgDirLower = cfgDir.toLowerCase();

    const isConfigDirPath = (p: string): boolean => {
      const norm = normalizeVaultPath(p);
      if (!norm) return false;
      const lower = norm.toLowerCase();
      return lower === cfgDirLower || lower.startsWith(`${cfgDirLower}/`);
    };

    const ensureHiddenParentFolders = async (filePath: string): Promise<void> => {
      const norm = normalizePath(filePath);
      const parts = norm.split("/");
      if (parts.length <= 1) return;
      let current = "";
      for (let i = 0; i < parts.length - 1; i++) {
        current = current ? `${current}/${parts[i]}` : parts[i];
        if (!(await adapter.exists(current))) {
          await adapter.mkdir(current);
        }
      }
    };

    const ensureParentFolders = async (filePath: string): Promise<void> => {
      const norm = normalizePath(filePath);
      const parts = norm.split("/");
      if (parts.length <= 1) return;

      let current = "";
      for (let i = 0; i < parts.length - 1; i++) {
        current = current ? `${current}/${parts[i]}` : parts[i];
        if (isConfigDirPath(current)) {
          if (!(await adapter.exists(current))) {
            await adapter.mkdir(current);
          }
        } else if (!vault.getAbstractFileByPath(current) && !(await adapter.exists(current))) {
          try {
            await vault.createFolder(current);
          } catch {
            // Concurrent folder create
          }
        }
      }
    };

    const listConfigDirFiles = async (dir: string, acc: LocalFileStat[]): Promise<void> => {
      if (!(await adapter.exists(dir))) return;
      const listed = await adapter.list(dir);
      for (const filePath of listed.files) {
        if (isProtectedPath(filePath, true, cfgDir)) {
          continue;
        }
        const st = await adapter.stat(filePath);
        if (st && st.type === "file") {
          acc.push({ path: filePath, mtime: st.mtime, size: st.size });
        }
      }
      for (const subFolder of listed.folders) {
        const lower = subFolder.toLowerCase();
        if (
          lower === `${cfgDirLower}/cache` ||
          lower === `${cfgDirLower}/plugins/vault-relay`
        ) {
          continue;
        }
        await listConfigDirFiles(subFolder, acc);
      }
    };

    return {
      listFiles: async (includeObsidianConfig: boolean): Promise<LocalFileStat[]> => {
        const out: LocalFileStat[] = vault.getFiles().map((f) => ({
          path: f.path,
          mtime: f.stat.mtime,
          size: f.stat.size
        }));
        if (includeObsidianConfig) {
          await listConfigDirFiles(cfgDir, out);
        }
        return out;
      },

      readBinary: async (path: string): Promise<Uint8Array> => {
        const norm = normalizePath(path);
        if (isConfigDirPath(norm)) {
          return new Uint8Array(await adapter.readBinary(norm));
        }
        const af = vault.getAbstractFileByPath(norm);
        if (af instanceof TFile) {
          return new Uint8Array(await vault.readBinary(af));
        }
        return new Uint8Array(await adapter.readBinary(norm));
      },

      writeBinary: async (path: string, bytes: Uint8Array): Promise<LocalFileStat> => {
        const norm = normalizePath(path);
        return this.withMutatingPath(norm, async () => {
          await ensureParentFolders(norm);
          const exactBuf = toExactArrayBuffer(bytes);

          if (isConfigDirPath(norm)) {
            await adapter.writeBinary(norm, exactBuf);
            const st = await adapter.stat(norm);
            return {
              path: norm,
              mtime: st?.mtime ?? Date.now(),
              size: st?.size ?? bytes.byteLength
            };
          }

          const existing = vault.getAbstractFileByPath(norm);
          if (existing instanceof TFile) {
            await vault.modifyBinary(existing, exactBuf);
            return {
              path: existing.path,
              mtime: existing.stat.mtime,
              size: existing.stat.size
            };
          }

          if (await adapter.exists(norm)) {
            await adapter.writeBinary(norm, exactBuf);
            const st = await adapter.stat(norm);
            return {
              path: norm,
              mtime: st?.mtime ?? Date.now(),
              size: st?.size ?? bytes.byteLength
            };
          }

          const created = await vault.createBinary(norm, exactBuf);
          return {
            path: created.path,
            mtime: created.stat.mtime,
            size: created.stat.size
          };
        });
      },

      trashFile: async (path: string): Promise<void> => {
        const norm = normalizePath(path);
        await this.withMutatingPath(norm, async () => {
          if (isConfigDirPath(norm)) {
            if (await adapter.exists(norm)) {
              await adapter.remove(norm);
            }
            return;
          }
          const existing = vault.getAbstractFileByPath(norm);
          if (existing instanceof TFile && requireApiVersion("1.6.6")) {
            await fileManager.trashFile(existing);
          } else if (await adapter.exists(norm)) {
            await adapter.remove(norm);
          }
        });
      },

      readHidden: async (path: string): Promise<Uint8Array | null> => {
        const norm = normalizePath(path);
        if (!(await adapter.exists(norm))) return null;
        return new Uint8Array(await adapter.readBinary(norm));
      },

      writeHidden: async (path: string, bytes: Uint8Array): Promise<void> => {
        const norm = normalizePath(path);
        await ensureHiddenParentFolders(norm);
        await adapter.writeBinary(norm, toExactArrayBuffer(bytes));
      },

      deleteHidden: async (path: string): Promise<void> => {
        const norm = normalizePath(path);
        if (await adapter.exists(norm)) {
          await adapter.remove(norm);
        }
      },

      listHidden: async (dir: string): Promise<HiddenFileStat[]> => {
        const normDir = normalizePath(dir);
        if (!(await adapter.exists(normDir))) return [];
        const listed = await adapter.list(normDir);
        const out: HiddenFileStat[] = [];
        for (const filePath of listed.files) {
          const st = await adapter.stat(filePath);
          if (st && st.type === "file") {
            out.push({ path: filePath, mtime: st.mtime, size: st.size });
          }
        }
        return out;
      }
    };
  }
}
