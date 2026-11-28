import { Notice, Platform, Plugin, TFile, normalizePath, requestUrl } from "obsidian";
import { normalizeVaultPath, parseRepoSlug } from "./crypto-git.ts";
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
  fetchGitHubUser,
  listGitHubRepos,
  parseAppSlugInput,
  pollGitHubDeviceFlowToken,
  refreshGitHubDeviceToken,
  startGitHubDeviceFlow
} from "./github-api.ts";
import { PairDeviceModal, type PairModalHost } from "./pair-modal.ts";
import { type PairingPayload, decodePairingInput } from "./qr-svg.ts";
import { VaultRelaySettingTab } from "./settings.ts";
import {
  type LocalFileStat,
  type VaultStoragePort,
  countPendingLocalChanges,
  runThreeStepSync,
  undoOverwriteFromGitHub
} from "./sync-engine.ts";
import { SyncPulseModal, type SyncPulseModalHost } from "./sync-modal.ts";
import {
  DEFAULT_VAULT_RELAY_DATA,
  type DeviceLocalConfig,
  type FirstSyncStrategy,
  type OverwriteRecord,
  type SyncSnapshot,
  type VaultRelayData,
  createDefaultDeviceConfig,
  createIdleSnapshot
} from "./types.ts";

const DEVICE_STORAGE_KEY = "vault-relay:device-config-v1";
const FOCUS_RESUME_COOLDOWN_MS = 45_000;

function toExactArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

async function obsidianHttpTransport(req: HttpRequestOptions): Promise<HttpResponseResult> {
  const res = await requestUrl({
    url: req.url,
    method: req.method,
    headers: req.headers,
    body: req.body,
    throw: false
  });

  let parsedJson: any = null;
  if (res.text && res.text.trim().length > 0) {
    try {
      parsedJson = JSON.parse(res.text);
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
  private statusBarPillEl: HTMLElement | null = null;
  private statusDotEl: HTMLElement | null = null;
  private statusTextEl: HTMLElement | null = null;
  private ribbonIconEl: HTMLElement | null = null;

  private pendingLocalChanges = 0;
  private isMutatingDisk = false;
  private lastAutoResumeAt = 0;
  private dirtyCountTimer: ReturnType<typeof setTimeout> | null = null;
  private autoPushTimer: ReturnType<typeof setTimeout> | null = null;

  async onload(): Promise<void> {
    await this.loadAllConfigs();

    this.ribbonIconEl = this.addRibbonIcon("refresh-cw", "Vault Relay: Sync", () => {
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

      pill.addEventListener("click", () => this.openSyncPulseModal(false));
      pill.addEventListener("keydown", (ev) => {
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
      name: "Pair another device (QR / Code)",
      callback: () => this.openPairModal()
    });

    this.registerObsidianProtocolHandler("vault-relay-pair", async (params) => {
      if (!params.d) return;
      const decoded = decodePairingInput(String(params.d));
      if (!decoded) {
        new Notice("Vault Relay: Invalid pairing QR link.");
        return;
      }
      await this.applyPairingPayload(decoded);
    });

    this.addSettingTab(new VaultRelaySettingTab(this.app, this));

    this.registerEvent(this.app.vault.on("create", () => this.onLocalVaultActivity()));
    this.registerEvent(this.app.vault.on("modify", () => this.onLocalVaultActivity()));
    this.registerEvent(this.app.vault.on("delete", () => this.onLocalVaultActivity()));
    this.registerEvent(this.app.vault.on("rename", () => this.onLocalVaultActivity()));

    this.registerDomEvent(document, "visibilitychange", () => {
      if (document.visibilityState === "visible") {
        this.maybeRunAutoResumeSync();
      }
    });
    this.registerDomEvent(window, "focus", () => {
      this.maybeRunAutoResumeSync();
    });

    this.app.workspace.onLayoutReady(async () => {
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
    });

    this.refreshStatusPill();
  }

  onunload(): void {
    this.clearTimers();
    this.modalListeners.clear();
  }

  private clearTimers(): void {
    if (this.dirtyCountTimer !== null) {
      clearTimeout(this.dirtyCountTimer);
      this.dirtyCountTimer = null;
    }
    if (this.autoPushTimer !== null) {
      clearTimeout(this.autoPushTimer);
      this.autoPushTimer = null;
    }
  }

  reconfigureAutomationTimers(): void {
    if (this.deviceConfig.triggerMode !== "smart-auto" && this.autoPushTimer !== null) {
      clearTimeout(this.autoPushTimer);
      this.autoPushTimer = null;
    }
  }

  private maybeRunAutoResumeSync(): void {
    if (
      this.deviceConfig.triggerMode !== "smart-auto" ||
      !this.deviceConfig.autoPullOnOpen ||
      !this.isConfigured() ||
      this.isPublicRepoBlocked() ||
      this.snapshot.running
    ) {
      return;
    }
    const now = Date.now();
    if (now - this.lastAutoResumeAt < FOCUS_RESUME_COOLDOWN_MS) return;
    this.lastAutoResumeAt = now;
    void this.executeSync({ silentBackground: true });
  }

  private onLocalVaultActivity(): void {
    if (this.isMutatingDisk) return;

    if (this.dirtyCountTimer !== null) clearTimeout(this.dirtyCountTimer);
    this.dirtyCountTimer = setTimeout(() => {
      void this.refreshPendingCountQuietly();
    }, 1200);

    if (
      this.deviceConfig.triggerMode === "smart-auto" &&
      this.isConfigured() &&
      !this.isPublicRepoBlocked()
    ) {
      if (this.autoPushTimer !== null) clearTimeout(this.autoPushTimer);
      const waitMs = Math.max(10, this.deviceConfig.autoPushIdleSec) * 1000;
      this.autoPushTimer = setTimeout(() => {
        if (!this.snapshot.running) {
          void this.executeSync({ silentBackground: true });
        }
      }, waitMs);
    }
  }

  private async loadAllConfigs(): Promise<void> {
    const raw = (await this.loadData()) as Record<string, any> | null;
    this.dataState = {
      ...DEFAULT_VAULT_RELAY_DATA,
      ...(raw || {}),
      lastSyncedSha: { ...(raw?.lastSyncedSha || {}) },
      localHashCache: { ...(raw?.localHashCache || {}) },
      uploadedBlobCache: { ...(raw?.uploadedBlobCache || {}) },
      recentOverwrites: Array.isArray(raw?.recentOverwrites) ? [...raw.recentOverwrites] : []
    };

    const legacyRecord = this.dataState as unknown as Record<string, unknown>;
    if ("pat" in legacyRecord || "activeConflicts" in legacyRecord) {
      delete legacyRecord.pat;
      delete legacyRecord.activeConflicts;
      await this.persistVaultData();
    }

    const defaults = createDefaultDeviceConfig(Platform.isMobile);
    const savedDevice = this.app.loadLocalStorage(DEVICE_STORAGE_KEY) as Partial<DeviceLocalConfig> | null;
    this.deviceConfig = {
      ...defaults,
      ...(savedDevice || {})
    };
  }

  async persistVaultData(): Promise<void> {
    await this.saveData(this.dataState);
  }

  saveDeviceConfig(): void {
    this.app.saveLocalStorage(DEVICE_STORAGE_KEY, this.deviceConfig);
  }

  async resetSyncBaselineCache(): Promise<void> {
    this.dataState.lastSyncedSha = {};
    this.dataState.localHashCache = {};
    this.dataState.uploadedBlobCache = {};
    this.dataState.recentOverwrites = [];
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

  openPairModal(mode?: "send" | "receive"): void {
    new PairDeviceModal(this.app, this, mode).open();
  }

  openPairReceiveModal(): void {
    this.openPairModal("receive");
  }

  canExportPairing(): boolean {
    return this.isConfigured();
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
    const parsedSlug = parseRepoSlug(payload.repo);
    if (!parsedSlug) {
      throw new VaultRelayError("not-found", "Pairing code contains an invalid repository name.");
    }
    if (this.dataState.repo && this.dataState.repo !== parsedSlug.normalized) {
      this.dataState.lastSyncedSha = {};
      this.dataState.uploadedBlobCache = {};
      this.dataState.recentOverwrites = [];
      this.dataState.lastKnownPrivate = null;
    }
    this.dataState.repo = parsedSlug.normalized;
    this.dataState.branch = payload.branch || "main";
    this.dataState.customBranchLocked = payload.customBranchLocked;
    await this.persistVaultData();

    this.deviceConfig.authMethod = payload.authMethod;
    if (payload.oauthClientId) {
      this.deviceConfig.oauthClientId = payload.oauthClientId;
    }
    if (payload.githubAppSlug) {
      this.deviceConfig.githubAppSlug = parseAppSlugInput(payload.githubAppSlug);
    }
    this.deviceConfig.pat = payload.pat;
    this.deviceConfig.refreshToken = payload.refreshToken || "";
    this.deviceConfig.tokenExpiresAt = payload.tokenExpiresAt ?? null;
    this.saveDeviceConfig();

    try {
      const report = await this.verifyConnection();
      new Notice(`Vault Relay: Paired with '${report.fullName}' (${this.dataState.branch}).`);
    } catch {
      new Notice(`Vault Relay: Paired credentials saved for '${this.dataState.repo}'.`);
    }
    this.refreshStatusPill();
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

  async triggerSyncFromModal(firstSyncStrategy?: FirstSyncStrategy): Promise<void> {
    await this.executeSync({ silentBackground: false, firstSyncStrategy });
  }

  async handleUndoOverwrite(overwriteId: string): Promise<void> {
    this.isMutatingDisk = true;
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
      this.isMutatingDisk = false;
      await this.refreshPendingCountQuietly();
      this.notifyModalListeners();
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
        `'${report.fullName}' is a Public repository — blocked to protect your private notes.`
      );
    }
    return report;
  }

  async executeSync(opts: {
    silentBackground: boolean;
    firstSyncStrategy?: FirstSyncStrategy;
  }): Promise<void> {
    if (this.snapshot.running) return;
    if (!this.isConfigured()) {
      if (!opts.silentBackground) {
        this.openSyncPulseModal(false);
      }
      return;
    }

    if (this.autoPushTimer !== null) {
      clearTimeout(this.autoPushTimer);
      this.autoPushTimer = null;
    }

    try {
      await this.ensureFreshAccessToken(false);
    } catch {
      // Handled reactively during client request if needed
    }

    const client = this.buildGitHubClient();
    const vaultPort = this.createVaultPort();
    this.isMutatingDisk = true;

    try {
      const finalSnap = await runThreeStepSync({
        data: this.dataState,
        device: this.deviceConfig,
        vault: vaultPort,
        client,
        saveData: () => this.persistVaultData(),
        firstSyncStrategy: opts.firstSyncStrategy,
        onProgress: (nextSnap) => {
          this.snapshot = nextSnap;
          this.refreshStatusPill();
          this.notifyModalListeners();
        }
      });

      this.snapshot = finalSnap;
      await this.refreshPendingCountQuietly();

      if (opts.silentBackground) {
        if (finalSnap.overwrites.length > 0) {
          new Notice(
            `Vault Relay: Replaced ${finalSnap.overwrites.length} cloud note(s) — open Vault Relay to Restore if needed.`
          );
        } else if (finalSnap.changes.length > 0) {
          new Notice(`Vault Relay: ${this.dataState.lastSyncSummary}`);
        }
      }
    } catch (err) {
      const isOffline = err instanceof VaultRelayError && err.kind === "offline";
      const isFirstGate = err instanceof VaultRelayError && err.kind === "first-sync-gate";
      if (isFirstGate) {
        if (opts.silentBackground) {
          new Notice(
            "Vault Relay: Open Vault Relay once to choose Cloud vs This Device for your first sync."
          );
        }
      } else if (!opts.silentBackground && !this.modalListeners.size) {
        new Notice(`Vault Relay: ${err instanceof Error ? err.message : String(err)}`);
      } else if (opts.silentBackground && !isOffline) {
        new Notice(`Vault Relay: ${err instanceof Error ? err.message : String(err)}`);
      }
    } finally {
      this.isMutatingDisk = false;
      this.refreshStatusPill();
      this.notifyModalListeners();
    }
  }

  async refreshPendingCountQuietly(): Promise<number> {
    try {
      this.pendingLocalChanges = await countPendingLocalChanges(
        this.dataState,
        this.createVaultPort()
      );
    } catch {
      // Ignore transient rename error
    }
    this.refreshStatusPill();
    return this.pendingLocalChanges;
  }

  refreshStatusPill(): void {
    const owCount = this.dataState.recentOverwrites.length;
    const pubBlocked = this.isPublicRepoBlocked();

    if (this.ribbonIconEl) {
      const tip = !this.isConfigured()
        ? "Vault Relay: Click to Sign in & Set up"
        : pubBlocked
          ? "Vault Relay: Public repo blocked"
          : this.snapshot.running
            ? "Vault Relay: Syncing..."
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

    if (this.pendingLocalChanges > 0) {
      this.statusDotEl.addClass("is-dirty");
      this.statusTextEl.setText(`Vault Relay • ↑${this.pendingLocalChanges}`);
      return;
    }

    if (owCount > 0) {
      this.statusDotEl.addClass("is-dirty");
      this.statusTextEl.setText(`Vault Relay • ↺${owCount}`);
      return;
    }

    this.statusTextEl.setText("Vault Relay");
  }

  private createVaultPort(): VaultStoragePort {
    const { vault } = this.app;
    const adapter = vault.adapter;

    const isDotObsidian = (p: string): boolean => {
      const norm = normalizeVaultPath(p);
      return Boolean(norm && (norm === ".obsidian" || norm.startsWith(".obsidian/")));
    };

    const ensureParentFolders = async (filePath: string): Promise<void> => {
      const norm = normalizePath(filePath);
      const parts = norm.split("/");
      if (parts.length <= 1) return;

      let current = "";
      for (let i = 0; i < parts.length - 1; i++) {
        current = current ? `${current}/${parts[i]}` : parts[i];
        if (current === ".obsidian" || current.startsWith(".obsidian/")) {
          if (!(await adapter.exists(current))) {
            await adapter.mkdir(current);
          }
        } else {
          if (!vault.getAbstractFileByPath(current) && !(await adapter.exists(current))) {
            try {
              await vault.createFolder(current);
            } catch {
              // Concurrent folder create
            }
          }
        }
      }
    };

    const listDotObsidianFiles = async (dir: string, acc: LocalFileStat[]): Promise<void> => {
      if (!(await adapter.exists(dir))) return;
      const listed = await adapter.list(dir);
      for (const filePath of listed.files) {
        const lower = filePath.toLowerCase();
        if (lower.includes("plugins/vault-relay/data.json") || lower.startsWith(".obsidian/cache/")) {
          continue;
        }
        const st = await adapter.stat(filePath);
        if (st && st.type === "file") {
          acc.push({ path: filePath, mtime: st.mtime, size: st.size });
        }
      }
      for (const subFolder of listed.folders) {
        const lower = subFolder.toLowerCase();
        if (lower === ".obsidian/cache" || lower === ".obsidian/plugins/vault-relay") continue;
        await listDotObsidianFiles(subFolder, acc);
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
          await listDotObsidianFiles(".obsidian", out);
        }
        return out;
      },

      readBinary: async (path: string): Promise<Uint8Array> => {
        const norm = normalizePath(path);
        if (isDotObsidian(norm)) {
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
        await ensureParentFolders(norm);
        const exactBuf = toExactArrayBuffer(bytes);

        if (isDotObsidian(norm)) {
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
      },

      trashFile: async (path: string): Promise<void> => {
        const norm = normalizePath(path);
        if (isDotObsidian(norm)) {
          if (await adapter.exists(norm)) {
            await adapter.remove(norm);
          }
          return;
        }
        const existing = vault.getAbstractFileByPath(norm);
        if (existing instanceof TFile) {
          await vault.trash(existing, true);
        } else if (await adapter.exists(norm)) {
          await adapter.remove(norm);
        }
      },

      exists: async (path: string): Promise<boolean> => {
        const norm = normalizePath(path);
        if (!isDotObsidian(norm) && vault.getAbstractFileByPath(norm) instanceof TFile) {
          return true;
        }
        return adapter.exists(norm);
      }
    };
  }
}
