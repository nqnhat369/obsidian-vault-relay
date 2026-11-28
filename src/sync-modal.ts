import { App, Modal, Platform, setIcon } from "obsidian";
import type { DeviceLocalConfig, OverwriteRecord, SyncSnapshot } from "./types.ts";

export interface SyncPulseModalHost {
  getRepoLabel(): string;
  getBranchLabel(): string;
  isCustomBranchLocked(): boolean;
  isPublicRepoBlocked(): boolean;
  getDeviceConfig(): DeviceLocalConfig;
  getSnapshot(): SyncSnapshot;
  getRecentOverwrites(): OverwriteRecord[];
  isConfigured(): boolean;
  openPluginSettings(): void;
  triggerSyncFromModal(): Promise<void>;
  handleUndoOverwrite(overwriteId: string): Promise<void>;
  dismissOverwrite(overwriteId: string): Promise<void>;
  openCommitOnGitHub(commitSha: string): void;
  subscribeModal(listener: () => void): () => void;
}

export class SyncPulseModal extends Modal {
  private readonly host: SyncPulseModalHost;
  private readonly autoStart: boolean;
  private unsubscribe: (() => void) | null = null;
  private autoCloseTimer: ReturnType<typeof setTimeout> | null = null;
  private userPinnedOpen = false;
  private scheduledFinishTs: number | null = null;
  private busyUndoId: string | null = null;

  constructor(app: App, host: SyncPulseModalHost, autoStart: boolean) {
    super(app);
    this.host = host;
    this.autoStart = autoStart;
  }

  onOpen(): void {
    this.modalEl.addClass("vr-sync-dialog");
    this.unsubscribe = this.host.subscribeModal(() => {
      this.render();
      this.maybeScheduleAutoClose();
    });

    this.render();

    if (
      this.autoStart &&
      this.host.isConfigured() &&
      !this.host.isPublicRepoBlocked() &&
      !this.host.getSnapshot().running
    ) {
      void this.host.triggerSyncFromModal();
    }
  }

  onClose(): void {
    this.cancelAutoClose();
    if (this.unsubscribe) {
      this.unsubscribe();
      this.unsubscribe = null;
    }
    this.contentEl.empty();
  }

  private cancelAutoClose(): void {
    if (this.autoCloseTimer !== null) {
      clearTimeout(this.autoCloseTimer);
      this.autoCloseTimer = null;
    }
  }

  private maybeScheduleAutoClose(): void {
    if (!this.autoStart || this.userPinnedOpen) return;
    const snap = this.host.getSnapshot();

    if (
      !snap.running &&
      snap.stage === "done" &&
      snap.finishedAt !== null &&
      snap.overwrites.length === 0 &&
      snap.skippedLargePaths.length === 0 &&
      this.scheduledFinishTs !== snap.finishedAt
    ) {
      this.scheduledFinishTs = snap.finishedAt;
      this.cancelAutoClose();
      this.autoCloseTimer = setTimeout(() => {
        if (!this.userPinnedOpen) {
          this.close();
        }
      }, 1150);
      this.render();
    }
  }

  private render(): void {
    const { contentEl } = this;
    contentEl.empty();

    const root = contentEl.createDiv({ cls: "vr-modal" });
    const snap = this.host.getSnapshot();
    const overwrites = this.host.getRecentOverwrites();
    const device = this.host.getDeviceConfig();
    const configured = this.host.isConfigured();
    const pubBlocked = snap.publicRepoBlocked || this.host.isPublicRepoBlocked();

    // ─── 1. Topology Strip: [ Device ] ⇄ [ Repo ] ───
    const topo = root.createDiv({ cls: "vr-topo-bar" });
    const nodes = topo.createDiv({ cls: "vr-nodes" });

    const devPill = nodes.createSpan({ cls: "vr-node-pill is-active" });
    const devIcon = devPill.createSpan({ attr: { "aria-hidden": "true" } });
    setIcon(devIcon, Platform.isMobile ? "smartphone" : "laptop");
    devPill.createSpan({ text: device.deviceLabel });

    const linkIcon = nodes.createSpan({
      cls: `vr-link-icon${snap.running ? " is-spinning" : ""}`,
      attr: { "aria-hidden": "true" }
    });
    setIcon(linkIcon, snap.running ? "refresh-cw" : "arrow-left-right");

    const repoPill = nodes.createSpan({ cls: "vr-node-pill" });
    const ghIcon = repoPill.createSpan({ attr: { "aria-hidden": "true" } });
    setIcon(ghIcon, "cloud");
    const repoText = !configured
      ? "Not connected"
      : this.host.isCustomBranchLocked()
        ? `${this.host.getRepoLabel()}:${this.host.getBranchLabel()}`
        : this.host.getRepoLabel();
    repoPill.createSpan({ cls: "vr-mono", text: repoText });

    if (!configured) {
      const footer = root.createDiv({ cls: "vr-footer" });
      const btn = footer.createEl("button", {
        cls: "vr-btn vr-btn-accent vr-btn-main",
        text: "Set Up Vault Relay"
      });
      btn.addEventListener("click", () => {
        this.close();
        this.host.openPluginSettings();
      });
      return;
    }

    // ─── Public Repository Safety Gate ───
    if (pubBlocked) {
      const danger = root.createDiv({ cls: "vr-danger-banner" });
      const dHead = danger.createDiv({ cls: "vr-danger-title" });
      const alertIcon = dHead.createSpan({ attr: { "aria-hidden": "true" } });
      setIcon(alertIcon, "octagon-alert");
      dHead.createSpan({ text: "Public Repository Blocked" });
      danger.createDiv({
        cls: "vr-danger-desc",
        text: `'${this.host.getRepoLabel()}' is Public — anyone on the internet could read your notes. Switch it to Private on GitHub, or explicitly allow public sync in Settings → Advanced.`
      });
      const footer = root.createDiv({ cls: "vr-footer" });
      const setBtn = footer.createEl("button", {
        cls: "vr-btn vr-btn-main",
        text: "Open Settings"
      });
      setBtn.addEventListener("click", () => {
        this.close();
        this.host.openPluginSettings();
      });
      return;
    }

    // ─── 2. Plain-English 3-Stage Track (Check · Sync · Saved) ───
    const stageCls =
      snap.stage === "error" ? " is-error" : snap.stage === "offline" ? " is-offline" : "";
    const stageBox = root.createDiv({ cls: `vr-stage-box${stageCls}` });

    const stepsRow = stageBox.createDiv({ cls: "vr-stage-steps" });
    const rank = this.stageRank(snap.stage);
    this.renderStageLabel(stepsRow, "Check", 1, rank, snap.running);
    this.renderStageLabel(stepsRow, "Sync", 2, rank, snap.running);
    this.renderStageLabel(stepsRow, "Saved", 3, rank, snap.running);

    const track = stageBox.createDiv({ cls: "vr-track" });
    const fill = track.createDiv({ cls: "vr-track-fill" });
    const ratio = snap.progressRatio !== null ? Math.max(0.04, Math.min(1, snap.progressRatio)) : 0;
    fill.style.transform = `scaleX(${ratio.toFixed(3)})`;

    const statusRow = stageBox.createDiv({ cls: "vr-status-row" });
    statusRow.createSpan({ text: snap.statusLine });

    // ─── 3. Compact Changed File Feed ───
    if (snap.changes.length > 0) {
      const list = root.createDiv({ cls: "vr-file-list" });
      for (const ch of snap.changes) {
        const row = list.createDiv({ cls: "vr-file-row" });
        const sym = ch.kind === "pull" ? "↓" : ch.kind === "push" ? "↑" : "✕";
        const badgeCls =
          ch.kind === "pull" ? "is-pull" : ch.kind === "push" ? "is-push" : "is-del";
        row.createSpan({ cls: `vr-file-badge ${badgeCls}`, text: sym });
        row.createSpan({ cls: "vr-file-path", text: ch.path });
      }
    }

    // ─── 4. Plain-English Restore Bar ───
    if (overwrites.length > 0) {
      const owWrap = root.createDiv({ cls: "vr-overwrite-list" });
      owWrap.createDiv({
        cls: "vr-overwrite-label",
        text: `Replaced ${overwrites.length} newer cloud note${overwrites.length > 1 ? "s" : ""}`
      });

      for (const rec of overwrites) {
        const row = owWrap.createDiv({ cls: "vr-overwrite-row" });
        row.createSpan({
          cls: "vr-overwrite-name",
          text: rec.action === "deleted" ? `✕ ${rec.path}` : rec.path
        });

        const btns = row.createDiv({ cls: "vr-overwrite-btns" });
        const isBusy = this.busyUndoId === rec.id;

        const undoBtn = btns.createEl("button", {
          cls: "vr-btn vr-btn-sm vr-btn-accent",
          text: isBusy ? "..." : "Restore"
        });
        undoBtn.disabled = isBusy || snap.running;
        undoBtn.addEventListener("click", async () => {
          this.userPinnedOpen = true;
          this.cancelAutoClose();
          this.busyUndoId = rec.id;
          this.render();
          try {
            await this.host.handleUndoOverwrite(rec.id);
          } finally {
            this.busyUndoId = null;
            this.render();
          }
        });

        const ghBtn = btns.createEl("button", {
          cls: "vr-btn vr-btn-sm",
          text: "History"
        });
        ghBtn.addEventListener("click", () => {
          this.userPinnedOpen = true;
          this.cancelAutoClose();
          this.host.openCommitOnGitHub(rec.commitSha);
        });

        const dismissBtn = btns.createEl("button", {
          cls: "vr-btn vr-btn-sm",
          text: "×",
          attr: { "aria-label": "Dismiss" }
        });
        dismissBtn.addEventListener("click", () => {
          this.userPinnedOpen = true;
          this.cancelAutoClose();
          void this.host.dismissOverwrite(rec.id);
        });
      }
    }

    if (this.autoCloseTimer !== null && !this.userPinnedOpen && !snap.running) {
      const hint = root.createDiv({ cls: "vr-autoclose-hint" });
      hint.createSpan({ text: "Closing..." });
      const keepBtn = hint.createEl("button", { cls: "vr-link-btn", text: "Stay open" });
      keepBtn.addEventListener("click", () => {
        this.userPinnedOpen = true;
        this.cancelAutoClose();
        this.render();
      });
    }

    const footer = root.createDiv({ cls: "vr-footer" });
    const syncBtn = footer.createEl("button", {
      cls: "vr-btn vr-btn-accent vr-btn-main",
      text: snap.running ? "Syncing..." : "Sync Now"
    });
    syncBtn.disabled = snap.running;
    syncBtn.addEventListener("click", () => {
      this.userPinnedOpen = true;
      this.cancelAutoClose();
      void this.host.triggerSyncFromModal();
    });
  }

  private stageRank(stage: SyncSnapshot["stage"]): number {
    switch (stage) {
      case "scan":
        return 1;
      case "diff":
        return 2;
      case "commit":
        return 3;
      case "done":
        return 4;
      default:
        return 0;
    }
  }

  private renderStageLabel(
    parent: HTMLElement,
    label: string,
    stepNum: number,
    rank: number,
    running: boolean
  ): void {
    const isCurrent = running && rank === stepNum;
    const isReached = rank >= stepNum;
    const cls = `vr-stage-step${isReached ? " is-reached" : ""}${isCurrent ? " is-current" : ""}`;
    const el = parent.createSpan({ cls });
    el.createSpan({ cls: "vr-step-dot" });
    el.createSpan({ text: label });
  }
}
