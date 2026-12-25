import { App, Modal, Notice, Platform, setIcon } from "obsidian";
import { parseRepoSlug } from "./crypto-git.ts";
import type {
  ConflictAction,
  ConflictRecord,
  DeviceLocalConfig,
  FirstSyncStrategy,
  MassConflictStrategy,
  MassDeleteStrategy,
  OverwriteRecord,
  SyncFileChange,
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
  getConflictQueue(): ConflictRecord[];
  openPluginSettings(): void;
  triggerSyncFromModal(
    firstSyncStrategy?: FirstSyncStrategy,
    massConflictStrategy?: MassConflictStrategy,
    massDeleteStrategy?: MassDeleteStrategy
  ): Promise<void>;
  handleResolveConflict(conflictId: string, action: ConflictAction): Promise<void>;
  handleBulkResolveConflicts(action: ConflictAction): Promise<void>;
  handleUndoOverwrite(overwriteId: string): Promise<void>;
  dismissOverwrite(overwriteId: string): Promise<void>;
  subscribeModal(listener: () => void): () => void;
  registerActiveModal?(modal: { close: () => void }): () => void;
}

interface ActiveSyncDomRefs {
  signature: string;
  linkIconEl: HTMLElement;
  stageBoxEl: HTMLElement;
  stageStepEls: HTMLElement[];
  trackWrapEl: HTMLElement;
  trackFillRectEl: SVGRectElement;
  statusTextEl: HTMLElement;
  fileListWrapEl: HTMLElement;
  fileListEl: HTMLElement | null;
  renderedChangesCount: number;
  syncBtnEl: HTMLButtonElement;
}

export class SyncPulseModal extends Modal {
  private readonly host: SyncPulseModalHost;
  private readonly autoStart: boolean;
  private unsubscribe: (() => void) | null = null;
  private unregisterModal: (() => void) | null = null;
  private autoCloseTimer: number | null = null;
  private userPinnedOpen = false;
  private scheduledFinishTs: number | null = null;
  private busyUndoId: string | null = null;
  private busyBulkAction = false;

  private draftRepo = "";
  private draftPat = "";
  private draftPersistence: TokenPersistence = "session-ram";
  private activeSyncDom: ActiveSyncDomRefs | null = null;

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
    this.unregisterModal = this.host.registerActiveModal?.(this) ?? null;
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
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.unregisterModal?.();
    this.unregisterModal = null;
    this.activeSyncDom = null;
    this.contentEl.empty();
  }

  private cancelAutoClose(): void {
    if (this.autoCloseTimer !== null) {
      window.clearTimeout(this.autoCloseTimer);
      this.autoCloseTimer = null;
    }
  }

  private maybeScheduleAutoClose(): void {
    if (!this.autoStart || this.userPinnedOpen) return;
    const snap = this.host.getSnapshot();
    const actionableConflicts = snap.conflicts.filter((c) => c.status !== "auto-merged");

    if (
      !snap.running &&
      snap.stage === "done" &&
      snap.finishedAt !== null &&
      snap.overwrites.length === 0 &&
      actionableConflicts.length === 0 &&
      snap.skippedLargePaths.length === 0 &&
      snap.caseCollisionPaths.length === 0 &&
      this.scheduledFinishTs !== snap.finishedAt
    ) {
      this.scheduledFinishTs = snap.finishedAt;
      this.cancelAutoClose();
      this.autoCloseTimer = window.setTimeout(() => {
        if (!this.userPinnedOpen) {
          this.close();
        }
      }, 1150);
      this.render();
    }
  }

  private computeActiveSyncSignature(
    snap: SyncSnapshot,
    overwrites: OverwriteRecord[],
    conflicts: ConflictRecord[]
  ): string {
    const showAutoClose = this.autoCloseTimer !== null && !this.userPinnedOpen && !snap.running;
    return [
      this.host.getRepoLabel(),
      this.host.getBranchLabel(),
      this.host.isCustomBranchLocked() ? "1" : "0",
      snap.caseCollisionPaths.join("|"),
      snap.skippedLargePaths.join("|"),
      overwrites.map((o) => `${o.id}:${this.busyUndoId === o.id ? "1" : "0"}`).join("|"),
      conflicts.map((c) => `${c.id}:${c.status}:${this.busyUndoId === c.id ? "1" : "0"}`).join("|"),
      this.busyBulkAction ? "1" : "0",
      showAutoClose ? "1" : "0"
    ].join("::");
  }

  private appendChangeRow(listEl: HTMLElement, ch: SyncFileChange): void {
    const row = listEl.createDiv({ cls: "vr-file-row" });
    const sym =
      ch.kind === "pull"
        ? "↓"
        : ch.kind === "push"
          ? "↑"
          : ch.kind === "merge"
            ? "⇄"
            : "−";
    const badgeCls =
      ch.kind === "pull"
        ? "is-pull"
        : ch.kind === "push"
          ? "is-push"
          : ch.kind === "merge"
            ? "is-merge"
            : "is-del";
    row.createSpan({ cls: `vr-file-badge ${badgeCls}`, text: sym });
    row.createSpan({ cls: "vr-file-path", text: ch.path });
    if (ch.kind === "trash") {
      row.createSpan({ cls: "vr-file-note", text: "in Trash" });
    } else if (ch.kind === "delete-remote") {
      row.createSpan({ cls: "vr-file-note", text: "removed" });
    } else if (ch.kind === "merge") {
      row.createSpan({ cls: "vr-file-note", text: "merged" });
    }
  }

  private updateActiveSyncInPlace(refs: ActiveSyncDomRefs, snap: SyncSnapshot): void {
    refs.linkIconEl.toggleClass("is-spinning", snap.running);
    setIcon(refs.linkIconEl, snap.running ? "refresh-cw" : "arrow-left-right");

    refs.stageBoxEl.toggleClass("is-error", snap.stage === "error");
    refs.stageBoxEl.toggleClass("is-offline", snap.stage === "offline");

    const rank = this.stageRank(snap.stage);
    refs.stageStepEls.forEach((stepEl, idx) => {
      const stepNum = idx + 1;
      stepEl.toggleClass("is-reached", rank >= stepNum);
      stepEl.toggleClass("is-current", snap.running && rank === stepNum);
    });

    const pct = snap.progressRatio !== null ? Math.round(Math.max(4, Math.min(100, snap.progressRatio * 100))) : 0;
    refs.trackWrapEl.setAttribute("aria-valuenow", String(pct));
    refs.trackFillRectEl.setAttribute("width", String(pct));
    refs.statusTextEl.setText(snap.statusLine);

    if (snap.changes.length === 0 && refs.fileListEl) {
      refs.fileListWrapEl.empty();
      refs.fileListEl = null;
      refs.renderedChangesCount = 0;
    } else if (snap.changes.length > 0) {
      if (!refs.fileListEl || snap.changes.length < refs.renderedChangesCount) {
        refs.fileListWrapEl.empty();
        refs.fileListEl = refs.fileListWrapEl.createDiv({ cls: "vr-file-list" });
        refs.renderedChangesCount = 0;
      }
      for (let i = refs.renderedChangesCount; i < snap.changes.length; i++) {
        this.appendChangeRow(refs.fileListEl, snap.changes[i]);
      }
      refs.renderedChangesCount = snap.changes.length;
    }

    refs.syncBtnEl.disabled = snap.running;
    refs.syncBtnEl.setText(snap.running ? "Syncing..." : "Sync now");
  }

  private render(): void {
    const snap = this.host.getSnapshot();
    const overwrites = this.host.getRecentOverwrites();
    const conflicts = this.host.getConflictQueue();
    const device = this.host.getDeviceConfig();
    const hasToken = this.host.hasToken();
    const configured = this.host.isConfigured();
    const pubBlocked = snap.publicRepoBlocked || this.host.isPublicRepoBlocked();

    const isNormalSyncView =
      configured &&
      !pubBlocked &&
      snap.stage !== "first-sync-choice" &&
      snap.stage !== "mass-conflict-choice" &&
      snap.stage !== "mass-delete-choice";
    if (isNormalSyncView && this.activeSyncDom) {
      const nextSig = this.computeActiveSyncSignature(snap, overwrites, conflicts);
      if (this.activeSyncDom.signature === nextSig) {
        this.updateActiveSyncInPlace(this.activeSyncDom, snap);
        return;
      }
    }

    const { contentEl } = this;
    contentEl.empty();
    this.activeSyncDom = null;

    const root = contentEl.createDiv({ cls: "vr-modal" });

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
      ? "Zero-Trust setup"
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
        text: "Manual Zero-Trust configuration"
      });
      box.createDiv({
        cls: "vr-qr-caption",
        text: "Outbound traffic is pinned strictly to https://api.github.com/repos/<owner>/<repo> (private only)."
      });

      box.createEl("label", {
        cls: "vr-field-label",
        text: "Private repository",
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
              ? "✓ Token armed in session RAM (write-only)"
              : "✓ Token armed on device (write-only)"
        });
        const clearBtn = armedRow.createEl("button", {
          cls: "vr-btn vr-btn-sm",
          text: "Wipe token"
        });
        clearBtn.addEventListener("click", () => {
          this.host.wipeToken();
          this.render();
        });
      } else {
        box.createEl("label", {
          cls: "vr-field-label",
          text: "Single-repo token (write-only)",
          attr: { for: "vr-zt-pat-input" }
        });
        const createdPatInput = box.createEl("input", {
          cls: "vr-pair-input",
          attr: {
            id: "vr-zt-pat-input",
            type: "password",
            placeholder: "github_pat_...",
            autocomplete: "off",
            spellcheck: "false"
          }
        });
        patInput = createdPatInput;
        createdPatInput.value = this.draftPat;
        createdPatInput.addEventListener("input", () => {
          this.draftPat = createdPatInput.value;
        });
      }

      box.createEl("label", {
        cls: "vr-field-label",
        text: "Token storage mode",
        attr: { for: "vr-zt-mode-select" }
      });
      const modeSelect = box.createEl("select", {
        cls: "vr-pair-input",
        attr: { id: "vr-zt-mode-select" }
      });
      modeSelect.createEl("option", {
        value: "session-ram",
        text: "Session RAM only — recommended (wipes on close)"
      });
      modeSelect.createEl("option", {
        value: "device-local",
        text: "Store token on this device (plaintext localStorage)"
      });
      modeSelect.value = this.draftPersistence;
      modeSelect.addEventListener("change", () => {
        this.draftPersistence = modeSelect.value as TokenPersistence;
        this.render();
      });

      if (this.draftPersistence === "device-local") {
        const warn = root.createDiv({ cls: "vr-advisory" });
        const wIcon = warn.createSpan({ cls: "vr-adv-icon", attr: { "aria-hidden": "true" } });
        setIcon(wIcon, "alert-triangle");
        warn.createSpan({
          text: "Device-local storage writes the PAT in plaintext inside Obsidian localStorage, which other installed community plugins in the same WebView can read."
        });
      }

      const footer = root.createDiv({ cls: "vr-footer" });
      const armBtn = footer.createEl("button", {
        cls: "vr-btn vr-btn-accent vr-btn-main",
        text: "Arm & sync"
      });
      armBtn.addEventListener("click", () => {
        void this.handleArmAndSync(hasToken, patInput);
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
      dHead.createSpan({ text: "Non-private repository blocked" });
      danger.createDiv({
        cls: "vr-danger-desc",
        text: `'${this.host.getRepoLabel()}' is not private. Zero-Trust Edition permanently forbids syncing notes to public repositories. Switch the repository to Private on GitHub first.`
      });
      const footer = root.createDiv({ cls: "vr-footer" });
      const setBtn = footer.createEl("button", {
        cls: "vr-btn vr-btn-main",
        text: "Open settings"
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
        text: `First sync check (${snap.firstSyncConflicts.length} note${snap.firstSyncConflicts.length > 1 ? "s" : ""})`
      });
      gBody.createDiv({
        text: "Both this vault and GitHub already contain notes. Choose how to align them for this first sync (replaced local copies move safely to Trash):"
      });

      const sampleList = root.createDiv({ cls: "vr-file-list" });
      for (const p of snap.firstSyncConflicts.slice(0, 6)) {
        const row = sampleList.createDiv({ cls: "vr-file-row" });
        row.createSpan({ cls: "vr-file-badge is-del", text: "⇄" });
        row.createSpan({ cls: "vr-file-path", text: p });
      }
      if (snap.firstSyncConflicts.length > 6) {
        const more = sampleList.createDiv({ cls: "vr-file-row" });
        more.createSpan({
          cls: "vr-file-note",
          text: `…and ${snap.firstSyncConflicts.length - 6} more`
        });
      }

      const footer = root.createDiv({ cls: "vr-footer" });
      const cloudBtn = footer.createEl("button", {
        cls: "vr-btn vr-btn-accent vr-btn-main",
        text: "Use cloud (replace local)"
      });
      cloudBtn.addEventListener("click", () => {
        void this.host.triggerSyncFromModal("prefer-cloud");
      });

      const mergeBtn = footer.createEl("button", {
        cls: "vr-btn vr-btn-main",
        text: "Merge both"
      });
      mergeBtn.addEventListener("click", () => {
        void this.host.triggerSyncFromModal("merge-both");
      });

      const localBtn = footer.createEl("button", {
        cls: "vr-btn vr-btn-main",
        text: "Push local (replace cloud)"
      });
      localBtn.addEventListener("click", () => {
        void this.host.triggerSyncFromModal("prefer-local");
      });
      return;
    }

    // ─── Tier 4: Mass-Overwrite Safety Gate (>= 5 simultaneous conflicts) ───
    if (snap.stage === "mass-conflict-choice") {
      this.userPinnedOpen = true;
      this.cancelAutoClose();

      const gate = root.createDiv({ cls: "vr-advisory" });
      const gIcon = gate.createSpan({ cls: "vr-adv-icon", attr: { "aria-hidden": "true" } });
      setIcon(gIcon, "shield-alert");
      const gBody = gate.createDiv();
      gBody.createDiv({
        cls: "vr-status-row",
        text: `Safety pause (${snap.massConflictPaths.length} notes edited on both sides)`
      });
      gBody.createDiv({
        text: "Another device updated several notes since your last sync. Choose how to resolve them (all replaced versions are backed up in .vault-relay/conflicts):"
      });

      const sampleList = root.createDiv({ cls: "vr-file-list" });
      for (const p of snap.massConflictPaths.slice(0, 6)) {
        const row = sampleList.createDiv({ cls: "vr-file-row" });
        row.createSpan({ cls: "vr-file-badge is-merge", text: "⇄" });
        row.createSpan({ cls: "vr-file-path", text: p });
      }
      if (snap.massConflictPaths.length > 6) {
        const more = sampleList.createDiv({ cls: "vr-file-row" });
        more.createSpan({
          cls: "vr-file-note",
          text: `…and ${snap.massConflictPaths.length - 6} more`
        });
      }

      const footer = root.createDiv({ cls: "vr-footer" });
      const mergeBtn = footer.createEl("button", {
        cls: "vr-btn vr-btn-accent vr-btn-main",
        text: "Smart merge & backup"
      });
      mergeBtn.addEventListener("click", () => {
        void this.host.triggerSyncFromModal(undefined, "smart-merge");
      });

      const cloudBtn = footer.createEl("button", {
        cls: "vr-btn vr-btn-main",
        text: "Use cloud for all"
      });
      cloudBtn.addEventListener("click", () => {
        void this.host.triggerSyncFromModal(undefined, "prefer-cloud");
      });

      const localBtn = footer.createEl("button", {
        cls: "vr-btn vr-btn-main",
        text: "Push this device for all"
      });
      localBtn.addEventListener("click", () => {
        void this.host.triggerSyncFromModal(undefined, "prefer-local");
      });
      return;
    }

    // ─── Tier 4b: Mass-Delete Safety Gate (Remote Deletions / Local Trashing) ───
    if (snap.stage === "mass-delete-choice") {
      this.userPinnedOpen = true;
      this.cancelAutoClose();

      const allDeletePaths = [
        ...snap.massDeleteRemotePaths.map((p) => ({ path: p, note: "delete on GitHub" })),
        ...snap.massDeleteLocalPaths.map((p) => ({ path: p, note: "move to Trash" }))
      ];

      const gate = root.createDiv({ cls: "vr-danger-banner" });
      const gTitle = gate.createDiv({ cls: "vr-danger-title" });
      const gIcon = gTitle.createSpan({ attr: { "aria-hidden": "true" } });
      setIcon(gIcon, "octagon-alert");
      gTitle.createSpan({
        text: `Mass-delete safety pause (${allDeletePaths.length} note${allDeletePaths.length > 1 ? "s" : ""})`
      });
      gate.createDiv({
        cls: "vr-danger-desc",
        text: snap.errorMessage || "A large number of deletions were detected. Confirm before proceeding."
      });

      const sampleList = root.createDiv({ cls: "vr-file-list" });
      for (const item of allDeletePaths.slice(0, 6)) {
        const row = sampleList.createDiv({ cls: "vr-file-row" });
        row.createSpan({ cls: "vr-file-badge is-del", text: "−" });
        row.createSpan({ cls: "vr-file-path", text: item.path });
        row.createSpan({ cls: "vr-file-note", text: item.note });
      }
      if (allDeletePaths.length > 6) {
        const more = sampleList.createDiv({ cls: "vr-file-row" });
        more.createSpan({
          cls: "vr-file-note",
          text: `…and ${allDeletePaths.length - 6} more`
        });
      }

      const footer = root.createDiv({ cls: "vr-footer" });
      const restoreBtn = footer.createEl("button", {
        cls: "vr-btn vr-btn-accent vr-btn-main",
        text: "Restore / keep files"
      });
      restoreBtn.addEventListener("click", () => {
        void this.host.triggerSyncFromModal(undefined, undefined, "restore-all");
      });

      const confirmBtn = footer.createEl("button", {
        cls: "vr-btn vr-btn-main",
        text: "Confirm delete"
      });
      confirmBtn.addEventListener("click", () => {
        void this.host.triggerSyncFromModal(undefined, undefined, "confirm-delete");
      });

      const cancelBtn = footer.createEl("button", {
        cls: "vr-btn",
        text: "Cancel"
      });
      cancelBtn.addEventListener("click", () => {
        this.close();
      });
      return;
    }

    // ─── 2. Plain-English 3-Stage Track (Check · Sync · Saved) ───
    const stageCls =
      snap.stage === "error" ? " is-error" : snap.stage === "offline" ? " is-offline" : "";
    const stageBox = root.createDiv({ cls: `vr-stage-box${stageCls}` });

    const stepsRow = stageBox.createDiv({ cls: "vr-stage-steps" });
    const rank = this.stageRank(snap.stage);
    const step1 = this.renderStageLabel(stepsRow, "Check", 1, rank, snap.running);
    const step2 = this.renderStageLabel(stepsRow, "Sync", 2, rank, snap.running);
    const step3 = this.renderStageLabel(stepsRow, "Saved", 3, rank, snap.running);

    const pct = snap.progressRatio !== null ? Math.round(Math.max(4, Math.min(100, snap.progressRatio * 100))) : 0;
    const track = stageBox.createDiv({
      cls: "vr-track",
      attr: {
        role: "progressbar",
        "aria-valuemin": "0",
        "aria-valuemax": "100",
        "aria-valuenow": String(pct)
      }
    });
    const svgTrack = track.createSvg("svg", {
      cls: "vr-track-svg",
      attr: {
        viewBox: "0 0 100 4",
        preserveAspectRatio: "none",
        "aria-hidden": "true"
      }
    });
    const fillRect = svgTrack.createSvg("rect", {
      cls: "vr-track-fill",
      attr: {
        x: "0",
        y: "0",
        width: String(pct),
        height: "4"
      }
    });

    const statusRow = stageBox.createDiv({ cls: "vr-status-row" });
    const statusTextEl = statusRow.createSpan({ text: snap.statusLine });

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

    // ─── 3. Incremental Changed File Feed ───
    const fileListWrapEl = root.createDiv();
    let fileListEl: HTMLElement | null = null;
    if (snap.changes.length > 0) {
      fileListEl = fileListWrapEl.createDiv({ cls: "vr-file-list" });
      for (const ch of snap.changes) {
        this.appendChangeRow(fileListEl, ch);
      }
    }

    // ─── 4. Unified Conflict & Restore Section (Zero External Browser Calls) ───
    const actionableConflicts = conflicts.filter((c) => c.status !== "auto-merged");
    const autoMergedConflicts = conflicts.filter((c) => c.status === "auto-merged");
    const conflictPathSet = new Set(actionableConflicts.map((c) => c.path));
    const legacyOverwrites = overwrites.filter((o) => !conflictPathSet.has(o.path));

    if (actionableConflicts.length > 0 || legacyOverwrites.length > 0) {
      const totalCount = actionableConflicts.length + legacyOverwrites.length;
      const owWrap = root.createDiv({ cls: "vr-overwrite-list" });
      owWrap.createDiv({
        cls: "vr-overwrite-label",
        text: `${totalCount} conflict${totalCount > 1 ? "s" : ""} backed up (tap a version or keep both)`
      });

      if (actionableConflicts.length > 1) {
        const bulkBar = owWrap.createDiv({ cls: "vr-bulk-bar" });
        const keepLocalAllBtn = bulkBar.createEl("button", {
          cls: "vr-btn vr-btn-sm",
          text: this.busyBulkAction ? "..." : "Keep local all"
        });
        keepLocalAllBtn.disabled = this.busyBulkAction || snap.running;
        keepLocalAllBtn.addEventListener("click", () => {
          void this.handleBulkResolve("keep-local");
        });

        const useCloudAllBtn = bulkBar.createEl("button", {
          cls: "vr-btn vr-btn-sm vr-btn-accent",
          text: this.busyBulkAction ? "..." : "Use cloud all"
        });
        useCloudAllBtn.disabled = this.busyBulkAction || snap.running;
        useCloudAllBtn.addEventListener("click", () => {
          void this.handleBulkResolve("use-cloud");
        });

        const keepBothAllBtn = bulkBar.createEl("button", {
          cls: "vr-btn vr-btn-sm",
          text: this.busyBulkAction ? "..." : "Keep both all"
        });
        keepBothAllBtn.disabled = this.busyBulkAction || snap.running;
        keepBothAllBtn.addEventListener("click", () => {
          void this.handleBulkResolve("keep-both");
        });
      }

      for (const rec of actionableConflicts) {
        const row = owWrap.createDiv({ cls: "vr-overwrite-row" });
        const head = row.createDiv({ cls: "vr-conflict-head" });
        head.createSpan({
          cls: "vr-overwrite-name",
          text: rec.reason === "delete-vs-modify" ? `− ${rec.path}` : rec.path
        });
        head.createSpan({
          cls: "vr-conflict-meta",
          text: this.describeConflictRecord(rec)
        });

        const btns = row.createDiv({ cls: "vr-overwrite-btns" });
        const isBusy = this.busyUndoId === rec.id || this.busyBulkAction;

        const localBtn = btns.createEl("button", {
          cls: "vr-btn vr-btn-sm",
          text: isBusy ? "..." : "Keep local"
        });
        localBtn.disabled = isBusy || snap.running;
        localBtn.addEventListener("click", () => {
          void this.handleResolve(rec.id, "keep-local");
        });

        const cloudBtn = btns.createEl("button", {
          cls: "vr-btn vr-btn-sm vr-btn-accent",
          text: isBusy ? "..." : "Use cloud"
        });
        cloudBtn.disabled = isBusy || snap.running;
        cloudBtn.addEventListener("click", () => {
          void this.handleResolve(rec.id, "use-cloud");
        });

        const bothBtn = btns.createEl("button", {
          cls: "vr-btn vr-btn-sm",
          text: isBusy ? "..." : "Keep both"
        });
        bothBtn.disabled = isBusy || snap.running;
        bothBtn.addEventListener("click", () => {
          void this.handleResolve(rec.id, "keep-both");
        });

        const dismissBtn = btns.createEl("button", {
          cls: "vr-btn vr-btn-sm",
          text: "×",
          attr: { "aria-label": "Dismiss" }
        });
        dismissBtn.addEventListener("click", () => {
          this.userPinnedOpen = true;
          this.cancelAutoClose();
          void this.host.handleResolveConflict(rec.id, "dismiss");
        });
      }

      for (const rec of legacyOverwrites) {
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
        undoBtn.addEventListener("click", () => {
          void this.handleUndo(rec.id);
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

    // ─── Collapsible 1-Tap Undo for Clean Auto-Merged Notes ───
    if (autoMergedConflicts.length > 0) {
      const details = root.createEl("details", { cls: "vr-details vr-merge-undo" });
      details.createEl("summary", {
        text: `Auto-merged ${autoMergedConflicts.length} note${autoMergedConflicts.length > 1 ? "s" : ""} (undo available)`
      });
      for (const rec of autoMergedConflicts) {
        const row = details.createDiv({ cls: "vr-overwrite-row" });
        row.createSpan({ cls: "vr-overwrite-name", text: rec.path });
        const btns = row.createDiv({ cls: "vr-overwrite-btns" });
        const isBusy = this.busyUndoId === rec.id;

        const localBtn = btns.createEl("button", {
          cls: "vr-btn vr-btn-sm",
          text: isBusy ? "..." : "Use local"
        });
        localBtn.disabled = isBusy || snap.running;
        localBtn.addEventListener("click", () => {
          void this.handleResolve(rec.id, "keep-local");
        });

        const cloudBtn = btns.createEl("button", {
          cls: "vr-btn vr-btn-sm",
          text: isBusy ? "..." : "Use cloud"
        });
        cloudBtn.disabled = isBusy || snap.running;
        cloudBtn.addEventListener("click", () => {
          void this.handleResolve(rec.id, "use-cloud");
        });

        const dismissBtn = btns.createEl("button", {
          cls: "vr-btn vr-btn-sm",
          text: "×",
          attr: { "aria-label": "Dismiss" }
        });
        dismissBtn.addEventListener("click", () => {
          void this.host.handleResolveConflict(rec.id, "dismiss");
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
      text: snap.running ? "Syncing..." : "Sync now"
    });
    syncBtn.disabled = snap.running;
    syncBtn.addEventListener("click", () => {
      this.userPinnedOpen = true;
      this.cancelAutoClose();
      void this.host.triggerSyncFromModal();
    });

    this.activeSyncDom = {
      signature: this.computeActiveSyncSignature(snap, overwrites, conflicts),
      linkIconEl: linkIcon,
      stageBoxEl: stageBox,
      stageStepEls: [step1, step2, step3],
      trackWrapEl: track,
      trackFillRectEl: fillRect,
      statusTextEl,
      fileListWrapEl,
      fileListEl,
      renderedChangesCount: snap.changes.length,
      syncBtnEl: syncBtn
    };
  }

  private describeConflictRecord(rec: ConflictRecord): string {
    const statusLabel =
      rec.status === "pending-choice"
        ? "Paused — choose version"
        : rec.winner === "cloud"
          ? "Using cloud (local backed up)"
          : "Using local (cloud backed up)";
    switch (rec.reason) {
      case "overlapping-edit":
        return `${statusLabel} • overlapping lines`;
      case "yaml-invalid":
        return `${statusLabel} • frontmatter check`;
      case "non-markdown":
        return `${statusLabel} • binary or structured file`;
      case "delete-vs-modify":
        return rec.cloudSha === null
          ? `${statusLabel} • deleted on cloud, edited locally`
          : `${statusLabel} • deleted locally, edited on cloud`;
      case "missing-base":
        return `${statusLabel} • base version unavailable`;
      default:
        return statusLabel;
    }
  }

  private async handleArmAndSync(hasToken: boolean, patInput: HTMLInputElement | null): Promise<void> {
    const slug = parseRepoSlug(this.draftRepo);
    if (!slug) {
      new Notice("Enter a valid owner/repo repository slug.");
      return;
    }
    if (!hasToken && !this.draftPat.trim()) {
      new Notice("Paste your fine-grained single-repo PAT.");
      return;
    }
    const secretToArm = hasToken ? null : this.draftPat.trim();
    this.draftPat = "";
    if (patInput) {
      patInput.value = "";
    }
    await this.host.configureManualCredentials(slug.normalized, secretToArm, this.draftPersistence);
    void this.host.triggerSyncFromModal();
  }

  private async handleResolve(conflictId: string, action: ConflictAction): Promise<void> {
    this.userPinnedOpen = true;
    this.cancelAutoClose();
    this.busyUndoId = conflictId;
    this.render();
    try {
      await this.host.handleResolveConflict(conflictId, action);
    } finally {
      this.busyUndoId = null;
      this.render();
    }
  }

  private async handleBulkResolve(action: ConflictAction): Promise<void> {
    this.userPinnedOpen = true;
    this.cancelAutoClose();
    this.busyBulkAction = true;
    this.render();
    try {
      await this.host.handleBulkResolveConflicts(action);
    } finally {
      this.busyBulkAction = false;
      this.render();
    }
  }

  private async handleUndo(overwriteId: string): Promise<void> {
    this.userPinnedOpen = true;
    this.cancelAutoClose();
    this.busyUndoId = overwriteId;
    this.render();
    try {
      await this.host.handleUndoOverwrite(overwriteId);
    } finally {
      this.busyUndoId = null;
      this.render();
    }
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
  ): HTMLElement {
    const isCurrent = running && rank === stepNum;
    const isReached = rank >= stepNum;
    const cls = `vr-stage-step${isReached ? " is-reached" : ""}${isCurrent ? " is-current" : ""}`;
    const el = parent.createSpan({ cls });
    el.createSpan({ cls: "vr-step-dot" });
    el.createSpan({ text: label });
    return el;
  }
}
