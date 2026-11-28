import { App, Modal, Notice, Platform, setIcon } from "obsidian";
import { parseRepoSlug } from "./crypto-git.ts";
import type {
  DeviceLocalConfig,
  FirstSyncStrategy,
  OverwriteRecord,
  SyncSnapshot,
  TokenPersistence
} from "./types.ts";

export interface SyncPulseModalHost {
  getRepoLabel(): string;
  getBranchLabel(): string;
  isCustomBranchLocked(): boolean;
  isPublicRepoBlocked(): boolean;
  getDeviceConfig(): DeviceLocalConfig;
  hasToken(): boolean;
  isConfigured(): boolean;
  configureManualCredentials(
    repoSlug: string,
    newPat: string | null,
    persistence: TokenPersistence
  ): Promise<void>;
  wipeToken(): void;
  getSnapshot(): SyncSnapshot;
  getRecentOverwrites(): OverwriteRecord[];
  openPluginSettings(): void;
  triggerSyncFromModal(firstSyncStrategy?: FirstSyncStrategy): Promise<void>;
  handleUndoOverwrite(overwriteId: string): Promise<void>;
  dismissOverwrite(overwriteId: string): Promise<void>;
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

  // Ephemeral write-only manual setup fields (never pre-populated with stored PAT)
  private draftRepo = "";
  private draftPat = "";
  private draftPersistence: TokenPersistence = "device-local";

  constructor(app: App, host: SyncPulseModalHost, autoStart: boolean) {
    super(app);
    this.host = host;
    this.autoStart = autoStart;
    const currentRepo = host.getRepoLabel();
    this.draftRepo = currentRepo === "owner/repo" ? "" : currentRepo;
    this.draftPersistence = host.getDeviceConfig().tokenPersistence;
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
    this.draftPat = "";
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
      snap.caseCollisionPaths.length === 0 &&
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
    const hasToken = this.host.hasToken();
    const configured = this.host.isConfigured();
    const pubBlocked = snap.publicRepoBlocked || this.host.isPublicRepoBlocked();

    // ─── 1. Topology Strip: [ Device ] ⇄ [ 🔒 owner/repo ] ───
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
    const lockIcon = repoPill.createSpan({ attr: { "aria-hidden": "true" } });
    setIcon(lockIcon, "shield-check");
    const repoText = !configured
      ? "Zero-Trust Setup"
      : this.host.isCustomBranchLocked()
        ? `${this.host.getRepoLabel()}:${this.host.getBranchLabel()}`
        : this.host.getRepoLabel();
    repoPill.createSpan({ cls: "vr-mono", text: repoText });

    // ═══════════════════════════════════════════════════════════════════════
    // MANUAL ZERO-TRUST ARMING (No OAuth, No Auto-Discovery, Write-Only PAT)
    // ═══════════════════════════════════════════════════════════════════════
    if (!configured) {
      const box = root.createDiv({ cls: "vr-stage-box" });
      box.createDiv({
        cls: "vr-status-row",
        text: "Manual Zero-Trust Configuration"
      });
      box.createDiv({
        cls: "vr-qr-caption",
        text: "Outbound traffic is pinned strictly to https://api.github.com/repos/<owner>/<repo> (Private only)."
      });

      box.createEl("label", {
        cls: "vr-field-label",
        text: "Private Repository",
        attr: { for: "vr-zt-repo-input" }
      });
      const repoInput = box.createEl("input", {
        cls: "vr-pair-input",
        attr: {
          id: "vr-zt-repo-input",
          type: "text",
          placeholder: "owner/private-vault",
          autocomplete: "off",
          spellcheck: "false"
        }
      });
      repoInput.value = this.draftRepo;
      repoInput.addEventListener("input", () => {
        this.draftRepo = repoInput.value;
      });

      let patInput: HTMLInputElement | null = null;
      if (hasToken) {
        const armedRow = box.createDiv({ cls: "vr-status-row" });
        armedRow.createSpan({
          text:
            device.tokenPersistence === "session-ram"
              ? "✓ Token armed in Session RAM (write-only)"
              : "✓ Token armed on device (write-only)"
        });
        const clearBtn = armedRow.createEl("button", {
          cls: "vr-btn vr-btn-sm",
          text: "Wipe Token"
        });
        clearBtn.addEventListener("click", () => {
          this.host.wipeToken();
          this.render();
        });
      } else {
        box.createEl("label", {
          cls: "vr-field-label",
          text: "Single-Repo Token (Write-only)",
          attr: { for: "vr-zt-pat-input" }
        });
        patInput = box.createEl("input", {
          cls: "vr-pair-input",
          attr: {
            id: "vr-zt-pat-input",
            type: "password",
            placeholder: "github_pat_...",
            autocomplete: "off",
            spellcheck: "false"
          }
        });
        patInput.value = this.draftPat;
        patInput.addEventListener("input", () => {
          this.draftPat = patInput!.value;
        });
      }

      box.createEl("label", {
        cls: "vr-field-label",
        text: "Token Storage Mode",
        attr: { for: "vr-zt-mode-select" }
      });
      const modeSelect = box.createEl("select", {
        cls: "vr-pair-input",
        attr: { id: "vr-zt-mode-select" }
      });
      modeSelect.createEl("option", {
        value: "device-local",
        text: "Store token on this device (never in Vault)"
      });
      modeSelect.createEl("option", {
        value: "session-ram",
        text: "Session RAM only (wipes when Obsidian closes)"
      });
      modeSelect.value = this.draftPersistence;
      modeSelect.addEventListener("change", () => {
        this.draftPersistence = modeSelect.value as TokenPersistence;
      });

      const footer = root.createDiv({ cls: "vr-footer" });
      const armBtn = footer.createEl("button", {
        cls: "vr-btn vr-btn-accent vr-btn-main",
        text: "Arm & Sync"
      });
      armBtn.addEventListener("click", async () => {
        const slug = parseRepoSlug(this.draftRepo);
        if (!slug) {
          new Notice("Enter a valid owner/repo repository slug.");
          return;
        }
        if (!hasToken && !this.draftPat.trim()) {
          new Notice("Paste your Fine-grained Single-Repo PAT.");
          return;
        }
        const secretToArm = hasToken ? null : this.draftPat.trim();
        this.draftPat = "";
        if (patInput) {
          patInput.value = "";
        }
        await this.host.configureManualCredentials(
          slug.normalized,
          secretToArm,
          this.draftPersistence
        );
        void this.host.triggerSyncFromModal();
      });

      const settingsBtn = footer.createEl("button", {
        cls: "vr-btn",
        text: "Settings"
      });
      settingsBtn.addEventListener("click", () => {
        this.close();
        this.host.openPluginSettings();
      });
      return;
    }

    // ─── Permanent Public Repository Lock (Zero Override) ───
    if (pubBlocked) {
      const danger = root.createDiv({ cls: "vr-danger-banner" });
      const dHead = danger.createDiv({ cls: "vr-danger-title" });
      const alertIcon = dHead.createSpan({ attr: { "aria-hidden": "true" } });
      setIcon(alertIcon, "octagon-alert");
      dHead.createSpan({ text: "Zero-Trust Lock: Non-Private Repository Blocked" });
      danger.createDiv({
        cls: "vr-danger-desc",
        text: `'${this.host.getRepoLabel()}' is NOT Private. Zero-Trust Edition permanently forbids syncing notes to public repositories. Switch the repository to Private on GitHub first.`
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

    // ─── One-Time First-Sync Safety Gate ───
    if (snap.stage === "first-sync-choice") {
      this.userPinnedOpen = true;
      this.cancelAutoClose();

      const gate = root.createDiv({ cls: "vr-advisory" });
      const gIcon = gate.createSpan({ cls: "vr-adv-icon", attr: { "aria-hidden": "true" } });
      setIcon(gIcon, "shield-alert");
      const gBody = gate.createDiv();
      gBody.createDiv({
        cls: "vr-status-row",
        text: `First sync check (${snap.firstSyncConflicts.length} differing note${snap.firstSyncConflicts.length > 1 ? "s" : ""})`
      });
      gBody.createDiv({
        text: "Both this Vault and GitHub already contain notes with the same name. Choose which copy wins for this first sync (replaced local copies move safely to Obsidian Trash):"
      });

      const sampleList = root.createDiv({ cls: "vr-file-list" });
      for (const p of snap.firstSyncConflicts.slice(0, 6)) {
        const row = sampleList.createDiv({ cls: "vr-file-row" });
        row.createSpan({ cls: "vr-file-badge is-del", text: "⇄" });
        row.createSpan({ cls: "vr-file-path", text: p });
      }

      const footer = root.createDiv({ cls: "vr-footer" });
      const cloudBtn = footer.createEl("button", {
        cls: "vr-btn vr-btn-accent vr-btn-main",
        text: "Use Cloud Version"
      });
      cloudBtn.addEventListener("click", () => {
        void this.host.triggerSyncFromModal("prefer-cloud");
      });

      const localBtn = footer.createEl("button", {
        cls: "vr-btn vr-btn-main",
        text: "Push This Device"
      });
      localBtn.addEventListener("click", () => {
        void this.host.triggerSyncFromModal("prefer-local");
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

    // ─── Cross-OS Case-Collision & Oversized File Advisories ───
    if (snap.caseCollisionPaths.length > 0) {
      const warn = root.createDiv({ cls: "vr-advisory" });
      const wIcon = warn.createSpan({ cls: "vr-adv-icon", attr: { "aria-hidden": "true" } });
      setIcon(wIcon, "alert-triangle");
      warn.createSpan({
        text: `Skipped case-duplicate filename(s) to prevent cross-OS overwrite: ${snap.caseCollisionPaths.slice(0, 3).join(", ")}. Rename one copy.`
      });
    }

    if (snap.skippedLargePaths.length > 0) {
      const warn = root.createDiv({ cls: "vr-advisory" });
      const wIcon = warn.createSpan({ cls: "vr-adv-icon", attr: { "aria-hidden": "true" } });
      setIcon(wIcon, "alert-triangle");
      warn.createSpan({
        text: `Skipped ${snap.skippedLargePaths.length} file(s) over size limit: ${snap.skippedLargePaths.slice(0, 2).join(", ")}.`
      });
    }

    // ─── 3. Calm Changed File Feed ───
    if (snap.changes.length > 0) {
      const list = root.createDiv({ cls: "vr-file-list" });
      for (const ch of snap.changes) {
        const row = list.createDiv({ cls: "vr-file-row" });
        const sym = ch.kind === "pull" ? "↓" : ch.kind === "push" ? "↑" : "−";
        const badgeCls =
          ch.kind === "pull" ? "is-pull" : ch.kind === "push" ? "is-push" : "is-del";
        row.createSpan({ cls: `vr-file-badge ${badgeCls}`, text: sym });
        row.createSpan({ cls: "vr-file-path", text: ch.path });
        if (ch.kind === "trash") {
          row.createSpan({ cls: "vr-file-note", text: "in Trash" });
        } else if (ch.kind === "delete-remote") {
          row.createSpan({ cls: "vr-file-note", text: "removed" });
        }
      }
    }

    // ─── 4. Plain-English Restore Bar (Zero External Browser Calls) ───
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
          text: rec.action === "deleted" ? `− ${rec.path}` : rec.path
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
