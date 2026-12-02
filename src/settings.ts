import { App, Notice, PluginSettingTab, Setting } from "obsidian";
import { parseRepoSlug } from "./crypto-git.ts";
import {
  CLASSIC_ONE_CLICK_TOKEN_URL,
  FINE_GRAINED_PAT_URL,
  GITHUB_NEW_PRIVATE_REPO_URL,
  GITHUB_OAUTH_APP_NEW_URL,
  GITHUB_SIGNUP_URL,
  type RepoAccessReport,
  type UserRepoSummary,
  buildGitHubAppInstallUrl,
  buildPrefilledGitHubAppUrl,
  generateSuggestedAppSlug,
  parseAppSlugInput
} from "./github-api.ts";
import type VaultRelayPlugin from "./main.ts";
import {
  DeviceFlowController,
  renderClientIdGuide,
  renderDeviceCodeCard,
  renderPublicRepoBanner
} from "./onboarding-ui.ts";
import type { TriggerMode } from "./types.ts";

export class VaultRelaySettingTab extends PluginSettingTab {
  private readonly plugin: VaultRelayPlugin;
  private readonly deviceFlowCtl: DeviceFlowController;
  private healthResult: { ok: boolean; text: string } | null = null;
  private testingConnection = false;
  private showToken = false;
  private authTab: "token" | "oauth" | null = null;
  private draftQuickToken = "";
  private connectingQuickToken = false;

  private reposLoading = false;
  private loadedRepos: UserRepoSummary[] = [];
  private autoLoadedForToken = "";

  private advancedOpen = false;
  private primaryGuideOpen: boolean | null = null;
  private advGuideOpen = false;

  constructor(app: App, plugin: VaultRelayPlugin) {
    super(app, plugin);
    this.plugin = plugin;
    this.deviceFlowCtl = new DeviceFlowController(plugin);
  }

  hide(): void {
    this.deviceFlowCtl.stop();
  }

  private ensureAppSlug(): string {
    if (!this.plugin.deviceConfig.githubAppSlug) {
      this.plugin.deviceConfig.githubAppSlug = generateSuggestedAppSlug();
      this.plugin.saveDeviceConfig();
    }
    return this.plugin.deviceConfig.githubAppSlug;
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

  display(): void {
    const { containerEl } = this;
    const prevScroll = containerEl.scrollTop;
    containerEl.empty();
    containerEl.addClass("vr-settings");

    if (this.authTab === null) {
      this.authTab = this.plugin.hasEffectiveClientId() ? "oauth" : "token";
    }

    const root = containerEl;
    const hasToken = this.plugin.hasToken();
    const usesGitHubApp =
      this.plugin.deviceConfig.pat.startsWith("ghu_") ||
      this.plugin.deviceConfig.oauthClientId.trim().startsWith("Iv");

    if (hasToken && this.autoLoadedForToken !== this.plugin.deviceConfig.pat.trim()) {
      void this.maybeAutoLoadRepos();
    }

    // ═══════════════════════════════════════════════════════════════════════
    // SECTION 1: GitHub connection
    // ═══════════════════════════════════════════════════════════════════════
    new Setting(root).setName("GitHub connection").setHeading();

    if (hasToken) {
      const accountName = this.plugin.deviceConfig.githubUserLogin
        ? `Connected as @${this.plugin.deviceConfig.githubUserLogin}`
        : "Connected to GitHub";

      const connectedSetting = new Setting(root)
        .setName(accountName)
        .setDesc("Stored in device-local storage on this device (never written inside vault files)");

      connectedSetting.addButton((btn) =>
        btn.setButtonText("Pair mobile (QR)").onClick(() => {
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
    } else if (this.deviceFlowCtl.flow) {
      renderDeviceCodeCard(root, this.deviceFlowCtl, () => this.display());
    } else {
      const seg = root.createDiv({ cls: "vr-seg-bar" });
      const quickTabBtn = seg.createEl("button", {
        cls: `vr-seg-btn${this.authTab === "token" ? " is-active" : ""}`,
        text: "Single-repo token (recommended)"
      });
      quickTabBtn.addEventListener("click", () => {
        this.authTab = "token";
        this.display();
      });

      const oauthTabBtn = seg.createEl("button", {
        cls: `vr-seg-btn${this.authTab === "oauth" ? " is-active" : ""}`,
        text: "OAuth / GitHub App (8-char code)"
      });
      oauthTabBtn.addEventListener("click", () => {
        this.authTab = "oauth";
        this.display();
      });

      if (this.authTab === "token") {
        new Setting(root)
          .setName("Generate a GitHub token")
          .setDesc(
            "Recommended: create a fine-grained token scoped to only 1 private repository with 'Contents: Read and write'. Classic fallback grants read/write access to all repositories on your account."
          )
          .addButton((btn) =>
            btn
              .setButtonText("Single-repo token ↗")
              .setCta()
              .onClick(() => {
                window.open(FINE_GRAINED_PAT_URL, "_blank");
              })
          )
          .addButton((btn) =>
            btn.setButtonText("Classic token (all repos) ↗").onClick(() => {
              window.open(CLASSIC_ONE_CLICK_TOKEN_URL, "_blank");
            })
          );

        const pasteSetting = new Setting(root)
          .setName("Paste token & connect")
          .setDesc("Loads your accessible private repositories below");

        pasteSetting.addText((text) => {
          text.inputEl.type = "password";
          text.inputEl.autocomplete = "off";
          text.inputEl.spellcheck = false;
          text
            .setPlaceholder("github_pat_... or ghp_...")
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
        new Setting(root)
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
              .setButtonText(this.deviceFlowCtl.starting ? "Opening..." : "Sign in with GitHub")
              .setCta()
              .setDisabled(this.deviceFlowCtl.starting)
              .onClick(async () => {
                if (!this.plugin.hasEffectiveClientId()) {
                  new Notice("Follow the step-by-step guide below to paste your Client ID first.");
                  return;
                }
                await this.deviceFlowCtl.start({
                  onUpdate: () => this.display(),
                  onAuthorized: async () => {
                    await this.maybeAutoLoadRepos();
                    new Notice("Signed in with GitHub.");
                  },
                  onRateLimitFallback: () => {
                    this.authTab = "token";
                  }
                });
              })
          );

        const defaultOpen = this.primaryGuideOpen ?? !this.plugin.hasEffectiveClientId();
        renderClientIdGuide(root, {
          open: defaultOpen,
          onToggle: (isOpen) => {
            this.primaryGuideOpen = isOpen;
          },
          ensureAppSlug: () => this.ensureAppSlug()
        });
      }

      new Setting(root)
        .setName("Second device or new to GitHub?")
        .setDesc("Pair from your configured laptop via QR, or create a free GitHub account and private repository")
        .addButton((btn) =>
          btn.setButtonText("Pair from laptop (QR)").onClick(() => {
            this.plugin.openPairModal("receive");
          })
        )
        .addButton((btn) =>
          btn.setButtonText("Create account ↗").onClick(() => {
            window.open(GITHUB_SIGNUP_URL, "_blank");
          })
        )
        .addButton((btn) =>
          btn.setButtonText("New private repo ↗").onClick(() => {
            window.open(GITHUB_NEW_PRIVATE_REPO_URL, "_blank");
          })
        );
    }

    // ═══════════════════════════════════════════════════════════════════════
    // SECTION 2: Private vault repository
    // ═══════════════════════════════════════════════════════════════════════
    const branchDesc = this.plugin.dataState.customBranchLocked
      ? `Locked branch: ${this.plugin.dataState.branch}`
      : `Auto branch (${this.plugin.dataState.branch})`;
    new Setting(root)
      .setName("Private vault repository")
      .setDesc(branchDesc)
      .setHeading();

    if (this.plugin.isPublicRepoBlocked()) {
      renderPublicRepoBanner(
        root,
        this.plugin.dataState.repo,
        "Switch it to Private on GitHub, or unlock public sync in Advanced below."
      );
    }

    if (this.loadedRepos.length > 0) {
      new Setting(root)
        .setName("Choose repository")
        .setDesc("Pick your private vault repository from the list")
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

    const repoSetting = new Setting(root)
      .setName("Repository")
      .setDesc("Format: owner/my-private-vault");

    repoSetting.addText((text) =>
      text
        .setPlaceholder("owner/my-private-vault")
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
          .setButtonText(this.reposLoading ? "Loading..." : "Refresh list")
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
                    ? "No repository granted yet — click 'Grant repo on GitHub ↗'."
                    : "No repositories found yet — click 'Empty private repo ↗' to create one."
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
          btn.setButtonText("Grant repo on GitHub ↗").onClick(() => {
            window.open(
              buildGitHubAppInstallUrl(this.plugin.deviceConfig.githubAppSlug),
              "_blank"
            );
          })
        );
      }
    }

    new Setting(root)
      .setName("Connection check")
      .setDesc("Verifies private visibility, read/write permission, and default branch")
      .addButton((btn) =>
        btn.setButtonText("Empty private repo ↗").onClick(() => {
          window.open(GITHUB_NEW_PRIVATE_REPO_URL, "_blank");
        })
      )
      .addButton((btn) =>
        btn
          .setButtonText(this.testingConnection ? "Checking..." : "Verify connection")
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
                  text: `⚠ ${r.fullName} is read-only — enable 'Contents: Read and write' on GitHub so push works.`
                };
              } else {
                this.healthResult = {
                  ok: r.isPrivate || this.plugin.dataState.allowPublicRepo,
                  text: `✓ ${r.fullName} • ${vis} • Branch '${this.plugin.dataState.branch}' • Read & write`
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
      root.createDiv({
        cls: `vr-health ${this.healthResult.ok ? "is-ok" : "is-err"}`,
        text: this.healthResult.text
      });
    }

    // ═══════════════════════════════════════════════════════════════════════
    // SECTION 3: This device
    // ═══════════════════════════════════════════════════════════════════════
    new Setting(root).setName("This device").setHeading();

    new Setting(root).setName("Device name").addText((text) =>
      text
        .setPlaceholder("e.g. Mobile or Laptop")
        .setValue(this.plugin.deviceConfig.deviceLabel)
        .onChange((val) => {
          this.plugin.deviceConfig.deviceLabel = val.trim() || "Device";
          this.plugin.saveDeviceConfig();
        })
    );

    new Setting(root)
      .setName("Sync mode")
      .addDropdown((drop) =>
        drop
          .addOption("manual", "Manual (sync on click)")
          .addOption("smart-auto", "Smart auto (on open/focus + after idle typing)")
          .setValue(this.plugin.deviceConfig.triggerMode)
          .onChange((val) => {
            this.plugin.deviceConfig.triggerMode = val as TriggerMode;
            this.plugin.saveDeviceConfig();
            this.plugin.reconfigureAutomationTimers();
            this.display();
          })
      );

    new Setting(root)
      .setName("Conflict resolution")
      .setDesc("How to handle notes edited on two devices before syncing (backups are kept in .vault-relay/conflicts)")
      .addDropdown((drop) =>
        drop
          .addOption("smart-merge", "Smart merge & backup (recommended)")
          .addOption("ask", "Ask before replacing")
          .addOption("prefer-local", "Always keep this device (backup cloud)")
          .addOption("prefer-cloud", "Always use cloud (backup local)")
          .setValue(this.plugin.dataState.conflictMode)
          .onChange(async (val) => {
            if (
              val === "smart-merge" ||
              val === "ask" ||
              val === "prefer-local" ||
              val === "prefer-cloud"
            ) {
              this.plugin.dataState.conflictMode = val;
              await this.plugin.persistVaultData();
            }
          })
      );

    if (this.plugin.deviceConfig.triggerMode === "smart-auto") {
      new Setting(root).setName("Sync on app open or focus").addToggle((tog) =>
        tog.setValue(this.plugin.deviceConfig.autoPullOnOpen).onChange((val) => {
          this.plugin.deviceConfig.autoPullOnOpen = val;
          this.plugin.saveDeviceConfig();
        })
      );

      new Setting(root)
        .setName("Idle save delay (seconds)")
        .addSlider((slider) =>
          slider
            .setLimits(10, 120, 5)
            .setValue(this.plugin.deviceConfig.autoPushIdleSec)
            .onChange((val) => {
              this.plugin.deviceConfig.autoPushIdleSec = val;
              this.plugin.saveDeviceConfig();
            })
        );
    }

    // ═══════════════════════════════════════════════════════════════════════
    // ACCORDION: Advanced (persists open state across re-renders!)
    // ═══════════════════════════════════════════════════════════════════════
    const adv = root.createEl("details", { cls: "vr-details" });
    if (this.advancedOpen) {
      adv.setAttribute("open", "");
    }
    adv.addEventListener("toggle", () => {
      this.advancedOpen = adv.open;
    });
    adv.createEl("summary", { text: "Advanced" });

    renderClientIdGuide(adv, {
      open: this.advGuideOpen,
      onToggle: (isOpen) => {
        this.advGuideOpen = isOpen;
      },
      ensureAppSlug: () => this.ensureAppSlug()
    });

    new Setting(adv)
      .setName("OAuth or GitHub App Client ID")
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
        btn.setButtonText("New OAuth app ↗").onClick(() => {
          window.open(GITHUB_OAUTH_APP_NEW_URL, "_blank");
        })
      )
      .addButton((btn) =>
        btn.setButtonText("Pre-filled GitHub App ↗").onClick(() => {
          const slug = this.ensureAppSlug();
          window.open(buildPrefilledGitHubAppUrl(slug), "_blank");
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
      .setName("Active token")
      .setDesc("Stored locally on this device only");

    tokenSetting.addText((text) => {
      text.inputEl.type = this.showToken ? "text" : "password";
      text.inputEl.autocomplete = "off";
      text.inputEl.spellcheck = false;
      text
        .setPlaceholder("github_pat_... or ghp_...")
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
      btn.setButtonText("New token ↗").onClick(() => {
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
      .setName("Allow public repository sync (not recommended)")
      .setDesc("Blocked by default so private notes are never uploaded to a public repository")
      .addToggle((tog) =>
        tog.setValue(this.plugin.dataState.allowPublicRepo).onChange(async (val) => {
          this.plugin.dataState.allowPublicRepo = val;
          await this.plugin.persistVaultData();
          this.plugin.refreshStatusPill();
          this.display();
        })
      );

    const cfgFolder = this.app.vault.configDir;
    new Setting(adv)
      .setName(`Sync ${cfgFolder} settings`)
      .setDesc(
        "Syncs themes, snippets, hotkeys, and plugin code while excluding workspace layouts, cache, and all plugin data.json files (protecting third-party API keys)"
      )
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

    containerEl.scrollTop = prevScroll;
  }
}
