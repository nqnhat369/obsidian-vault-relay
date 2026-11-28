import { App, Modal, setIcon } from "obsidian";
import type { ConflictResolutionChoice } from "./sync-engine.ts";
import type {
  ConflictEntry,
  DeviceLocalConfig,
  StepProgress,
  StepStatus,
  ThreeStepSnapshot
} from "./types.ts";

export interface SyncPulseModalHost {
  getRepoLabel(): string;
  getBranchLabel(): string;
  getDeviceConfig(): DeviceLocalConfig;
  getSnapshot(): ThreeStepSnapshot;
  getActiveConflicts(): ConflictEntry[];
  isConfigured(): boolean;
  openPluginSettings(): void;
  triggerSyncFromModal(): Promise<void>;
  handleConflictAction(conflictId: string, choice: ConflictResolutionChoice): Promise<void>;
  subscribeModal(listener: () => void): () => void;
}

function statusIconName(status: StepStatus): string {
  switch (status) {
    case "running":
      return "loader-2";
    case "done":
      return "check";
    case "warn":
      return "alert-triangle";
    case "error":
      return "x";
    default:
      return "circle-dot";
  }
}

export class SyncPulseModal extends Modal {
  private readonly host: SyncPulseModalHost;
  private readonly autoStart: boolean;
  private unsubscribe: (() => void) | null = null;
  private autoCloseTimer: ReturnType<typeof setTimeout> | null = null;
  private userPinnedOpen = false;
  private autoCloseScheduledForFinish: number | null = null;

  constructor(app: App, host: SyncPulseModalHost, autoStart: boolean) {
    super(app);
    this.host = host;
    this.autoStart = autoStart;
  }

  onOpen(): void {
    this.modalEl.addClass("vr-sync-modal");
    this.unsubscribe = this.host.subscribeModal(() => {
      this.render();
      this.maybeScheduleAutoClose();
    });

    this.render();

    if (this.autoStart && this.host.isConfigured() && !this.host.getSnapshot().running) {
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
    const conflicts = this.host.getActiveConflicts();

    if (
      !snap.running &&
      snap.finishedAt !== null &&
      !snap.errorMessage &&
      conflicts.length === 0 &&
      snap.skippedLargePaths.length === 0 &&
      this.autoCloseScheduledForFinish !== snap.finishedAt
    ) {
      this.autoCloseScheduledForFinish = snap.finishedAt;
      this.cancelAutoClose();
      this.autoCloseTimer = setTimeout(() => {
        if (!this.userPinnedOpen) {
          this.close();
        }
      }, 1250);
      this.render();
    }
  }

  private render(): void {
    const { contentEl } = this;
    contentEl.empty();

    const root = contentEl.createDiv({ cls: "vr-modal-root" });
    const snap = this.host.getSnapshot();
    const conflicts = this.host.getActiveConflicts();
    const device = this.host.getDeviceConfig();
    const configured = this.host.isConfigured();

    // ─── Header ───
    const header = root.createDiv({ cls: "vr-header" });
    const brandRow = header.createDiv({ cls: "vr-brand-row" });
    const brandIcon = brandRow.createDiv({
      cls: `vr-brand-icon${snap.running ? " is-spinning" : ""}`,
      attr: { "aria-hidden": "true" }
    });
    setIcon(brandIcon, "refresh-cw");

    const titleGroup = brandRow.createDiv({ cls: "vr-title-group" });
    titleGroup.createEl("h3", { cls: "vr-title", text: "Vault Relay Sync" });
    const subtitle = titleGroup.createDiv({ cls: "vr-subtitle" });
    subtitle.createSpan({
      cls: "vr-mono-chip",
      text: configured ? `${this.host.getRepoLabel()} • ${this.host.getBranchLabel()}` : "Chưa cấu hình repo"
    });
    subtitle.createSpan({ text: `Thiết bị: ${device.deviceLabel}` });

    const badgeInfo = this.computeOverallBadge(snap, conflicts.length, configured);
    header.createSpan({
      cls: `vr-state-badge ${badgeInfo.cls}`,
      text: badgeInfo.label
    });

    // ─── Unconfigured Onboarding State ───
    if (!configured) {
      const card = root.createDiv({ cls: "vr-step-card is-warn" });
      const iconWrap = card.createDiv({ cls: "vr-step-icon", attr: { "aria-hidden": "true" } });
      setIcon(iconWrap, "key-round");
      const body = card.createDiv({ cls: "vr-step-body" });
      body.createDiv({ cls: "vr-step-headline", text: "Cần điền Repo Private & Access Token trước khi đồng bộ" });
      body.createDiv({
        cls: "vr-step-detail",
        text: "Chỉ mất 30 giây: nhập owner/repo và Fine-grained Token (lưu an toàn riêng trên thiết bị này)."
      });

      const footer = root.createDiv({ cls: "vr-footer-actions" });
      const openSettingsBtn = footer.createEl("button", {
        cls: "vr-btn vr-btn-primary vr-btn-sync-full",
        text: "Mở Cài đặt Vault Relay"
      });
      openSettingsBtn.addEventListener("click", () => {
        this.close();
        this.host.openPluginSettings();
      });
      return;
    }

    // ─── 3-Step Visual Pipeline ───
    const stepsList = root.createDiv({ cls: "vr-steps-list" });
    this.renderStepCard(stepsList, "Bước 1 • GitHub", snap.step1);
    this.renderStepCard(stepsList, `Bước 2 • ${device.deviceLabel}`, snap.step2);
    this.renderStepCard(stepsList, "Bước 3 • Commit", snap.step3);

    // ─── Auto-Close Countdown Banner (when clean manual sync finishes) ───
    if (this.autoCloseTimer !== null && !this.userPinnedOpen && !snap.running) {
      const autoBar = root.createDiv({ cls: "vr-autoclose-bar" });
      autoBar.createSpan({ text: "Hoàn tất! Cửa sổ sẽ tự động đóng..." });
      const keepBtn = autoBar.createEl("button", {
        cls: "vr-btn",
        text: "Giữ mở"
      });
      keepBtn.addEventListener("click", () => {
        this.userPinnedOpen = true;
        this.cancelAutoClose();
        this.render();
      });
    }

    // ─── Conflict Resolution Cards (1-Tap Safe Resolution) ───
    if (conflicts.length > 0) {
      const conflictSec = root.createDiv({ cls: "vr-conflicts-section" });
      const heading = conflictSec.createDiv({ cls: "vr-section-heading" });
      const warnIcon = heading.createSpan({ attr: { "aria-hidden": "true" } });
      setIcon(warnIcon, "shield-alert");
      heading.createSpan({
        text: `${conflicts.length} file sửa đổi trùng lặp (đã tách bản sao an toàn, không mất chữ)`
      });

      for (const c of conflicts) {
        const card = conflictSec.createDiv({ cls: "vr-conflict-card" });
        card.createDiv({ cls: "vr-conflict-path", text: c.originalPath });
        card.createDiv({
          cls: "vr-conflict-sub",
          text: `Bản máy này đang lưu tại: ${c.conflictPath}`
        });

        const actions = card.createDiv({ cls: "vr-conflict-actions" });

        const keepLocalBtn = actions.createEl("button", {
          cls: "vr-btn vr-btn-primary",
          text: "Giữ máy này"
        });
        keepLocalBtn.addEventListener("click", () => {
          this.userPinnedOpen = true;
          this.cancelAutoClose();
          void this.host.handleConflictAction(c.id, "keep-local");
        });

        const keepRemoteBtn = actions.createEl("button", {
          cls: "vr-btn",
          text: "Giữ GitHub"
        });
        keepRemoteBtn.addEventListener("click", () => {
          this.userPinnedOpen = true;
          this.cancelAutoClose();
          void this.host.handleConflictAction(c.id, "keep-remote");
        });

        const openBothBtn = actions.createEl("button", {
          cls: "vr-btn",
          text: "Mở song song"
        });
        openBothBtn.addEventListener("click", () => {
          this.userPinnedOpen = true;
          this.cancelAutoClose();
          void this.host.handleConflictAction(c.id, "open-both").then(() => this.close());
        });
      }
    }

    // ─── Footer Controls ───
    const footer = root.createDiv({ cls: "vr-footer-actions" });
    const syncBtn = footer.createEl("button", {
      cls: `vr-btn ${snap.errorMessage ? "vr-btn-cta" : "vr-btn-primary"} vr-btn-sync-full`,
      text: snap.running ? "Đang đồng bộ..." : snap.errorMessage ? "Thử đồng bộ lại" : "Đồng bộ ngay"
    });
    syncBtn.disabled = snap.running;
    syncBtn.addEventListener("click", () => {
      this.userPinnedOpen = true;
      this.cancelAutoClose();
      void this.host.triggerSyncFromModal();
    });

    const closeBtn = footer.createEl("button", {
      cls: "vr-btn",
      text: "Đóng"
    });
    closeBtn.addEventListener("click", () => this.close());
  }

  private renderStepCard(container: HTMLElement, stepLabel: string, step: StepProgress): void {
    const card = container.createDiv({ cls: `vr-step-card is-${step.status}` });
    const iconEl = card.createDiv({ cls: "vr-step-icon", attr: { "aria-hidden": "true" } });
    setIcon(iconEl, statusIconName(step.status));

    const body = card.createDiv({ cls: "vr-step-body" });
    body.createDiv({ cls: "vr-step-tag", text: stepLabel });
    body.createDiv({ cls: "vr-step-headline", text: step.headline });
    body.createDiv({ cls: "vr-step-detail", text: step.detail });

    if (step.status === "running" && step.total && step.total > 0) {
      const ratio = Math.max(0.08, Math.min(1, (step.current ?? 0) / step.total));
      const track = body.createDiv({ cls: "vr-progress-track" });
      const fill = track.createDiv({ cls: "vr-progress-fill" });
      fill.style.transform = `scaleX(${ratio.toFixed(3)})`;
    }
  }

  private computeOverallBadge(
    snap: ThreeStepSnapshot,
    conflictCount: number,
    configured: boolean
  ): { label: string; cls: string } {
    if (!configured) return { label: "Cần cài đặt", cls: "is-warn" };
    if (snap.running) return { label: "Đang chạy", cls: "is-running" };
    if (snap.offline) return { label: "Ngoại tuyến", cls: "is-warn" };
    if (snap.errorMessage) return { label: "Gián đoạn", cls: "is-error" };
    if (conflictCount > 0) return { label: `${conflictCount} xung đột`, cls: "is-warn" };
    if (snap.finishedAt) return { label: "Hoàn tất", cls: "is-done" };
    return { label: "Sẵn sàng", cls: "" };
  }
}
