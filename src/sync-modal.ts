import { App, Modal, Notice, Platform, setIcon } from "obsidian";
import {
  CLASSIC_ONE_CLICK_TOKEN_URL,
  type DeviceFlowPollResult,
  type DeviceFlowStart,
  FINE_GRAINED_PAT_URL,
  GITHUB_NEW_PRIVATE_REPO_URL,
  GITHUB_SIGNUP_URL,
  type UserRepoSummary,
  buildGitHubAppInstallUrl,
  generateSuggestedAppSlug,
  parseAppSlugInput
} from "./github-api.ts";
import {
  DeviceFlowController,
  renderClientIdGuide,
  renderDeviceCodeCard,
  renderPublicRepoBanner
} from "./onboarding-ui.ts";
import type {
  ConflictAction,
  ConflictRecord,
  DeviceLocalConfig,
  FirstSyncStrategy,
  MassConflictStrategy,
  OverwriteRecord,
  SyncFileChange,
  SyncSnapshot
} from "./types.ts";

export interface SyncPulseModalHost {
  getRepoLabel(): string;
  getBranchLabel(): string;
  isCustomBranchLocked(): boolean;
  isPublicRepoBlocked(): boolean;
  getDeviceConfig(): DeviceLocalConfig;
  hasEffectiveClientId(): boolean;
  saveClientIdFromOnboarding(clientId: string, appSlug?: string): void;
  saveManualTokenFromOnboarding(pat: string): Promise<void>;
  beginDeviceFlow(): Promise<DeviceFlowStart>;
  pollDeviceFlowStep(deviceCode: string): Promise<DeviceFlowPollResult>;
  fetchAccessibleRepos(): Promise<UserRepoSummary[]>;
  selectRepository(fullName: string, defaultBranch?: string, isPrivate?: boolean): Promise<void>;
  openPairReceiveModal(): void;
  getSnapshot(): SyncSnapshot;
  getRecentOverwrites(): OverwriteRecord[];
  getConflictQueue(): ConflictRecord[];
  hasToken(): boolean;
  isConfigured(): boolean;
  openPluginSettings(): void;
  triggerSyncFromModal(
    firstSyncStrategy?: FirstSyncStrategy,
    massConflictStrategy?: MassConflictStrategy
  ): Promise<void>;
  handleResolveConflict(conflictId: string, action: ConflictAction): Promise<void>;
  handleBulkResolveConflicts(action: ConflictAction): Promise<void>;
  handleUndoOverwrite(overwriteId: string): Promise<void>;
  dismissOverwrite(overwriteId: string): Promise<void>;
  openCommitOnGitHub(commitSha: string): void;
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
  private readonly deviceFlowCtl: DeviceFlowController;
  private unsubscribe: (() => void) | null = null;
  private unregisterModal: (() => void) | null = null;
  private autoCloseTimer: number | null = null;
  private userPinnedOpen = false;
  private scheduledFinishTs: number | null = null;
  private busyUndoId: string | null = null;
  private busyBulkAction = false;

  private onboardingTab: "token" | "oauth" = "token";
  private oauthGuideOpen: boolean | null = null;
  private loadingRepos = false;
  private reposLoadedOnce = false;
  private availableRepos: UserRepoSummary[] = [];
  private tempClientId = "";
  private tempAppSlug = "";
  private tempManualPat = "";
  private savingManualPat = false;
  private focusHandler: (() => void) | null = null;

  private activeSyncDom: ActiveSyncDomRefs | null = null;

  constructor(app: App, host: SyncPulseModalHost, autoStart: boolean) {
    super(app);
    this.host = host;
    this.autoStart = autoStart;
    this.deviceFlowCtl = new DeviceFlowController(host);
    this.onboardingTab = host.hasEffectiveClientId() ? "oauth" : "token";
    this.tempClientId = host.getDeviceConfig().oauthClientId || "";
    this.tempAppSlug = host.getDeviceConfig().githubAppSlug || generateSuggestedAppSlug();
  }

  onOpen(): void {
    this.modalEl.addClass("vr-sync-dialog");
    this.unregisterModal = this.host.registerActiveModal?.(this) ?? null;
    this.unsubscribe = this.host.subscribeModal(() => {
      this.render();
      this.maybeScheduleAutoClose();
    });

    this.focusHandler = () => {
      if (this.host.hasToken() && !this.host.isConfigured() && !this.loadingRepos) {
        void this.refreshReposForOnboarding(true);
      }
    };
    window.addEventListener("focus", this.focusHandler);

    if (this.host.hasToken() && !this.host.isConfigured()) {
      void this.refreshReposForOnboarding(false);
    }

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
    this.deviceFlowCtl.stop();
    if (this.focusHandler) {
      window.removeEventListener("focus", this.focusHandler);
      this.focusHandler = null;
    }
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

  private async refreshReposForOnboarding(autoPickSingle: boolean): Promise<void> {
    this.loadingRepos = true;
    this.render();
    try {
      this.availableRepos = await this.host.fetchAccessibleRepos();
      this.reposLoadedOnce = true;
      const privateRepos = this.availableRepos.filter((r) => r.isPrivate);
      if (autoPickSingle && this.availableRepos.length === 1 && privateRepos.length === 1) {
        const only = privateRepos[0];
        await this.host.selectRepository(only.fullName, only.defaultBranch, true);
        if (this.autoStart) {
          void this.host.triggerSyncFromModal();
        }
      }
    } catch {
      // Keep UI calm if offline
    } finally {
      this.loadingRepos = false;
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
      hasToken &&
      configured &&
      !pubBlocked &&
      snap.stage !== "first-sync-choice" &&
      snap.stage !== "mass-conflict-choice";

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
      ? hasToken
        ? "Select repository"
        : "Connect GitHub"
      : this.host.isCustomBranchLocked()
        ? `${this.host.getRepoLabel()}:${this.host.getBranchLabel()}`
        : this.host.getRepoLabel();
    repoPill.createSpan({ cls: "vr-mono", text: repoText });

    // ═══════════════════════════════════════════════════════════════════════
    // ONBOARDING STEP A: Single-Repo Token (Recommended) vs OAuth App
    // ═══════════════════════════════════════════════════════════════════════
    if (!hasToken) {
      if (this.deviceFlowCtl.flow) {
        renderDeviceCodeCard(root, this.deviceFlowCtl, () => this.render());
        return;
      }

      const seg = root.createDiv({ cls: "vr-seg-bar" });
      const tokTab = seg.createEl("button", {
        cls: `vr-seg-btn${this.onboardingTab === "token" ? " is-active" : ""}`,
        text: "Single-repo token"
      });
      tokTab.addEventListener("click", () => {
        this.onboardingTab = "token";
        this.render();
      });

      const oauthTab = seg.createEl("button", {
        cls: `vr-seg-btn${this.onboardingTab === "oauth" ? " is-active" : ""}`,
        text: "OAuth App (8-char code)"
      });
      oauthTab.addEventListener("click", () => {
        this.onboardingTab = "oauth";
        this.render();
      });

      if (this.onboardingTab === "token") {
        const patBox = root.createDiv({ cls: "vr-stage-box" });
        patBox.createDiv({
          cls: "vr-status-row",
          text: "Connect with a single-repo token (recommended)"
        });
        patBox.createDiv({
          cls: "vr-qr-caption",
          text: "Grant 'Contents: Read and write' on only 1 private repository. Classic fallback grants access to all repositories on your account:"
        });

        const tokenBtns = patBox.createDiv({ cls: "vr-inline-create" });
        const fineBtn = tokenBtns.createEl("button", {
          cls: "vr-btn vr-btn-sm vr-btn-accent",
          text: "Single-repo token ↗"
        });
        fineBtn.addEventListener("click", () => {
          window.open(FINE_GRAINED_PAT_URL, "_blank");
        });

        const classicBtn = tokenBtns.createEl("button", {
          cls: "vr-btn vr-btn-sm",
          text: "Classic token (all repos) ↗"
        });
        classicBtn.addEventListener("click", () => {
          window.open(CLASSIC_ONE_CLICK_TOKEN_URL, "_blank");
        });

        patBox.createEl("label", {
          cls: "vr-field-label",
          text: "Paste token",
          attr: { for: "vr-modal-pat-input" }
        });
        const patInput = patBox.createEl("input", {
          cls: "vr-pair-input",
          attr: {
            id: "vr-modal-pat-input",
            type: "password",
            placeholder: "github_pat_... or ghp_...",
            autocomplete: "off",
            spellcheck: "false"
          }
        });
        patInput.value = this.tempManualPat;
        patInput.addEventListener("input", () => {
          this.tempManualPat = patInput.value;
        });

        const footer = root.createDiv({ cls: "vr-footer" });
        const savePatBtn = footer.createEl("button", {
          cls: "vr-btn vr-btn-accent vr-btn-main",
          text: this.savingManualPat ? "Connecting..." : "Connect GitHub"
        });
        savePatBtn.disabled = this.savingManualPat;
        savePatBtn.addEventListener("click", () => {
          void this.handleConnectManualPat();
        });

        const pairBtn = footer.createEl("button", {
          cls: "vr-btn",
          text: "Pair from laptop (QR)"
        });
        pairBtn.addEventListener("click", () => {
          this.close();
          this.host.openPairReceiveModal();
        });

        const newLinks = root.createDiv({ cls: "vr-autoclose-hint" });
        newLinks.createSpan({ text: "New to GitHub?" });
        const quickNew = newLinks.createDiv();
        const signupBtn = quickNew.createEl("button", {
          cls: "vr-link-btn",
          text: "Create account ↗"
        });
        signupBtn.addEventListener("click", () => window.open(GITHUB_SIGNUP_URL, "_blank"));
        const repoNewBtn = quickNew.createEl("button", {
          cls: "vr-link-btn",
          text: "Create private repo ↗"
        });
        repoNewBtn.addEventListener("click", () =>
          window.open(GITHUB_NEW_PRIVATE_REPO_URL, "_blank")
        );
        return;
      }

      // ─── Tab 2: OAuth App / GitHub App (Device Flow) ───
      const box = root.createDiv({ cls: "vr-stage-box" });
      box.createDiv({
        cls: "vr-status-row",
        text: this.host.hasEffectiveClientId()
          ? "Sign in with an 8-character code"
          : "Personal OAuth or GitHub App Client ID"
      });

      const guideOpen = this.oauthGuideOpen ?? !this.host.hasEffectiveClientId();
      renderClientIdGuide(box, {
        open: guideOpen,
        onToggle: (isOpen) => {
          this.oauthGuideOpen = isOpen;
        },
        ensureAppSlug: () => this.tempAppSlug
      });

      box.createEl("label", {
        cls: "vr-field-label",
        text: "Client ID",
        attr: { for: "vr-modal-client-id" }
      });
      const idInput = box.createEl("input", {
        cls: "vr-pair-input",
        attr: {
          id: "vr-modal-client-id",
          type: "text",
          placeholder: "Ov23li... or Iv23li..."
        }
      });
      idInput.value = this.tempClientId;

      const slugLabel = box.createEl("label", {
        cls: "vr-field-label",
        text: "GitHub App slug (only for Iv... apps)",
        attr: { for: "vr-modal-app-slug" }
      });
      const slugInput = box.createEl("input", {
        cls: "vr-pair-input",
        attr: {
          id: "vr-modal-app-slug",
          type: "text",
          placeholder: "vault-relay-xxxxx"
        }
      });
      slugInput.value = this.tempAppSlug;

      const syncSlugVisibility = () => {
        const hideSlug = this.tempClientId.trim().startsWith("Ov");
        slugLabel.toggleClass("vr-hidden", hideSlug);
        slugInput.toggleClass("vr-hidden", hideSlug);
      };
      syncSlugVisibility();

      slugInput.addEventListener("input", () => {
        this.tempAppSlug = slugInput.value;
      });
      idInput.addEventListener("input", () => {
        this.tempClientId = idInput.value;
        syncSlugVisibility();
      });

      const footer = root.createDiv({ cls: "vr-footer" });
      const saveAndLoginBtn = footer.createEl("button", {
        cls: "vr-btn vr-btn-accent vr-btn-main",
        text: this.deviceFlowCtl.starting ? "Opening GitHub..." : "Sign in with GitHub"
      });
      saveAndLoginBtn.disabled = this.deviceFlowCtl.starting;
      saveAndLoginBtn.addEventListener("click", () => {
        if (!this.tempClientId.trim()) {
          new Notice("Paste your Ov23li... or Iv23li... Client ID first.");
          return;
        }
        const cleanSlug = parseAppSlugInput(this.tempAppSlug);
        this.host.saveClientIdFromOnboarding(this.tempClientId.trim(), cleanSlug);
        void this.deviceFlowCtl.start({
          onUpdate: () => this.render(),
          onAuthorized: async () => {
            await this.refreshReposForOnboarding(true);
          },
          onRateLimitFallback: () => {
            this.onboardingTab = "token";
          }
        });
      });

      const pairBtn = footer.createEl("button", {
        cls: "vr-btn",
        text: "Pair QR"
      });
      pairBtn.addEventListener("click", () => {
        this.close();
        this.host.openPairReceiveModal();
      });
      return;
    }

    // ═══════════════════════════════════════════════════════════════════════
    // ONBOARDING STEP B: Signed In -> Pick Private Repository
    // ═══════════════════════════════════════════════════════════════════════
    if (!configured) {
      const usesGitHubApp =
        device.pat.startsWith("ghu_") || device.oauthClientId.trim().startsWith("Iv");

      const box = root.createDiv({ cls: "vr-stage-box" });
      box.createDiv({
        cls: "vr-status-row",
        text: this.loadingRepos ? "Loading your repositories..." : "Choose your private vault repository"
      });

      if (this.availableRepos.length > 0) {
        box.createEl("label", {
          cls: "vr-field-label",
          text: "Private repository",
          attr: { for: "vr-modal-repo-select" }
        });
        const selectEl = box.createEl("select", {
          cls: "vr-pair-input",
          attr: { id: "vr-modal-repo-select" }
        });
        selectEl.createEl("option", { value: "", text: "Select a repository..." });
        for (const r of this.availableRepos) {
          selectEl.createEl("option", {
            value: r.fullName,
            text: `${r.fullName} (${r.isPrivate ? "Private" : "PUBLIC ⚠"})`
          });
        }
        selectEl.addEventListener("change", () => {
          void this.handleSelectRepo(selectEl.value);
        });
      } else if (this.reposLoadedOnce) {
        box.createDiv({
          cls: "vr-qr-caption",
          text: usesGitHubApp
            ? "Grant your GitHub App access to 1 private vault repository on GitHub (auto-detects when you return here):"
            : "Create an empty private repository on GitHub, then click Reload repositories:"
        });
      }

      const actions = root.createDiv({ cls: "vr-footer" });
      if (usesGitHubApp) {
        const grantBtn = actions.createEl("button", {
          cls: "vr-btn vr-btn-accent vr-btn-main",
          text: "Choose repo on GitHub ↗"
        });
        grantBtn.addEventListener("click", () => {
          window.open(buildGitHubAppInstallUrl(device.githubAppSlug), "_blank");
        });
      } else {
        const reloadBtn = actions.createEl("button", {
          cls: "vr-btn vr-btn-accent vr-btn-main",
          text: this.loadingRepos ? "Loading..." : "Reload repositories"
        });
        reloadBtn.disabled = this.loadingRepos;
        reloadBtn.addEventListener("click", () => {
          void this.refreshReposForOnboarding(true);
        });
      }

      const newRepoBtn = actions.createEl("button", {
        cls: "vr-btn",
        text: "New private repo ↗"
      });
      newRepoBtn.addEventListener("click", () => {
        window.open(GITHUB_NEW_PRIVATE_REPO_URL, "_blank");
      });
      return;
    }

    // ─── Public Repository Safety Gate ───
    if (pubBlocked) {
      renderPublicRepoBanner(
        root,
        this.host.getRepoLabel(),
        "Switch it to Private on GitHub, or explicitly allow public sync in Settings → Advanced."
      );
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

    // ─── One-Time First-Sync Safety Gate (Populated 2nd Device) ───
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
        text: "Both this vault and GitHub already contain notes with the same name. Choose which copy wins for this first sync (replaced local copies are kept safely in Trash):"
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
        text: "Use cloud version"
      });
      cloudBtn.addEventListener("click", () => {
        void this.host.triggerSyncFromModal("prefer-cloud");
      });

      const localBtn = footer.createEl("button", {
        cls: "vr-btn vr-btn-main",
        text: "Push this device"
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

    // ─── 3. Incremental Changed File Feed ───
    const fileListWrapEl = root.createDiv();
    let fileListEl: HTMLElement | null = null;
    if (snap.changes.length > 0) {
      fileListEl = fileListWrapEl.createDiv({ cls: "vr-file-list" });
      for (const ch of snap.changes) {
        this.appendChangeRow(fileListEl, ch);
      }
    }

    // ─── 4. Unified Conflict & Restore Section (Deduplicated) ───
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

        if (rec.commitSha) {
          const ghBtn = btns.createEl("button", {
            cls: "vr-btn vr-btn-sm",
            text: "History"
          });
          ghBtn.addEventListener("click", () => {
            this.userPinnedOpen = true;
            this.cancelAutoClose();
            if (rec.commitSha) this.host.openCommitOnGitHub(rec.commitSha);
          });
        }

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
        return `${statusLabel} • deleted locally, edited on cloud`;
      case "missing-base":
        return `${statusLabel} • base version unavailable`;
      default:
        return statusLabel;
    }
  }

  private async handleConnectManualPat(): Promise<void> {
    if (!this.tempManualPat.trim()) {
      new Notice("Paste your GitHub token first.");
      return;
    }
    this.savingManualPat = true;
    this.render();
    try {
      await this.host.saveManualTokenFromOnboarding(this.tempManualPat.trim());
      this.tempManualPat = "";
      await this.refreshReposForOnboarding(true);
    } catch (err) {
      new Notice(err instanceof Error ? err.message : String(err));
    } finally {
      this.savingManualPat = false;
      this.render();
    }
  }

  private async handleSelectRepo(val: string): Promise<void> {
    if (!val) return;
    const picked = this.availableRepos.find((x) => x.fullName === val);
    await this.host.selectRepository(val, picked?.defaultBranch, picked?.isPrivate);
    if (this.autoStart && picked?.isPrivate !== false) {
      void this.host.triggerSyncFromModal();
    } else {
      this.render();
    }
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
