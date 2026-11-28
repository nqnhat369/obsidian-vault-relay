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
  type ConflictResolutionChoice,
  type LocalFileStat,
  type VaultStoragePort,
  countPendingLocalChanges,
  resolveConflictEntry,
  runThreeStepSync
} from "./sync-engine.ts";
import { SyncPulseModal, type SyncPulseModalHost } from "./sync-modal.ts";
import {
  type ConflictEntry,
  DEFAULT_VAULT_RELAY_DATA,
  type DeviceLocalConfig,
  type ThreeStepSnapshot,
  type VaultRelayData,
  createDefaultDeviceConfig,
  createIdleSnapshot
} from "./types.ts";

const DEVICE_STORAGE_KEY = "vault-relay:device-config-v1";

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

  private snapshot: ThreeStepSnapshot = createIdleSnapshot();
  private modalListeners = new Set<() => void>();
  private statusBarPillEl: HTMLElement | null = null;
  private statusDotEl: HTMLElement | null = null;
  private statusTextEl: HTMLElement | null = null;
  private ribbonIconEl: HTMLElement | null = null;

  private pendingLocalChanges = 0;
  private isMutatingDisk = false;
  private dirtyCountTimer: ReturnType<typeof setTimeout> | null = null;
  private autoPushTimer: ReturnType<typeof setTimeout> | null = null;

  async onload(): Promise<void> {
    await this.loadAllConfigs();

    // 1. Ribbon Button (Works on Desktop Left Rail + Xiaomi Mobile Bottom Toolbar)
    this.ribbonIconEl = this.addRibbonIcon(
      "refresh-cw",
      "Vault Relay: Đồng bộ GitHub ngay (3 bước)",
      () => {
        this.openSyncPulseModal(true);
      }
    );

    // 2. Desktop Status Bar Pill (Hidden on Obsidian Mobile by platform design)
    if (!Platform.isMobile) {
      const statusItem = this.addStatusBarItem();
      statusItem.addClass("plugin-vault-relay");
      const pill = statusItem.createDiv({
        cls: "vr-statusbar-pill",
        attr: {
          role: "button",
          tabindex: "0",
          "aria-label": "Mở bảng điều khiển đồng bộ Vault Relay"
        }
      });
      this.statusDotEl = pill.createSpan({ cls: "vr-status-dot" });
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

    // 3. Commands (Easy binding to Hotkey or Xiaomi Mobile Pull-Down Quick Action)
    this.addCommand({
      id: "sync-now",
      name: "Đồng bộ ngay (Bước 1 → 2 → 3)",
      callback: () => this.openSyncPulseModal(true)
    });

    this.addCommand({
      id: "open-sync-center",
      name: "Mở bảng điều khiển & Xử lý xung đột",
      callback: () => this.openSyncPulseModal(false)
    });

    this.addCommand({
      id: "check-pending-changes",
      name: "Đếm số file đã sửa chưa đẩy (Offline)",
      callback: async () => {
        const count = await this.refreshPendingCountQuietly();
        new Notice(
          count > 0
            ? `Vault Relay: Có ${count} file thay đổi trên ${this.deviceConfig.deviceLabel} đang chờ đẩy.`
            : `Vault Relay: Không có thay đổi mới nào chưa đồng bộ.`
        );
      }
    });

    // 4. Settings Tab
    this.addSettingTab(new VaultRelaySettingTab(this.app, this));

    // 5. Vault File Watchers (Offline Dirty Badge + Optional Smart Auto Idle Push)
    this.registerEvent(this.app.vault.on("create", () => this.onLocalVaultActivity()));
    this.registerEvent(this.app.vault.on("modify", () => this.onLocalVaultActivity()));
    this.registerEvent(this.app.vault.on("delete", () => this.onLocalVaultActivity()));
    this.registerEvent(this.app.vault.on("rename", () => this.onLocalVaultActivity()));

    // 6. Startup Layout Ready Hook
    this.app.workspace.onLayoutReady(async () => {
      await this.refreshPendingCountQuietly();
      if (
        this.deviceConfig.triggerMode === "smart-auto" &&
        this.deviceConfig.autoPullOnOpen &&
        this.isConfigured()
      ) {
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
    const rawVaultData = (await this.loadData()) as Partial<VaultRelayData> | null;
    this.dataState = {
      ...DEFAULT_VAULT_RELAY_DATA,
      ...(rawVaultData || {}),
      lastSyncedSha: { ...(rawVaultData?.lastSyncedSha || {}) },
      localHashCache: { ...(rawVaultData?.localHashCache || {}) },
      uploadedBlobCache: { ...(rawVaultData?.uploadedBlobCache || {}) },
      activeConflicts: Array.isArray(rawVaultData?.activeConflicts)
        ? [...rawVaultData.activeConflicts]
        : []
    };
    // Defense in depth: ensure no legacy pat field ever persists in data.json
    if (rawVaultData && "pat" in (rawVaultData as Record<string, unknown>)) {
      delete (this.dataState as unknown as Record<string, unknown>).pat;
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
    await this.persistVaultData();
    await this.refreshPendingCountQuietly();
    new Notice("Vault Relay: Đã làm mới bộ nhớ đối chiếu SHA-1.");
  }

  // ─── SyncPulseModalHost Implementation ───

  getRepoLabel(): string {
    return this.dataState.repo || "Chưa đặt repo";
  }

  getBranchLabel(): string {
    return this.dataState.branch || "main";
  }

  getDeviceConfig(): DeviceLocalConfig {
    return this.deviceConfig;
  }

  getSnapshot(): ThreeStepSnapshot {
    return this.snapshot;
  }

  getActiveConflicts(): ConflictEntry[] {
    return this.dataState.activeConflicts;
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

  async handleConflictAction(conflictId: string, choice: ConflictResolutionChoice): Promise<void> {
    this.isMutatingDisk = true;
    try {
      const resolved = await resolveConflictEntry({
        conflictId,
        choice,
        data: this.dataState,
        vault: this.createVaultPort(),
        saveData: () => this.persistVaultData()
      });

      if (resolved && choice === "open-both") {
        await this.openConflictPairSideBySide(resolved.originalPath, resolved.conflictPath);
      } else if (resolved && choice === "keep-local") {
        new Notice(`Vault Relay: Đã giữ bản ${this.deviceConfig.deviceLabel} cho '${resolved.originalPath}'. Bấm Đồng bộ để đẩy lên GitHub.`);
      } else if (resolved && choice === "keep-remote") {
        new Notice(`Vault Relay: Đã giữ bản GitHub cho '${resolved.originalPath}'.`);
      }
    } finally {
      this.isMutatingDisk = false;
      await this.refreshPendingCountQuietly();
      this.notifyModalListeners();
    }
  }

  private async openConflictPairSideBySide(originalPath: string, conflictPath: string): Promise<void> {
    const origFile = this.app.vault.getAbstractFileByPath(normalizePath(originalPath));
    const confFile = this.app.vault.getAbstractFileByPath(normalizePath(conflictPath));

    if (origFile instanceof TFile) {
      const firstLeaf = this.app.workspace.getLeaf(false);
      await firstLeaf.openFile(origFile);
    }
    if (confFile instanceof TFile) {
      const secondLeaf = Platform.isMobile
        ? this.app.workspace.getLeaf("tab")
        : this.app.workspace.getLeaf("split");
      await secondLeaf.openFile(confFile);
    }
    new Notice(
      Platform.isMobile
        ? "Đã mở cả 2 bản trong 2 tab để bạn đối chiếu và gộp nội dung."
        : "Đã mở song song 2 bản ghi chú để bạn đối chiếu."
    );
  }

  private buildGitHubClient(): GitHubRelayClient {
    const parsed = parseRepoSlug(this.dataState.repo);
    if (!parsed) {
      throw new VaultRelayError("not-found", "Định dạng repo chưa đúng (cần dạng owner/ten-repo).");
    }
    if (!this.deviceConfig.pat.trim()) {
      throw new VaultRelayError("auth", "Chưa nhập GitHub Personal Access Token cho thiết bị này.");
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
    const client = this.buildGitHubClient();
    return client.verifyRepoAccess();
  }

  async executeSync(opts: { silentBackground: boolean }): Promise<void> {
    if (this.snapshot.running) return;
    if (!this.isConfigured()) {
      if (!opts.silentBackground) {
        new Notice("Vault Relay: Hãy cấu hình Repo & Access Token trước khi đồng bộ.");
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
        if (finalSnap.conflictCount > 0) {
          new Notice(
            `Vault Relay: Tách ${finalSnap.conflictCount} bản xung đột an toàn — bấm biểu tượng Vault Relay để chọn bản giữ lại.`
          );
        } else if (finalSnap.pulledCount > 0 || finalSnap.pushedCount > 0 || finalSnap.trashedCount > 0) {
          new Notice(`Vault Relay: Đã đồng bộ (${this.dataState.lastSyncSummary})`);
        }
      }
    } catch (err) {
      const isOffline = err instanceof VaultRelayError && err.kind === "offline";
      if (!opts.silentBackground && !this.modalListeners.size) {
        new Notice(`Vault Relay: ${err instanceof Error ? err.message : String(err)}`);
      } else if (opts.silentBackground && !isOffline) {
        new Notice(`Vault Relay: ${err instanceof Error ? err.message : String(err)}`);
      }
      // When silentBackground + offline (e.g. Xiaomi 4G off or Laptop Hotspot off), stay 100% quiet!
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
      // Ignore transient disk read errors while user is renaming files
    }
    this.refreshStatusPill();
    return this.pendingLocalChanges;
  }

  refreshStatusPill(): void {
    const conflicts = this.dataState.activeConflicts.length;
    if (this.ribbonIconEl) {
      const tip = !this.isConfigured()
        ? "Vault Relay: Chưa cấu hình"
        : this.snapshot.running
          ? "Vault Relay: Đang đồng bộ..."
          : conflicts > 0
            ? `Vault Relay: ${conflicts} xung đột cần chọn`
            : this.pendingLocalChanges > 0
              ? `Vault Relay: ${this.pendingLocalChanges} thay đổi chờ đẩy`
              : "Vault Relay: Đã đồng bộ";
      this.ribbonIconEl.setAttribute("aria-label", tip);
    }

    if (!this.statusBarPillEl || !this.statusDotEl || !this.statusTextEl) return;

    this.statusDotEl.className = "vr-status-dot";
    if (!this.isConfigured()) {
      this.statusDotEl.addClass("is-dirty");
      this.statusTextEl.setText("Vault Relay • Cần cài đặt");
      return;
    }

    if (this.snapshot.running) {
      this.statusDotEl.addClass("is-running");
      const stepTag =
        this.snapshot.step3.status === "running"
          ? "Bước 3/3"
          : this.snapshot.step2.status === "running"
            ? "Bước 2/3"
            : "Bước 1/3";
      this.statusTextEl.setText(`Vault Relay • ${stepTag}`);
      return;
    }

    if (conflicts > 0) {
      this.statusDotEl.addClass("is-conflict");
      this.statusTextEl.setText(`Vault Relay • ${conflicts} xung đột`);
      return;
    }

    if (this.pendingLocalChanges > 0) {
      this.statusDotEl.addClass("is-dirty");
      this.statusTextEl.setText(`Vault Relay • ${this.pendingLocalChanges} chờ đẩy`);
      return;
    }

    this.statusTextEl.setText("Vault Relay • Đã đồng bộ");
  }

  // ─── Obsidian Vault + Hidden .obsidian Adapter Bridge ───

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
              // Folder already created concurrently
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
          const buf = await adapter.readBinary(norm);
          return new Uint8Array(buf);
        }
        const af = vault.getAbstractFileByPath(norm);
        if (af instanceof TFile) {
          const buf = await vault.readBinary(af);
          return new Uint8Array(buf);
        }
        const fallbackBuf = await adapter.readBinary(norm);
        return new Uint8Array(fallbackBuf);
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
