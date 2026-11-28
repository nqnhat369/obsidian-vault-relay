import { App, Notice, PluginSettingTab, Setting, setIcon } from "obsidian";
import { parseRepoSlug } from "./crypto-git.ts";
import type { DeviceFlowStart, RepoAccessReport, UserRepoSummary } from "./github-api.ts";
import type VaultRelayPlugin from "./main.ts";
import type { AuthMethod, TriggerMode } from "./types.ts";

const FINE_GRAINED_PAT_URL = "https://github.com/settings/personal-access-tokens/new";
const NEW_OAUTH_APP_URL = "https://github.com/settings/applications/new";

export class VaultRelaySettingTab extends PluginSettingTab {
  private readonly plugin: VaultRelayPlugin;
  private healthResult: { ok: boolean; text: string } | null = null;
  private testingConnection = false;
  private showToken = false;

  private reposLoading = false;
  private loadedRepos: UserRepoSummary[] = [];
  private showCreateRepoRow = false;
  private newRepoName = "my-obsidian-vault";
  private creatingRepo = false;

  private deviceFlow: DeviceFlowStart | null = null;
  private deviceFlowStarting = false;
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private pollCancelled = false;

  constructor(app: App, plugin: VaultRelayPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  hide(): void {
    this.stopDeviceFlowPolling();
  }

  private stopDeviceFlowPolling(): void {
    this.pollCancelled = true;
    if (this.pollTimer !== null) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
  }

  private setAuthMethod(method: AuthMethod): void {
    this.stopDeviceFlowPolling();
    this.deviceFlow = null;
    this.plugin.deviceConfig.authMethod = method;
    this.plugin.saveDeviceConfig();
    this.display();
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();

    const root = containerEl.createDiv({ cls: "vr-settings" });
    const authMethod = this.plugin.deviceConfig.authMethod;
    const hasToken = this.plugin.deviceConfig.pat.trim().length > 0;

    // ═══════════════════════════════════════════════════════════════════════
    // CARD 1: GitHub Authentication (Default: Sign in with GitHub + Security Warning)
    // ═══════════════════════════════════════════════════════════════════════
    const authCard = root.createDiv({ cls: "vr-card" });
    const authHead = authCard.createDiv({ cls: "vr-card-head" });
    const authTitle = authHead.createEl("h3", { cls: "vr-card-title" });
    const keyIcon = authTitle.createSpan({ attr: { "aria-hidden": "true" } });
    setIcon(keyIcon, "key-round");
    authTitle.createSpan({ text: "1. GitHub Account" });
    authHead.createSpan({ cls: "vr-tag", text: "Stored on this device only" });

    // Segmented Switcher: Default = Sign in with GitHub | Safer = Single-Repo Token
    const seg = authCard.createDiv({ cls: "vr-seg-bar" });
    const oauthBtn = seg.createEl("button", {
      cls: `vr-seg-btn${authMethod === "oauth-device" ? " is-active" : ""}`,
      text: "Sign in with GitHub (Default)"
    });
    oauthBtn.addEventListener("click", () => this.setAuthMethod("oauth-device"));

    const patBtn = seg.createEl("button", {
      cls: `vr-seg-btn${authMethod === "manual-pat" ? " is-active" : ""}`,
      text: "Single-Repo Token (Safer)"
    });
    patBtn.addEventListener("click", () => this.setAuthMethod("manual-pat"));

    if (authMethod === "oauth-device") {
      // Clear Security Warning + Recommendation to use Single-Repo Token
      const adv = authCard.createDiv({ cls: "vr-advisory" });
      const warnIcon = adv.createSpan({ cls: "vr-adv-icon", attr: { "aria-hidden": "true" } });
      setIcon(warnIcon, "shield-alert");
      const advBody = adv.createDiv();
      advBody.createEl("strong", { text: "Security Warning: " });
      advBody.createSpan({
        text: "Sign in with GitHub (and automatic repo listing/creation) grants broad 'repo' read/write access across all your repositories. For stronger security, we recommend "
      });
      const switchLink = advBody.createEl("button", {
        cls: "vr-link-btn",
        text: "Single-Repo Token (Safer)"
      });
      switchLink.addEventListener("click", () => this.setAuthMethod("manual-pat"));
      advBody.createSpan({ text: " so your token can only touch 1 fixed private repository." });

      if (hasToken && this.plugin.deviceConfig.githubUserLogin) {
        new Setting(authCard)
          .setName(`Signed in as @${this.plugin.deviceConfig.githubUserLogin}`)
          .setDesc("Connected via GitHub Device Flow on this device")
          .addButton((btn) =>
            btn.setButtonText("Sign out").onClick(() => {
              this.plugin.deviceConfig.pat = "";
              this.plugin.deviceConfig.githubUserLogin = "";
              this.plugin.saveDeviceConfig();
              this.loadedRepos = [];
              this.plugin.refreshStatusPill();
              this.display();
            })
          );
      } else {
        new Setting(authCard)
          .setName("GitHub OAuth Client ID")
          .setDesc("Your own GitHub OAuth App Client ID (with 'Enable Device Flow' checked — zero third-party app servers)")
          .addText((text) =>
            text
              .setPlaceholder("Ov23li...")
              .setValue(this.plugin.deviceConfig.oauthClientId)
              .onChange((val) => {
                this.plugin.deviceConfig.oauthClientId = val.trim();
                this.plugin.saveDeviceConfig();
              })
          )
          .addExtraButton((btn) =>
            btn
              .setIcon("external-link")
              .setTooltip("Register free OAuth App on GitHub")
              .onClick(() => window.open(NEW_OAUTH_APP_URL, "_blank"))
          );

        if (!this.deviceFlow) {
          new Setting(authCard)
            .setName("Authorize with GitHub")
            .setDesc("Generates a one-time 8-character code to approve in your browser")
            .addButton((btn) =>
              btn
                .setButtonText(this.deviceFlowStarting ? "Starting..." : "Sign in with GitHub")
                .setCta()
                .setDisabled(this.deviceFlowStarting)
                .onClick(async () => {
                  this.deviceFlowStarting = true;
                  this.display();
                  try {
                    this.deviceFlow = await this.plugin.beginDeviceFlow();
                    this.startPollingLoop();
                  } catch (err) {
                    new Notice(err instanceof Error ? err.message : String(err));
                  } finally {
                    this.deviceFlowStarting = false;
                    this.display();
                  }
                })
            );
        } else {
          const codeBox = authCard.createDiv({ cls: "vr-device-code-box" });
          codeBox.createDiv({ cls: "vr-qr-caption", text: "Enter this code on GitHub to authorize:" });
          codeBox.createDiv({ cls: "vr-user-code", text: this.deviceFlow.userCode });
          const actRow = codeBox.createDiv({ cls: "vr-inline-create" });
          const openBtn = actRow.createEl("button", {
            cls: "vr-btn vr-btn-accent",
            text: "Copy Code & Open GitHub ↗"
          });
          openBtn.addEventListener("click", async () => {
            if (!this.deviceFlow) return;
            try {
              await navigator.clipboard.writeText(this.deviceFlow.userCode);
            } catch {
              // Clipboard unavailable
            }
            window.open(this.deviceFlow.verificationUri, "_blank");
          });

          const cancelBtn = actRow.createEl("button", {
            cls: "vr-btn",
            text: "Cancel"
          });
          cancelBtn.addEventListener("click", () => {
            this.stopDeviceFlowPolling();
            this.deviceFlow = null;
            this.display();
          });
        }
      }
    } else {
      // Single-Repo Manual PAT Mode — Concise, Complete 3-Step Guide
      const ol = authCard.createEl("ol", { cls: "vr-guide-list" });
      const li1 = ol.createEl("li");
      li1.createEl("strong", { text: "Repository access: " });
      li1.createSpan({ text: "Choose 'Only select repositories' and pick your 1 fixed private vault repo." });

      const li2 = ol.createEl("li");
      li2.createEl("strong", { text: "Permissions: " });
      li2.createSpan({ text: "Open Repository permissions → set Contents to Read and write (leave everything else Off)." });

      const li3 = ol.createEl("li");
      li3.createEl("strong", { text: "Paste below: " });
      li3.createSpan({ text: "Generate the token and paste it into the field below." });

      const tokenSetting = new Setting(authCard)
        .setName("Single-Repo Token")
        .setDesc("Fine-grained PAT locked to 1 private repository");

      tokenSetting.addText((text) => {
        text.inputEl.type = this.showToken ? "text" : "password";
        text.inputEl.autocomplete = "off";
        text.inputEl.spellcheck = false;
        text
          .setPlaceholder("github_pat_...")
          .setValue(this.plugin.deviceConfig.pat)
          .onChange((val) => {
            this.plugin.deviceConfig.pat = val.trim();
            this.plugin.deviceConfig.githubUserLogin = "";
            this.plugin.saveDeviceConfig();
            this.plugin.refreshStatusPill();
          });
      });

      tokenSetting.addExtraButton((btn) =>
        btn
          .setIcon(this.showToken ? "eye-off" : "eye")
          .setTooltip(this.showToken ? "Hide" : "Show")
          .onClick(() => {
            this.showToken = !this.showToken;
            this.display();
          })
      );

      tokenSetting.addButton((btn) =>
        btn.setButtonText("Create on GitHub ↗").onClick(() => {
          window.open(FINE_GRAINED_PAT_URL, "_blank");
        })
      );
    }

    // ═══════════════════════════════════════════════════════════════════════
    // CARD 2: Vault Repository (Dropdown + 1-Click Create Private + Public Safety Gate)
    // ═══════════════════════════════════════════════════════════════════════
    const repoCard = root.createDiv({ cls: "vr-card" });
    const repoHead = repoCard.createDiv({ cls: "vr-card-head" });
    const repoTitle = repoHead.createEl("h3", { cls: "vr-card-title" });
    const cloudIcon = repoTitle.createSpan({ attr: { "aria-hidden": "true" } });
    setIcon(cloudIcon, "cloud");
    repoTitle.createSpan({ text: "2. Private Vault Repository" });
    repoHead.createSpan({
      cls: "vr-tag",
      text: this.plugin.dataState.customBranchLocked
        ? `Branch: ${this.plugin.dataState.branch}`
        : `Auto branch (${this.plugin.dataState.branch})`
    });

    // Public Repo Danger Alert if detected
    if (this.plugin.isPublicRepoBlocked()) {
      const danger = repoCard.createDiv({ cls: "vr-danger-banner" });
      const dTitle = danger.createDiv({ cls: "vr-danger-title" });
      const dIcon = dTitle.createSpan({ attr: { "aria-hidden": "true" } });
      setIcon(dIcon, "octagon-alert");
      dTitle.createSpan({ text: "Public Repository Blocked" });
      danger.createDiv({
        cls: "vr-danger-desc",
        text: `'${this.plugin.dataState.repo}' is currently Public — anyone online can view your notes. Change repository visibility to Private on GitHub, or unlock public sync in Advanced below.`
      });
    }

    // Repository Picker Dropdown (when repos loaded) + Load/Create Actions
    if (this.loadedRepos.length > 0) {
      new Setting(repoCard)
        .setName("Choose from your GitHub repositories")
        .addDropdown((drop) => {
          drop.addOption("", "Select a repository...");
          for (const r of this.loadedRepos) {
            const tag = r.isPrivate ? "Private" : "PUBLIC ⚠";
            drop.addOption(r.fullName, `${r.fullName} (${tag})`);
          }
          if (this.loadedRepos.some((r) => r.fullName === this.plugin.dataState.repo)) {
            drop.setValue(this.plugin.dataState.repo);
          }
          drop.onChange(async (selected) => {
            if (!selected) return;
            const found = this.loadedRepos.find((r) => r.fullName === selected);
            await this.applyNewRepository(selected, found?.defaultBranch, found?.isPrivate);
            this.display();
          });
        });
    }

    const repoInputSetting = new Setting(repoCard)
      .setName("Repository")
      .setDesc("Format: owner/repo (default branch main/master is detected automatically)");

    repoInputSetting.addText((text) =>
      text
        .setPlaceholder("owner/my-private-vault")
        .setValue(this.plugin.dataState.repo)
        .onChange(async (val) => {
          const parsed = parseRepoSlug(val);
          const nextRepo = parsed ? parsed.normalized : val.trim();
          await this.applyNewRepository(nextRepo);
        })
    );

    if (hasToken) {
      repoInputSetting.addButton((btn) =>
        btn
          .setButtonText(this.reposLoading ? "Loading..." : "Load Repos")
          .setDisabled(this.reposLoading)
          .onClick(async () => {
            this.reposLoading = true;
            this.display();
            try {
              this.loadedRepos = await this.plugin.fetchAccessibleRepos();
              if (this.loadedRepos.length === 1 && !this.plugin.dataState.repo) {
                const only = this.loadedRepos[0];
                await this.applyNewRepository(only.fullName, only.defaultBranch, only.isPrivate);
              }
            } catch (err) {
              new Notice(err instanceof Error ? err.message : String(err));
            } finally {
              this.reposLoading = false;
              this.display();
            }
          })
      );
    }

    // 1-Click Create Private Vault Repo (with explicit permission note)
    const createSetting = new Setting(repoCard)
      .setName("Need a fresh private repository?")
      .setDesc(
        "Creates a 100% Private repository on your GitHub account (requires Sign in with GitHub; Single-Repo Tokens must create the repo on GitHub first)."
      );

    createSetting.addButton((btn) =>
      btn
        .setButtonText(this.showCreateRepoRow ? "Cancel" : "+ New Private Repo")
        .onClick(() => {
          this.showCreateRepoRow = !this.showCreateRepoRow;
          this.display();
        })
    );

    if (this.showCreateRepoRow) {
      const createRow = repoCard.createDiv({ cls: "vr-inline-create" });
      const nameInput = createRow.createEl("input", {
        cls: "vr-pair-input",
        attr: { type: "text", placeholder: "my-obsidian-vault" }
      });
      nameInput.value = this.newRepoName;
      nameInput.addEventListener("input", () => {
        this.newRepoName = nameInput.value;
      });

      const confirmBtn = createRow.createEl("button", {
        cls: "vr-btn vr-btn-accent",
        text: this.creatingRepo ? "Creating..." : "Create Private Repo"
      });
      confirmBtn.disabled = this.creatingRepo;
      confirmBtn.addEventListener("click", async () => {
        this.creatingRepo = true;
        this.display();
        try {
          const created = await this.plugin.createNewPrivateVaultRepo(this.newRepoName);
          await this.applyNewRepository(created.fullName, created.defaultBranch, true);
          this.showCreateRepoRow = false;
          this.healthResult = {
            ok: true,
            text: `✓ Created private repository '${created.fullName}' (${created.defaultBranch})`
          };
        } catch (err) {
          this.healthResult = {
            ok: false,
            text: err instanceof Error ? err.message : String(err)
          };
        } finally {
          this.creatingRepo = false;
          this.display();
        }
      });
    }

    // Verify Connection + Pair Mobile (QR)
    const verifySetting = new Setting(repoCard)
      .setName("Verify & Pair Devices")
      .setDesc("Auto-detects main/master branch, checks Private status, or pairs your phone via QR");

    verifySetting.addButton((btn) =>
      btn.setButtonText("Pair Mobile (QR)").onClick(() => {
        this.plugin.openPairModal();
      })
    );

    verifySetting.addButton((btn) =>
      btn
        .setButtonText(this.testingConnection ? "Checking..." : "Verify Connection")
        .setCta()
        .setDisabled(this.testingConnection)
        .onClick(async () => {
          this.testingConnection = true;
          this.display();
          try {
            const r: RepoAccessReport = await this.plugin.verifyConnection();
            const vis = r.isPrivate ? "Private" : "PUBLIC ⚠";
            const perm = r.canPush ? "Read & Write" : "Read-only";
            this.healthResult = {
              ok: r.canPush && (r.isPrivate || this.plugin.dataState.allowPublicRepo),
              text: `✓ ${r.fullName} • ${vis} • Branch '${this.plugin.dataState.branch}' • ${perm}`
            };
          } catch (err) {
            this.healthResult = {
              ok: false,
              text: err instanceof Error ? err.message : String(err)
            };
          } finally {
            this.testingConnection = false;
            this.display();
          }
        })
    );

    if (this.healthResult) {
      repoCard.createDiv({
        cls: `vr-health ${this.healthResult.ok ? "is-ok" : "is-err"}`,
        text: this.healthResult.text
      });
    }

    // ═══════════════════════════════════════════════════════════════════════
    // CARD 3: This Device
    // ═══════════════════════════════════════════════════════════════════════
    const devCard = root.createDiv({ cls: "vr-card" });
    const devHead = devCard.createDiv({ cls: "vr-card-head" });
    const devTitle = devHead.createEl("h3", { cls: "vr-card-title" });
    const devIcon = devTitle.createSpan({ attr: { "aria-hidden": "true" } });
    setIcon(devIcon, "smartphone");
    devTitle.createSpan({ text: "3. This Device" });
    devHead.createSpan({ cls: "vr-tag", text: "Per-device" });

    new Setting(devCard).setName("Device name").addText((text) =>
      text
        .setPlaceholder("Mobile / Laptop")
        .setValue(this.plugin.deviceConfig.deviceLabel)
        .onChange((val) => {
          this.plugin.deviceConfig.deviceLabel = val.trim() || "Device";
          this.plugin.saveDeviceConfig();
        })
    );

    new Setting(devCard)
      .setName("Sync mode")
      .addDropdown((drop) =>
        drop
          .addOption("manual", "Manual (Sync on click)")
          .addOption("smart-auto", "Smart Auto (On open/focus + after idle typing)")
          .setValue(this.plugin.deviceConfig.triggerMode)
          .onChange((val) => {
            this.plugin.deviceConfig.triggerMode = val as TriggerMode;
            this.plugin.saveDeviceConfig();
            this.plugin.reconfigureAutomationTimers();
            this.display();
          })
      );

    if (this.plugin.deviceConfig.triggerMode === "smart-auto") {
      new Setting(devCard).setName("Sync on app open / focus").addToggle((tog) =>
        tog.setValue(this.plugin.deviceConfig.autoPullOnOpen).onChange((val) => {
          this.plugin.deviceConfig.autoPullOnOpen = val;
          this.plugin.saveDeviceConfig();
        })
      );

      new Setting(devCard)
        .setName("Idle save delay (seconds)")
        .addSlider((slider) =>
          slider
            .setLimits(10, 120, 5)
            .setValue(this.plugin.deviceConfig.autoPushIdleSec)
            .setDynamicTooltip()
            .onChange((val) => {
              this.plugin.deviceConfig.autoPushIdleSec = val;
              this.plugin.saveDeviceConfig();
            })
        );
    }

    // ═══════════════════════════════════════════════════════════════════════
    // ACCORDION: Advanced (Custom Branch Override, Public Repo Override, .obsidian, Index)
    // ═══════════════════════════════════════════════════════════════════════
    const adv = root.createEl("details", { cls: "vr-details" });
    adv.createEl("summary", { text: "Advanced" });

    new Setting(adv)
      .setName("Lock custom branch name")
      .setDesc("Off by default — Vault Relay automatically uses your repository's default branch (main or master)")
      .addToggle((tog) =>
        tog.setValue(this.plugin.dataState.customBranchLocked).onChange(async (val) => {
          this.plugin.dataState.customBranchLocked = val;
          await this.plugin.persistVaultData();
          this.display();
        })
      );

    if (this.plugin.dataState.customBranchLocked) {
      new Setting(adv).setName("Custom branch").addText((text) =>
        text
          .setPlaceholder("main")
          .setValue(this.plugin.dataState.branch)
          .onChange(async (val) => {
            this.plugin.dataState.branch = val.trim() || "main";
            await this.plugin.persistVaultData();
          })
      );
    }

    new Setting(adv)
      .setName("Allow public repository sync (Not recommended)")
      .setDesc("Blocked by default so private notes are never accidentally uploaded to a public GitHub repo")
      .addToggle((tog) =>
        tog.setValue(this.plugin.dataState.allowPublicRepo).onChange(async (val) => {
          this.plugin.dataState.allowPublicRepo = val;
          await this.plugin.persistVaultData();
          this.plugin.refreshStatusPill();
          this.display();
        })
      );

    new Setting(adv)
      .setName("Sync .obsidian settings")
      .setDesc("Automatically excludes workspace layouts, cache, and tokens")
      .addToggle((tog) =>
        tog.setValue(this.plugin.dataState.syncObsidianConfig).onChange(async (val) => {
          this.plugin.dataState.syncObsidianConfig = val;
          await this.plugin.persistVaultData();
          await this.plugin.refreshPendingCountQuietly();
        })
      );

    new Setting(adv)
      .setName("Max file size (MB)")
      .addSlider((slider) =>
        slider
          .setLimits(5, 50, 5)
          .setValue(this.plugin.dataState.maxFileSizeMB)
          .setDynamicTooltip()
          .onChange(async (val) => {
            this.plugin.dataState.maxFileSizeMB = val;
            await this.plugin.persistVaultData();
          })
      );

    new Setting(adv)
      .setName("Rebuild sync index")
      .setDesc("Refreshes local tracking state without deleting any notes")
      .addButton((btn) =>
        btn.setButtonText("Rebuild").onClick(async () => {
          await this.plugin.resetSyncBaselineCache();
          this.display();
        })
      );

    // ─── Zero-Liability Notice ───
    root.createDiv({
      cls: "vr-disclaimer-note",
      text: "Disclaimer: Vault Relay is an independent open-source tool provided 'AS IS' without warranty of any kind (MIT License). All sync traffic runs directly between your device and GitHub; you assume sole responsibility for maintaining independent backups, verifying repository privacy, and safeguarding your credentials."
    });
  }

  private async applyNewRepository(
    nextRepo: string,
    knownDefaultBranch?: string,
    knownPrivate?: boolean
  ): Promise<void> {
    if (this.plugin.dataState.repo && nextRepo && nextRepo !== this.plugin.dataState.repo) {
      this.plugin.dataState.lastSyncedSha = {};
      this.plugin.dataState.uploadedBlobCache = {};
      this.plugin.dataState.recentOverwrites = [];
      this.plugin.dataState.lastKnownPrivate = null;
    }
    this.plugin.dataState.repo = nextRepo;
    if (knownDefaultBranch && !this.plugin.dataState.customBranchLocked) {
      this.plugin.dataState.branch = knownDefaultBranch;
    }
    if (knownPrivate !== undefined) {
      this.plugin.dataState.lastKnownPrivate = knownPrivate;
    }
    await this.plugin.persistVaultData();
    this.plugin.refreshStatusPill();
  }

  private startPollingLoop(): void {
    this.stopDeviceFlowPolling();
    if (!this.deviceFlow) return;
    this.pollCancelled = false;

    const currentFlow = this.deviceFlow;
    let waitSec = currentFlow.interval;

    const tick = async () => {
      if (this.pollCancelled || !this.deviceFlow) return;
      try {
        const res = await this.plugin.pollDeviceFlowStep(currentFlow.deviceCode);
        if (this.pollCancelled) return;
        if (res.status === "authorized") {
          this.deviceFlow = null;
          try {
            this.loadedRepos = await this.plugin.fetchAccessibleRepos();
            if (this.loadedRepos.length === 1 && !this.plugin.dataState.repo) {
              const only = this.loadedRepos[0];
              await this.applyNewRepository(only.fullName, only.defaultBranch, only.isPrivate);
            }
          } catch {
            // Ignore optional repo preload failure
          }
          new Notice("Signed in with GitHub.");
          this.display();
          return;
        }
        if (res.status === "slow_down") {
          waitSec = res.interval;
        }
        this.pollTimer = setTimeout(tick, waitSec * 1000);
      } catch (err) {
        this.deviceFlow = null;
        new Notice(err instanceof Error ? err.message : String(err));
        this.display();
      }
    };

    this.pollTimer = setTimeout(tick, waitSec * 1000);
  }
}
