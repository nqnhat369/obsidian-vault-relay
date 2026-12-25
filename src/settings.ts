import { App, Notice, PluginSettingTab, Setting, setIcon } from "obsidian";
import { parseRepoSlug } from "./crypto-git.ts";
import type { RepoAccessReport } from "./github-api.ts";
import type VaultRelayPlugin from "./main.ts";
import type { TokenPersistence, TriggerMode } from "./types.ts";

export class VaultRelaySettingTab extends PluginSettingTab {
  private readonly plugin: VaultRelayPlugin;
  private healthResult: { ok: boolean; text: string } | null = null;
  private testingConnection = false;
  private replacingToken = false;
  private draftRepo: string | null = null;
  private draftPat = "";
  private advancedOpen = false;

  constructor(app: App, plugin: VaultRelayPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  hide(): void {
    void this.commitDraftRepo();
    this.draftRepo = null;
    this.draftPat = "";
    this.replacingToken = false;
  }

  private async commitDraftRepo(): Promise<void> {
    if (this.draftRepo === null) return;
    const raw = this.draftRepo.trim();
    const parsed = parseRepoSlug(raw);
    const nextRepo = parsed ? parsed.normalized : raw;
    this.draftRepo = null;
    if (nextRepo !== this.plugin.dataState.repo) {
      await this.plugin.selectRepository(nextRepo);
    }
  }

  display(): void {
    const { containerEl } = this;
    const prevScroll = containerEl.scrollTop;
    containerEl.empty();
    containerEl.addClass("vr-settings");

    const root = containerEl;
    const hasToken = this.plugin.hasToken();
    const persistence = this.plugin.deviceConfig.tokenPersistence;

    // ═══════════════════════════════════════════════════════════════════════
    // SECTION 1: Zero-Trust private vault
    // ═══════════════════════════════════════════════════════════════════════
    new Setting(root)
      .setName("Zero-Trust private vault")
      .setDesc("Pinned single-repo boundary")
      .setHeading();

    if (this.plugin.isPublicRepoBlocked()) {
      const danger = root.createDiv({ cls: "vr-danger-banner" });
      const dTitle = danger.createDiv({ cls: "vr-danger-title" });
      const dIcon = dTitle.createSpan({ attr: { "aria-hidden": "true" } });
      setIcon(dIcon, "octagon-alert");
      dTitle.createSpan({ text: "Non-private repository permanently blocked" });
      danger.createDiv({
        cls: "vr-danger-desc",
        text: `'${this.plugin.dataState.repo}' is not private. Zero-Trust Edition never transmits notes to public repositories.`
      });
    }

    new Setting(root)
      .setName("Private repository")
      .setDesc(
        "Outbound requests are hard-pinned strictly to https://api.github.com/repos/<owner>/<repo>"
      )
      .addText((text) => {
        text.inputEl.autocomplete = "off";
        text.inputEl.spellcheck = false;
        text
          .setPlaceholder("owner/my-private-vault")
          .setValue(this.draftRepo ?? this.plugin.dataState.repo)
          .onChange((val) => {
            this.draftRepo = val;
          });
        text.inputEl.addEventListener("blur", () => {
          void this.commitDraftRepo();
        });
      });

    new Setting(root)
      .setName("Token storage mode")
      .setDesc(
        "Session RAM (recommended) wipes immediately on close; device-local persists plaintext in Obsidian localStorage"
      )
      .addDropdown((drop) =>
        drop
          .addOption("session-ram", "Session RAM only — recommended (wiped on close)")
          .addOption("device-local", "Device-local storage (plaintext localStorage)")
          .setValue(persistence)
          .onChange((val) => {
            this.plugin.setTokenPersistence(val as TokenPersistence);
            this.display();
          })
      );

    if (persistence === "device-local") {
      const warn = root.createDiv({ cls: "vr-advisory" });
      const wIcon = warn.createSpan({ cls: "vr-adv-icon", attr: { "aria-hidden": "true" } });
      setIcon(wIcon, "alert-triangle");
      warn.createSpan({
        text: "Security notice: Device-local mode stores your PAT in plaintext inside Obsidian localStorage, where other installed community plugins in the same WebView can read it."
      });
    }

    if (hasToken && !this.replacingToken) {
      const armedSetting = new Setting(root)
        .setName("Single-repo token")
        .setDesc(
          persistence === "session-ram"
            ? "Armed in session RAM (•••••••• — write-only, never written to disk or readable back)"
            : "Armed in device storage (•••••••• — write-only, cannot be viewed or exported)"
        );

      armedSetting.addButton((btn) =>
        btn.setButtonText("Replace").onClick(() => {
          this.draftPat = "";
          this.replacingToken = true;
          this.display();
        })
      );

      armedSetting.addButton((btn) =>
        btn.setButtonText("Wipe token").onClick(() => {
          this.plugin.wipeToken();
          new Notice("Token wiped from memory and device storage.");
          this.display();
        })
      );
    } else {
      let patInputEl: HTMLInputElement | null = null;
      const tokenSetting = new Setting(root)
        .setName("Single-repo token (write-only)")
        .setDesc(
          "Fine-grained PAT scoped to only this 1 private repository (Contents: Read and write). Once armed, it can never be viewed again."
        );

      tokenSetting.addText((text) => {
        patInputEl = text.inputEl;
        text.inputEl.type = "password";
        text.inputEl.autocomplete = "off";
        text.inputEl.spellcheck = false;
        text.setPlaceholder("github_pat_...").onChange((val) => {
          this.draftPat = val;
        });
      });

      tokenSetting.addButton((btn) =>
        btn
          .setButtonText("Arm token")
          .setCta()
          .onClick(() => {
            const clean = this.draftPat.trim();
            if (!clean) {
              new Notice("Paste your fine-grained single-repo PAT first.");
              return;
            }
            this.draftPat = "";
            if (patInputEl) {
              patInputEl.value = "";
            }
            this.plugin.armToken(clean);
            this.replacingToken = false;
            new Notice("Token armed (write-only).");
            this.display();
          })
      );

      if (this.replacingToken) {
        tokenSetting.addButton((btn) =>
          btn.setButtonText("Cancel").onClick(() => {
            this.draftPat = "";
            this.replacingToken = false;
            this.display();
          })
        );
      }
    }

    new Setting(root)
      .setName("Verify Zero-Trust lock")
      .setDesc(
        `Confirms private status, write scope, and auto-detects default branch (currently '${this.plugin.dataState.branch}')`
      )
      .addButton((btn) =>
        btn
          .setButtonText(this.testingConnection ? "Verifying..." : "Verify connection")
          .setCta()
          .setDisabled(this.testingConnection)
          .onClick(async () => {
            await this.commitDraftRepo();
            this.testingConnection = true;
            this.display();
            try {
              const r: RepoAccessReport = await this.plugin.verifyConnection();
              if (!r.canPush) {
                this.healthResult = {
                  ok: false,
                  text: `⚠ ${r.fullName} is read-only — set Repository permissions → Contents to 'Read and write' on GitHub.`
                };
              } else {
                this.healthResult = {
                  ok: r.isPrivate,
                  text: `✓ Pinned to ${r.fullName} • Private locked • Branch '${this.plugin.dataState.branch}' • Read & write`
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
    // SECTION 2: This device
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
          .addOption("manual", "Manual (sync on click only)")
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
      text: "Zero-Trust Edition: OAuth, Device Flow, QR export, obsidian:// URI handlers, external browser calls, and public repository sync are permanently removed. Outbound traffic is pinned strictly to https://api.github.com/repos/<owner>/<repo>."
    });

    containerEl.scrollTop = prevScroll;
  }
}
