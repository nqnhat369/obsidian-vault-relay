import { Notice, Platform, Plugin, TFile, normalizePath, requestUrl } from "obsidian";
import { normalizeVaultPath, parseRepoSlug } from "./crypto-git.ts";
import {
  GitHubRelayClient,
  type HttpRequestOptions,
  type HttpResponseResult,
  type RepoAccessReport,
  VaultRelayError
} from "./github-api.ts";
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

export default class VaultRelayPlugin extends Plugin implements SyncPulseModalHost {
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

    this.ribbonIconEl = this.addRibbonIcon("refresh-cw", "Vault Relay: Đồng bộ", () => {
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
      name: "Đồng bộ ngay",
      callback: () => this.openSyncPulseModal(true)
    });

    this.addCommand({
      id: "open-sync-center",
      name: "Mở cửa sổ trạng thái",
      callback: () => this.openSyncPulseModal(false)
    });

    this.addSettingTab(new VaultRelaySettingTab(this.app, this));

    this.registerEvent(this.app.vault.on("create", () => this.onLocalVaultActivity()));
    this.registerEvent(this.app.vault.on("modify", () => this.onLocalVaultActivity()));
    this.registerEvent(this.app.vault.on("delete", () => this.onLocalVaultActivity()));
    this.registerEvent(this.app.vault.on("rename", () => this.onLocalVaultActivity()));

    // Simultaneous 3-node online support: smooth pull/sync when switching back to Obsidian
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
        this.isConfigured()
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

    if (this.deviceConfig.triggerMode === "smart-auto" && this.isConfigured()) {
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

    // Strip any legacy fields cleanly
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
    new Notice("Đã đặt lại bộ nhớ đối chiếu.");
  }

  // ─── SyncPulseModalHost ───

  getRepoLabel(): string {
    return this.dataState.repo || "owner/repo";
  }

  getBranchLabel(): string {
    return this.dataState.branch || "main";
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

  isConfigured(): boolean {
    return Boolean(parseRepoSlug(this.dataState.repo) && this.deviceConfig.pat.trim().length > 0);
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

  async triggerSyncFromModal(): Promise<void> {
    await this.executeSync({ silentBackground: false });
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
        new Notice(`Đã khôi phục '${restored.path}' từ GitHub.`);
      }
    } catch (err) {
      new Notice(`Hoàn tác thất bại: ${err instanceof Error ? err.message : String(err)}`);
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
      throw new VaultRelayError("not-found", "Sai định dạng owner/repo");
    }
    if (!this.deviceConfig.pat.trim()) {
      throw new VaultRelayError("auth", "Chưa điền Access Token");
    }
    return new GitHubRelayClient({
      owner: parsed.owner,
      repo: parsed.repo,
      branch: this.dataState.branch || "main",
      pat: this.deviceConfig.pat,
      transport: obsidianHttpTransport
    });
  }

  async verifyConnection(): Promise<RepoAccessReport> {
    return this.buildGitHubClient().verifyRepoAccess();
  }

  async executeSync(opts: { silentBackground: boolean }): Promise<void> {
    if (this.snapshot.running) return;
    if (!this.isConfigured()) {
      if (!opts.silentBackground) {
        new Notice("Hãy điền Repo & Token trong Cài đặt Vault Relay.");
      }
      return;
    }

    if (this.autoPushTimer !== null) {
      clearTimeout(this.autoPushTimer);
      this.autoPushTimer = null;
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
            `Vault Relay: Đã ghi đè ${finalSnap.overwrites.length} file — mở Vault Relay nếu cần Hoàn tác.`
          );
        } else if (finalSnap.changes.length > 0) {
          new Notice(`Vault Relay: ${this.dataState.lastSyncSummary}`);
        }
      }
    } catch (err) {
      const isOffline = err instanceof VaultRelayError && err.kind === "offline";
      if (!opts.silentBackground && !this.modalListeners.size) {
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
    if (this.ribbonIconEl) {
      const tip = !this.isConfigured()
        ? "Vault Relay: Chưa cấu hình"
        : this.snapshot.running
          ? "Vault Relay: Đang đồng bộ..."
          : this.pendingLocalChanges > 0
            ? `Vault Relay: ${this.pendingLocalChanges} chờ đẩy`
            : "Vault Relay: Đã đồng bộ";
      this.ribbonIconEl.setAttribute("aria-label", tip);
    }

    if (!this.statusBarPillEl || !this.statusDotEl || !this.statusTextEl) return;

    this.statusDotEl.className = "vr-dot";
    if (!this.isConfigured()) {
      this.statusDotEl.addClass("is-dirty");
      this.statusTextEl.setText("Vault Relay • Cài đặt");
      return;
    }

    if (this.snapshot.running) {
      this.statusDotEl.addClass("is-running");
      this.statusTextEl.setText("Vault Relay • Đang chạy");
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
