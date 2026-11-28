import { App, Modal, Notice, Platform, setIcon } from "obsidian";
import {
  type DeviceFlowPollResult,
  type DeviceFlowStart,
  FINE_GRAINED_PAT_URL,
  GITHUB_NEW_PRIVATE_REPO_URL,
  GITHUB_OAUTH_APP_NEW_URL,
  GITHUB_SIGNUP_URL,
  OBSIDIAN_HOMEPAGE_URL,
  type UserRepoSummary,
  VaultRelayError,
  buildGitHubAppInstallUrl,
  buildPrefilledGitHubAppUrl,
  generateSuggestedAppSlug,
  parseAppSlugInput
} from "./github-api.ts";
import type {
  DeviceLocalConfig,
  FirstSyncStrategy,
  OverwriteRecord,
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
  hasToken(): boolean;
  isConfigured(): boolean;
  openPluginSettings(): void;
  triggerSyncFromModal(firstSyncStrategy?: FirstSyncStrategy): Promise<void>;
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

  // Inline Zero-Settings Onboarding State
  private flow: DeviceFlowStart | null = null;
  private startingFlow = false;
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private pollCancelled = false;
  private loadingRepos = false;
  private reposLoadedOnce = false;
  private availableRepos: UserRepoSummary[] = [];
  private tempClientId = "";
  private tempAppSlug = "";
  private useInlinePat = false;
  private tempManualPat = "";
  private savingManualPat = false;
  private focusHandler: (() => void) | null = null;

  constructor(app: App, host: SyncPulseModalHost, autoStart: boolean) {
    super(app);
    this.host = host;
    this.autoStart = autoStart;
    this.tempAppSlug = host.getDeviceConfig().githubAppSlug || generateSuggestedAppSlug();
  }

  onOpen(): void {
    this.modalEl.addClass("vr-sync-dialog");
    this.unsubscribe = this.host.subscribeModal(() => {
      this.render();
      this.maybeScheduleAutoClose();
    });

    // Auto-refresh repos when user returns from GitHub browser tab after installing/creating repo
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
    this.stopPolling();
    if (this.focusHandler) {
      window.removeEventListener("focus", this.focusHandler);
      this.focusHandler = null;
    }
    if (this.unsubscribe) {
      this.unsubscribe();
      this.unsubscribe = null;
    }
    this.contentEl.empty();
  }

  private stopPolling(): void {
    this.pollCancelled = true;
    if (this.pollTimer !== null) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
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

  private async launchOneClickLogin(): Promise<void> {
    this.startingFlow = true;
    this.render();
    try {
      const flow = await this.host.beginDeviceFlow();
      this.flow = flow;
      try {
        await navigator.clipboard.writeText(flow.userCode);
        new Notice(`Code ${flow.userCode} copied — paste on GitHub & click Authorize.`);
      } catch {
        // Clipboard blocked on some mobile browsers
      }
      window.open(flow.verificationUri, "_blank");
      this.beginPollingDeviceFlow(flow);
    } catch (err) {
      if (err instanceof VaultRelayError && err.kind === "rate-limit") {
        this.useInlinePat = true;
      }
      new Notice(err instanceof Error ? err.message : String(err));
    } finally {
      this.startingFlow = false;
      this.render();
    }
  }

  private beginPollingDeviceFlow(flow: DeviceFlowStart): void {
    this.stopPolling();
    this.pollCancelled = false;
    let waitSec = flow.interval;

    const tick = async () => {
      if (this.pollCancelled || !this.flow) return;
      try {
        const res = await this.host.pollDeviceFlowStep(flow.deviceCode);
        if (this.pollCancelled) return;
        if (res.status === "authorized") {
          this.flow = null;
          await this.refreshReposForOnboarding(true);
          return;
        }
        if (res.status === "slow_down") {
          waitSec = res.interval;
        }
        this.pollTimer = setTimeout(tick, waitSec * 1000);
      } catch (err) {
        this.flow = null;
        new Notice(err instanceof Error ? err.message : String(err));
        this.render();
      }
    };

    this.pollTimer = setTimeout(tick, waitSec * 1000);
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
        : "Sign in"
      : this.host.isCustomBranchLocked()
        ? `${this.host.getRepoLabel()}:${this.host.getBranchLabel()}`
        : this.host.getRepoLabel();
    repoPill.createSpan({ cls: "vr-mono", text: repoText });

    // ═══════════════════════════════════════════════════════════════════════
    // ONBOARDING STEP A: Not Signed In Yet (Self-Owned App or Inline Token)
    // ═══════════════════════════════════════════════════════════════════════
    if (!hasToken) {
      if (this.useInlinePat) {
        const patBox = root.createDiv({ cls: "vr-stage-box" });
        patBox.createDiv({
          cls: "vr-status-row",
          text: "Single-Repo Personal Token (No hourly limit)"
        });
        patBox.createDiv({
          cls: "vr-qr-caption",
          text: "On GitHub: select 'Only select repositories' → your 1 private vault → Permissions: Contents (Read and write)."
        });
        const openTokenBtn = patBox.createEl("button", {
          cls: "vr-btn",
          text: "1. Open GitHub Token Page ↗"
        });
        openTokenBtn.addEventListener("click", () => {
          window.open(FINE_GRAINED_PAT_URL, "_blank");
        });

        const patInput = patBox.createEl("input", {
          cls: "vr-pair-input",
          attr: {
            type: "password",
            placeholder: "2. Paste token (github_pat_...)",
            autocomplete: "off"
          }
        });
        patInput.value = this.tempManualPat;
        patInput.addEventListener("input", () => {
          this.tempManualPat = patInput.value;
        });

        const footer = root.createDiv({ cls: "vr-footer" });
        const savePatBtn = footer.createEl("button", {
          cls: "vr-btn vr-btn-accent vr-btn-main",
          text: this.savingManualPat ? "Connecting..." : "Save Token & Continue"
        });
        savePatBtn.disabled = this.savingManualPat;
        savePatBtn.addEventListener("click", async () => {
          if (!this.tempManualPat.trim()) {
            new Notice("Paste your github_pat_... token first.");
            return;
          }
          this.savingManualPat = true;
          this.render();
          try {
            await this.host.saveManualTokenFromOnboarding(this.tempManualPat.trim());
            this.tempManualPat = "";
            this.useInlinePat = false;
            await this.refreshReposForOnboarding(true);
          } catch (err) {
            new Notice(err instanceof Error ? err.message : String(err));
          } finally {
            this.savingManualPat = false;
            this.render();
          }
        });

        const backBtn = footer.createEl("button", {
          cls: "vr-btn",
          text: "← App Login"
        });
        backBtn.addEventListener("click", () => {
          this.useInlinePat = false;
          this.render();
        });
        return;
      }

      if (!this.host.hasEffectiveClientId()) {
        const box = root.createDiv({ cls: "vr-stage-box" });
        box.createDiv({
          cls: "vr-status-row",
          text: "One-time Personal Client ID setup (30s)"
        });
        box.createDiv({
          cls: "vr-qr-caption",
          text: "Create a personal OAuth App (1A) or Single-Repo GitHub App (1B) on your own GitHub account, then paste its Client ID:"
        });

        const formBtns = box.createDiv({ cls: "vr-inline-create" });
        const oauthBtn = formBtns.createEl("button", {
          cls: "vr-btn vr-btn-sm vr-btn-accent",
          text: "1A. OAuth App Form ↗"
        });
        oauthBtn.addEventListener("click", () => {
          window.open(GITHUB_OAUTH_APP_NEW_URL, "_blank");
        });

        const openPreBtn = formBtns.createEl("button", {
          cls: "vr-btn vr-btn-sm",
          text: "1B. Pre-filled GitHub App ↗"
        });
        openPreBtn.addEventListener("click", () => {
          window.open(buildPrefilledGitHubAppUrl(this.tempAppSlug), "_blank");
        });

        const copyHomeBtn = formBtns.createEl("button", {
          cls: "vr-btn vr-btn-sm",
          text: "Copy https://obsidian.md"
        });
        copyHomeBtn.addEventListener("click", async () => {
          try {
            await navigator.clipboard.writeText(OBSIDIAN_HOMEPAGE_URL);
            new Notice(`Copied ${OBSIDIAN_HOMEPAGE_URL}`);
          } catch {
            new Notice(OBSIDIAN_HOMEPAGE_URL);
          }
        });

        const guide = box.createEl("details", { cls: "vr-details" });
        guide.createEl("summary", {
          text: "What to fill in on GitHub (Name, URL, Checkboxes)"
        });
        const steps = guide.createEl("ol", { cls: "vr-guide-list" });
        const addStep = (b: string, t: string) => {
          const li = steps.createEl("li");
          li.createEl("strong", { text: b });
          li.createSpan({ text: ` ${t}` });
        };
        addStep("Application name:", "Any name you want (e.g. My Vault Relay).");
        addStep("Homepage URL & Redirect URI:", "https://obsidian.md (leave Wildcard UNCHECKED ☐).");
        addStep("☑ Enable Device Flow:", "CHECK THIS BOX (leave 'Expire tokens' UNCHECKED ☐).");
        addStep("Register & Copy:", "Click Register → copy ONLY Client ID (Ov23li... or Iv23li...).");

        const idInput = box.createEl("input", {
          cls: "vr-pair-input",
          attr: {
            type: "text",
            placeholder: "2. Paste Client ID (Ov23li... or Iv23li...)"
          }
        });
        idInput.value = this.tempClientId;
        const slugInput = box.createEl("input", {
          cls: "vr-pair-input",
          attr: {
            type: "text",
            placeholder: "GitHub App slug (only for Iv... apps; ignored for Ov...)"
          }
        });
        slugInput.value = this.tempAppSlug;
        slugInput.style.display = this.tempClientId.trim().startsWith("Ov") ? "none" : "";
        slugInput.addEventListener("input", () => {
          this.tempAppSlug = slugInput.value;
        });

        idInput.addEventListener("input", () => {
          this.tempClientId = idInput.value;
          slugInput.style.display = this.tempClientId.trim().startsWith("Ov") ? "none" : "";
        });

        const footer = root.createDiv({ cls: "vr-footer" });
        const saveAndLoginBtn = footer.createEl("button", {
          cls: "vr-btn vr-btn-accent vr-btn-main",
          text: "Save & Sign in with GitHub"
        });
        saveAndLoginBtn.addEventListener("click", () => {
          if (!this.tempClientId.trim()) {
            new Notice("Paste your Ov23li... or Iv23li... Client ID first.");
            return;
          }
          const cleanSlug = parseAppSlugInput(this.tempAppSlug);
          this.host.saveClientIdFromOnboarding(this.tempClientId.trim(), cleanSlug);
          void this.launchOneClickLogin();
        });

        const pairBtn = footer.createEl("button", {
          cls: "vr-btn",
          text: "Pair QR"
        });
        pairBtn.addEventListener("click", () => {
          this.close();
          this.host.openPairReceiveModal();
        });

        const altRow = root.createDiv({ cls: "vr-autoclose-hint" });
        altRow.createSpan({ text: "Prefer a direct token?" });
        const patLink = altRow.createEl("button", {
          cls: "vr-link-btn",
          text: "Paste Single-Repo Token →"
        });
        patLink.addEventListener("click", () => {
          this.useInlinePat = true;
          this.render();
        });
        return;
      }

      if (this.flow) {
        const codeBox = root.createDiv({ cls: "vr-device-code-box" });
        codeBox.createDiv({
          cls: "vr-qr-caption",
          text: "Code copied! Paste it on GitHub and click Authorize:"
        });
        codeBox.createDiv({ cls: "vr-user-code", text: this.flow.userCode });
        const actRow = codeBox.createDiv({ cls: "vr-inline-create" });
        const reopenBtn = actRow.createEl("button", {
          cls: "vr-btn vr-btn-accent",
          text: "Copy & Open GitHub ↗"
        });
        reopenBtn.addEventListener("click", async () => {
          if (!this.flow) return;
          try {
            await navigator.clipboard.writeText(this.flow.userCode);
          } catch {
            // Ignore clipboard restriction
          }
          window.open(this.flow.verificationUri, "_blank");
        });
        const cancelBtn = actRow.createEl("button", { cls: "vr-btn", text: "Cancel" });
        cancelBtn.addEventListener("click", () => {
          this.stopPolling();
          this.flow = null;
          this.render();
        });
        return;
      }

      const mainLoginBtn = root.createEl("button", {
        cls: "vr-btn vr-btn-accent",
        text: this.startingFlow ? "Opening GitHub..." : "Sign in with GitHub"
      });
      mainLoginBtn.disabled = this.startingFlow;
      mainLoginBtn.addEventListener("click", () => {
        void this.launchOneClickLogin();
      });

      const pairRow = root.createDiv({ cls: "vr-autoclose-hint" });
      const pairLink = pairRow.createEl("button", {
        cls: "vr-link-btn",
        text: "Pair via QR Code →"
      });
      pairLink.addEventListener("click", () => {
        this.close();
        this.host.openPairReceiveModal();
      });

      const patLink = pairRow.createEl("button", {
        cls: "vr-link-btn",
        text: "Use Single-Repo Token →"
      });
      patLink.addEventListener("click", () => {
        this.useInlinePat = true;
        this.render();
      });

      const newBox = root.createDiv({ cls: "vr-stage-box" });
      newBox.createDiv({ cls: "vr-qr-caption", text: "First time on GitHub?" });
      const newLinks = newBox.createDiv({ cls: "vr-footer" });
      const signupBtn = newLinks.createEl("button", {
        cls: "vr-btn vr-btn-sm vr-btn-main",
        text: "1. Create Account ↗"
      });
      signupBtn.addEventListener("click", () => window.open(GITHUB_SIGNUP_URL, "_blank"));

      const createRepoBtn = newLinks.createEl("button", {
        cls: "vr-btn vr-btn-sm vr-btn-main",
        text: "2. Create Private Repo ↗"
      });
      createRepoBtn.addEventListener("click", () =>
        window.open(GITHUB_NEW_PRIVATE_REPO_URL, "_blank")
      );
      return;
    }

    // ═══════════════════════════════════════════════════════════════════════
    // ONBOARDING STEP B: Signed In -> Pick Private Repository Right Here
    // ═══════════════════════════════════════════════════════════════════════
    if (!configured) {
      const usesGitHubApp =
        device.pat.startsWith("ghu_") || device.oauthClientId.trim().startsWith("Iv");

      const box = root.createDiv({ cls: "vr-stage-box" });
      box.createDiv({
        cls: "vr-status-row",
        text: this.loadingRepos ? "Loading your repositories..." : "Choose your Private Vault repository"
      });

      if (this.availableRepos.length > 0) {
        const selectEl = box.createEl("select", { cls: "vr-pair-input" });
        selectEl.createEl("option", { value: "", text: "Select a repository..." });
        for (const r of this.availableRepos) {
          selectEl.createEl("option", {
            value: r.fullName,
            text: `${r.fullName} (${r.isPrivate ? "Private" : "PUBLIC ⚠"})`
          });
        }
        selectEl.addEventListener("change", async () => {
          const val = selectEl.value;
          if (!val) return;
          const picked = this.availableRepos.find((x) => x.fullName === val);
          await this.host.selectRepository(val, picked?.defaultBranch, picked?.isPrivate);
          if (this.autoStart && picked?.isPrivate !== false) {
            void this.host.triggerSyncFromModal();
          } else {
            this.render();
          }
        });
      } else if (this.reposLoadedOnce) {
        box.createDiv({
          cls: "vr-qr-caption",
          text: usesGitHubApp
            ? "Grant your GitHub App access to 1 private vault repository on GitHub (auto-detects when you return here):"
            : "Create an empty Private repository on GitHub, then click Reload Repositories:"
        });
      }

      const actions = root.createDiv({ cls: "vr-footer" });
      if (usesGitHubApp) {
        const grantBtn = actions.createEl("button", {
          cls: "vr-btn vr-btn-accent vr-btn-main",
          text: "Choose Repo on GitHub ↗"
        });
        grantBtn.addEventListener("click", () => {
          window.open(buildGitHubAppInstallUrl(device.githubAppSlug), "_blank");
        });
      } else {
        const reloadBtn = actions.createEl("button", {
          cls: "vr-btn vr-btn-accent vr-btn-main",
          text: this.loadingRepos ? "Loading..." : "Reload Repositories"
        });
        reloadBtn.disabled = this.loadingRepos;
        reloadBtn.addEventListener("click", () => {
          void this.refreshReposForOnboarding(true);
        });
      }

      const newRepoBtn = actions.createEl("button", {
        cls: "vr-btn",
        text: "+ New Repo ↗"
      });
      newRepoBtn.addEventListener("click", () => {
        window.open(GITHUB_NEW_PRIVATE_REPO_URL, "_blank");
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
        text: "Both this Vault and GitHub already contain notes with the same name. Choose which copy wins for this first sync (replaced local copies are kept safely in Obsidian Trash):"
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
