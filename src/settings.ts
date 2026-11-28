import { App, Notice, PluginSettingTab, Setting, setIcon } from "obsidian";
import { parseRepoSlug } from "./crypto-git.ts";
import {
  CLASSIC_ONE_CLICK_TOKEN_URL,
  type DeviceFlowStart,
  FINE_GRAINED_PAT_URL,
  GITHUB_NEW_PRIVATE_REPO_URL,
  GITHUB_OAUTH_APP_NEW_URL,
  GITHUB_SIGNUP_URL,
  OBSIDIAN_HOMEPAGE_URL,
  type RepoAccessReport,
  type UserRepoSummary,
  buildGitHubAppInstallUrl,
  buildPrefilledGitHubAppUrl,
  generateSuggestedAppSlug,
  parseAppSlugInput
} from "./github-api.ts";
import type VaultRelayPlugin from "./main.ts";
import type { TriggerMode } from "./types.ts";

export class VaultRelaySettingTab extends PluginSettingTab {
  private readonly plugin: VaultRelayPlugin;
  private healthResult: { ok: boolean; text: string } | null = null;
  private testingConnection = false;
  private showToken = false;
  private authTab: "token" | "oauth" | null = null;
  private draftQuickToken = "";
  private connectingQuickToken = false;

  private reposLoading = false;
  private loadedRepos: UserRepoSummary[] = [];
  private autoLoadedForToken = "";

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

  private async maybeAutoLoadRepos(): Promise<void> {
    const activeToken = this.plugin.deviceConfig.pat.trim();
    if (!activeToken || this.reposLoading || this.autoLoadedForToken === activeToken) {
      return;
    }
    this.autoLoadedForToken = activeToken;
    this.reposLoading = true;
    try {
      this.loadedRepos = await this.plugin.fetchAccessibleRepos();
      if (this.loadedRepos.length === 1 && !this.plugin.dataState.repo) {
        const only = this.loadedRepos[0];
        await this.plugin.selectRepository(only.fullName, only.defaultBranch, only.isPrivate);
      }
    } catch {
      // Quiet preload if offline
    } finally {
      this.reposLoading = false;
      this.display();
    }
  }

  private renderClientIdStepGuide(parent: HTMLElement, openByDefault: boolean): void {
    const guide = parent.createEl("details", { cls: "vr-details" });
    if (openByDefault) {
      guide.setAttribute("open", "");
    }
    guide.createEl("summary", {
      text: "Step-by-step Guide: How to create your GitHub OAuth / App Client ID (30s)"
    });

    const quickBtns = guide.createDiv({ cls: "vr-inline-create" });

    const oauthFormBtn = quickBtns.createEl("button", {
      cls: "vr-btn vr-btn-sm vr-btn-accent",
      text: "1A. Open OAuth App Form ↗"
    });
    oauthFormBtn.addEventListener("click", () => {
      window.open(GITHUB_OAUTH_APP_NEW_URL, "_blank");
    });

    const ghAppBtn = quickBtns.createEl("button", {
      cls: "vr-btn vr-btn-sm",
      text: "1B. Or Single-Repo GitHub App ↗"
    });
    ghAppBtn.addEventListener("click", () => {
      if (!this.plugin.deviceConfig.githubAppSlug) {
        this.plugin.deviceConfig.githubAppSlug = generateSuggestedAppSlug();
        this.plugin.saveDeviceConfig();
      }
      window.open(buildPrefilledGitHubAppUrl(this.plugin.deviceConfig.githubAppSlug), "_blank");
    });

    const copyUrlBtn = quickBtns.createEl("button", {
      cls: "vr-btn vr-btn-sm",
      text: "Copy https://obsidian.md"
    });
    copyUrlBtn.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(OBSIDIAN_HOMEPAGE_URL);
        new Notice(`Copied ${OBSIDIAN_HOMEPAGE_URL}`);
      } catch {
        new Notice(OBSIDIAN_HOMEPAGE_URL);
      }
    });

    const steps = guide.createEl("ol", { cls: "vr-guide-list" });

    const addStep = (boldLead: string, detail: string) => {
      const li = steps.createEl("li");
      li.createEl("strong", { text: boldLead });
      li.createSpan({ text: ` ${detail}` });
    };

    addStep(
      "Application name:",
      "Type any name you like (for example: My Vault Relay). It is only displayed to you."
    );
    addStep(
      "Homepage URL:",
      "Paste https://obsidian.md (click 'Copy https://obsidian.md' above)."
    );
    addStep("Application description:", "Optional — leave blank.");
    addStep(
      "Redirect URI / Callback URL:",
      "Paste https://obsidian.md and leave 'Allow wildcard matching' UNCHECKED (☐)."
    );
    addStep(
      "☑ Enable Device Flow:",
      "CHECK THIS BOX — required so Obsidian can sign in with an 8-character browser code."
    );
    addStep(
      "☐ Expire user access tokens:",
      "Leave UNCHECKED (recommended — though even if left checked, Vault Relay refreshes tokens automatically)."
    );
    addStep(
      "Register & Paste Client ID:",
      "Click green 'Register application' (or 'Create GitHub App'), copy ONLY the Client ID (Ov23li... or Iv23li... — never create a Client Secret), paste it into the Client ID box, and click 'Sign in with GitHub'."
    );
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();

    if (this.authTab === null) {
      this.authTab = this.plugin.hasEffectiveClientId() ? "oauth" : "token";
    }

    const root = containerEl.createDiv({ cls: "vr-settings" });
    const hasToken = this.plugin.hasToken();
    const usesGitHubApp =
      this.plugin.deviceConfig.pat.startsWith("ghu_") ||
      this.plugin.deviceConfig.oauthClientId.trim().startsWith("Iv");

    if (hasToken && this.autoLoadedForToken !== this.plugin.deviceConfig.pat.trim()) {
      void this.maybeAutoLoadRepos();
    }

    // ═══════════════════════════════════════════════════════════════════════
    // CARD 1: Low-Touch GitHub Connection (Quick Token vs OAuth App)
    // ═══════════════════════════════════════════════════════════════════════
    const authCard = root.createDiv({ cls: "vr-card" });
    const authHead = authCard.createDiv({ cls: "vr-card-head" });
    const authTitle = authHead.createEl("h3", { cls: "vr-card-title" });
    const keyIcon = authTitle.createSpan({ attr: { "aria-hidden": "true" } });
    setIcon(keyIcon, "key-round");
    authTitle.createSpan({ text: "1. GitHub Connection" });
    authHead.createSpan({ cls: "vr-tag", text: "100% Self-owned" });

    if (hasToken) {
      const accountName = this.plugin.deviceConfig.githubUserLogin
        ? `Connected as @${this.plugin.deviceConfig.githubUserLogin}`
        : "Connected to GitHub";

      const connectedSetting = new Setting(authCard)
        .setName(accountName)
        .setDesc("Stored privately on this device only (never written inside Vault)");

      connectedSetting.addButton((btn) =>
        btn.setButtonText("Pair Mobile (QR)").onClick(() => {
          this.plugin.openPairModal("send");
        })
      );

      connectedSetting.addButton((btn) =>
        btn.setButtonText("Sign out").onClick(() => {
          this.plugin.deviceConfig.pat = "";
          this.plugin.deviceConfig.refreshToken = "";
          this.plugin.deviceConfig.tokenExpiresAt = null;
          this.plugin.deviceConfig.githubUserLogin = "";
          this.plugin.saveDeviceConfig();
          this.loadedRepos = [];
          this.autoLoadedForToken = "";
          this.plugin.refreshStatusPill();
          this.display();
        })
      );
    } else if (this.deviceFlow) {
      const codeBox = authCard.createDiv({ cls: "vr-device-code-box" });
      codeBox.createDiv({
        cls: "vr-qr-caption",
        text: "Code copied! Paste on GitHub and click Authorize:"
      });
      codeBox.createDiv({ cls: "vr-user-code", text: this.deviceFlow.userCode });
      const actRow = codeBox.createDiv({ cls: "vr-inline-create" });
      const openBtn = actRow.createEl("button", {
        cls: "vr-btn vr-btn-accent",
        text: "Copy & Open GitHub ↗"
      });
      openBtn.addEventListener("click", async () => {
        if (!this.deviceFlow) return;
        try {
          await navigator.clipboard.writeText(this.deviceFlow.userCode);
        } catch {
          // Clipboard restricted
        }
        window.open(this.deviceFlow.verificationUri, "_blank");
      });

      const cancelBtn = actRow.createEl("button", { cls: "vr-btn", text: "Cancel" });
      cancelBtn.addEventListener("click", () => {
        this.stopDeviceFlowPolling();
        this.deviceFlow = null;
        this.display();
      });
    } else {
      const seg = authCard.createDiv({ cls: "vr-seg-bar" });
      const quickTabBtn = seg.createEl("button", {
        cls: `vr-seg-btn${this.authTab === "token" ? " is-active" : ""}`,
        text: "Quick Token (Fastest — 20s)"
      });
      quickTabBtn.addEventListener("click", () => {
        this.authTab = "token";
        this.display();
      });

      const oauthTabBtn = seg.createEl("button", {
        cls: `vr-seg-btn${this.authTab === "oauth" ? " is-active" : ""}`,
        text: "OAuth App (8-Char Code)"
      });
      oauthTabBtn.addEventListener("click", () => {
        this.authTab = "oauth";
        this.display();
      });

      if (this.authTab === "token") {
        new Setting(authCard)
          .setName("Step 1: Generate a GitHub token")
          .setDesc(
            "1A opens GitHub pre-checked (just scroll down & click Generate token). Or use 1B to scope to 1 repo (set Contents = Read and write)."
          )
          .addButton((btn) =>
            btn
              .setButtonText("1A. Pre-filled 1-Click Token ↗")
              .setCta()
              .onClick(() => {
                window.open(CLASSIC_ONE_CLICK_TOKEN_URL, "_blank");
              })
          )
          .addButton((btn) =>
            btn.setButtonText("1B. Single-Repo Token ↗").onClick(() => {
              window.open(FINE_GRAINED_PAT_URL, "_blank");
            })
          );

        const pasteSetting = new Setting(authCard)
          .setName("Step 2: Paste token & Connect")
          .setDesc("Automatically loads your private repositories in Card 2 below");

        pasteSetting.addText((text) => {
          text.inputEl.type = "password";
          text.inputEl.autocomplete = "off";
          text.inputEl.spellcheck = false;
          text
            .setPlaceholder("ghp_... or github_pat_...")
            .setValue(this.draftQuickToken)
            .onChange((val) => {
              this.draftQuickToken = val;
            });
        });

        pasteSetting.addButton((btn) =>
          btn
            .setButtonText(this.connectingQuickToken ? "Connecting..." : "Connect GitHub")
            .setCta()
            .setDisabled(this.connectingQuickToken)
            .onClick(async () => {
              if (!this.draftQuickToken.trim()) {
                new Notice("Paste your GitHub token first.");
                return;
              }
              this.connectingQuickToken = true;
              this.display();
              try {
                await this.plugin.saveManualTokenFromOnboarding(this.draftQuickToken.trim());
                this.draftQuickToken = "";
                await this.maybeAutoLoadRepos();
                new Notice("Connected to GitHub.");
              } finally {
                this.connectingQuickToken = false;
                this.display();
              }
            })
        );
      } else {
        new Setting(authCard)
          .setName("Client ID")
          .setDesc("Paste your personal OAuth App (Ov23li...) or GitHub App (Iv23li...) Client ID")
          .addText((text) => {
            text.inputEl.autocomplete = "off";
            text.inputEl.spellcheck = false;
            text
              .setPlaceholder("Ov23li... or Iv23li...")
              .setValue(this.plugin.deviceConfig.oauthClientId)
              .onChange((val) => {
                this.plugin.deviceConfig.oauthClientId = val.trim();
                this.plugin.saveDeviceConfig();
              });
          })
          .addButton((btn) =>
            btn
              .setButtonText(this.deviceFlowStarting ? "Opening..." : "Sign in with GitHub")
              .setCta()
              .setDisabled(this.deviceFlowStarting)
              .onClick(async () => {
                if (!this.plugin.hasEffectiveClientId()) {
                  new Notice("Follow the step-by-step guide below to paste your Client ID first.");
                  return;
                }
                this.deviceFlowStarting = true;
                this.display();
                try {
                  const flow = await this.plugin.beginDeviceFlow();
                  this.deviceFlow = flow;
                  try {
                    await navigator.clipboard.writeText(flow.userCode);
                    new Notice(`Code ${flow.userCode} copied — paste on GitHub & click Authorize.`);
                  } catch {
                    // Ignore clipboard block
                  }
                  window.open(flow.verificationUri, "_blank");
                  this.startPollingLoop();
                } catch (err) {
                  new Notice(err instanceof Error ? err.message : String(err));
                } finally {
                  this.deviceFlowStarting = false;
                  this.display();
                }
              })
          );

        this.renderClientIdStepGuide(authCard, !this.plugin.hasEffectiveClientId());
      }

      new Setting(authCard)
        .setName("Second device or brand-new to GitHub?")
        .setDesc("Pair from your configured Laptop via QR, or create a free GitHub account & Private repo")
        .addButton((btn) =>
          btn.setButtonText("Pair from Laptop (QR)").onClick(() => {
            this.plugin.openPairModal("receive");
          })
        )
        .addButton((btn) =>
          btn.setButtonText("Create Account ↗").onClick(() => {
            window.open(GITHUB_SIGNUP_URL, "_blank");
          })
        )
        .addButton((btn) =>
          btn.setButtonText("+ Private Repo ↗").onClick(() => {
            window.open(GITHUB_NEW_PRIVATE_REPO_URL, "_blank");
          })
        );
    }

    // ═══════════════════════════════════════════════════════════════════════
    // CARD 2: Private Vault Repository (Auto-loads Dropdown!)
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

    if (this.plugin.isPublicRepoBlocked()) {
      const danger = repoCard.createDiv({ cls: "vr-danger-banner" });
      const dTitle = danger.createDiv({ cls: "vr-danger-title" });
      const dIcon = dTitle.createSpan({ attr: { "aria-hidden": "true" } });
      setIcon(dIcon, "octagon-alert");
      dTitle.createSpan({ text: "Public Repository Blocked" });
      danger.createDiv({
        cls: "vr-danger-desc",
        text: `'${this.plugin.dataState.repo}' is Public — anyone online can view your notes. Switch it to Private on GitHub, or unlock public sync in Advanced below.`
      });
    }

    if (this.loadedRepos.length > 0) {
      new Setting(repoCard)
        .setName("Choose repository")
        .setDesc("Pick your Private Vault repository from the list")
        .addDropdown((drop) => {
          drop.addOption("", "Select a repository...");
          for (const r of this.loadedRepos) {
            drop.addOption(r.fullName, `${r.fullName} (${r.isPrivate ? "Private" : "PUBLIC ⚠"})`);
          }
          if (this.loadedRepos.some((r) => r.fullName === this.plugin.dataState.repo)) {
            drop.setValue(this.plugin.dataState.repo);
          }
          drop.onChange(async (selected) => {
            if (!selected) return;
            const found = this.loadedRepos.find((r) => r.fullName === selected);
            await this.plugin.selectRepository(selected, found?.defaultBranch, found?.isPrivate);
            this.display();
          });
        });
    }

    const repoSetting = new Setting(repoCard)
      .setName("Repository")
      .setDesc("Format: owner/my-obsidian-vault");

    repoSetting.addText((text) =>
      text
        .setPlaceholder("owner/my-obsidian-vault")
        .setValue(this.plugin.dataState.repo)
        .onChange(async (val) => {
          const parsed = parseRepoSlug(val);
          const nextRepo = parsed ? parsed.normalized : val.trim();
          await this.plugin.selectRepository(nextRepo);
        })
    );

    if (hasToken) {
      repoSetting.addButton((btn) =>
        btn
          .setButtonText(this.reposLoading ? "Loading..." : "Refresh List")
          .setDisabled(this.reposLoading)
          .onClick(async () => {
            this.reposLoading = true;
            this.display();
            try {
              this.loadedRepos = await this.plugin.fetchAccessibleRepos();
              if (this.loadedRepos.length === 1 && !this.plugin.dataState.repo) {
                const only = this.loadedRepos[0];
                await this.plugin.selectRepository(only.fullName, only.defaultBranch, only.isPrivate);
              } else if (this.loadedRepos.length === 0) {
                new Notice(
                  usesGitHubApp
                    ? "No repo granted yet — click 'Grant Repo on GitHub ↗'."
                    : "No repositories found yet — click '+ Empty Private Repo ↗' to create one."
                );
              }
            } catch (err) {
              new Notice(err instanceof Error ? err.message : String(err));
            } finally {
              this.reposLoading = false;
              this.display();
            }
          })
      );

      if (usesGitHubApp) {
        repoSetting.addButton((btn) =>
          btn.setButtonText("Grant Repo on GitHub ↗").onClick(() => {
            window.open(
              buildGitHubAppInstallUrl(this.plugin.deviceConfig.githubAppSlug),
              "_blank"
            );
          })
        );
      }
    }

    new Setting(repoCard)
      .setName("Connection check")
      .setDesc("Verifies Private status, Read & Write permission, and default branch")
      .addButton((btn) =>
        btn.setButtonText("+ Empty Private Repo ↗").onClick(() => {
          window.open(GITHUB_NEW_PRIVATE_REPO_URL, "_blank");
        })
      )
      .addButton((btn) =>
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
              if (!r.canPush) {
                this.healthResult = {
                  ok: false,
                  text: `⚠ ${r.fullName} is Read-only — enable 'Contents: Read and write' on GitHub so Push works.`
                };
              } else {
                this.healthResult = {
                  ok: r.isPrivate || this.plugin.dataState.allowPublicRepo,
                  text: `✓ ${r.fullName} • ${vis} • Branch '${this.plugin.dataState.branch}' • Read & Write`
                };
              }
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
    // ACCORDION: Advanced (OAuth Client ID Reference Guide, Token, Branch, Safety)
    // ═══════════════════════════════════════════════════════════════════════
    const adv = root.createEl("details", { cls: "vr-details" });
    adv.createEl("summary", { text: "Advanced" });

    this.renderClientIdStepGuide(adv, false);

    new Setting(adv)
      .setName("OAuth / GitHub App Client ID")
      .setDesc("Accepts either an OAuth App Client ID (Ov23li...) or GitHub App Client ID (Iv23li...)")
      .addText((text) =>
        text
          .setPlaceholder("Ov23li... or Iv23li...")
          .setValue(this.plugin.deviceConfig.oauthClientId)
          .onChange((val) => {
            this.plugin.deviceConfig.oauthClientId = val.trim();
            this.plugin.saveDeviceConfig();
          })
      )
      .addButton((btn) =>
        btn.setButtonText("New OAuth App ↗").onClick(() => {
          window.open(GITHUB_OAUTH_APP_NEW_URL, "_blank");
        })
      )
      .addButton((btn) =>
        btn.setButtonText("Pre-filled GitHub App ↗").onClick(() => {
          if (!this.plugin.deviceConfig.githubAppSlug) {
            this.plugin.deviceConfig.githubAppSlug = generateSuggestedAppSlug();
            this.plugin.saveDeviceConfig();
            this.display();
          }
          window.open(buildPrefilledGitHubAppUrl(this.plugin.deviceConfig.githubAppSlug), "_blank");
        })
      );

    new Setting(adv)
      .setName("GitHub App slug (Iv... apps only)")
      .setDesc("Only used for Iv... GitHub Apps — ignored when using a standard Ov... OAuth App")
      .addText((text) =>
        text
          .setPlaceholder("vault-relay-xxxxx")
          .setValue(this.plugin.deviceConfig.githubAppSlug)
          .onChange((val) => {
            this.plugin.deviceConfig.githubAppSlug = parseAppSlugInput(val);
            this.plugin.saveDeviceConfig();
          })
      );

    const tokenSetting = new Setting(adv)
      .setName("Active Token")
      .setDesc("Stored locally on this device only");

    tokenSetting.addText((text) => {
      text.inputEl.type = this.showToken ? "text" : "password";
      text.inputEl.autocomplete = "off";
      text.inputEl.spellcheck = false;
      text
        .setPlaceholder("ghp_... or github_pat_...")
        .setValue(this.plugin.deviceConfig.pat)
        .onChange((val) => {
          this.plugin.deviceConfig.pat = val.trim();
          this.plugin.deviceConfig.refreshToken = "";
          this.plugin.deviceConfig.tokenExpiresAt = null;
          this.plugin.deviceConfig.authMethod = "manual-pat";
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
      btn.setButtonText("New Token ↗").onClick(() => {
        window.open(FINE_GRAINED_PAT_URL, "_blank");
      })
    );

    new Setting(adv)
      .setName("Lock custom branch name")
      .setDesc("Off by default — automatically uses your repository's default branch (main or master)")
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
      .setDesc("Blocked by default so private notes are never uploaded to a public repository")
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

    root.createDiv({
      cls: "vr-disclaimer-note",
      text: "Disclaimer: Vault Relay is an independent open-source tool provided 'AS IS' without warranty of any kind (MIT License). All sync traffic runs directly between your device and GitHub; you assume sole responsibility for maintaining independent backups, verifying repository privacy, and safeguarding your credentials."
    });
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
          await this.maybeAutoLoadRepos();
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
