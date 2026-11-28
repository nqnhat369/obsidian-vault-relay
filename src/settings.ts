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
  private draftPat = "";

  constructor(app: App, plugin: VaultRelayPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  hide(): void {
    this.draftPat = "";
    this.replacingToken = false;
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();

    const root = containerEl.createDiv({ cls: "vr-settings" });
    const hasToken = this.plugin.hasToken();
    const persistence = this.plugin.deviceConfig.tokenPersistence;

    // ═══════════════════════════════════════════════════════════════════════
    // CARD 1: Zero-Trust Private Target & Write-Only Token
    // ═══════════════════════════════════════════════════════════════════════
    const secCard = root.createDiv({ cls: "vr-card" });
    const secHead = secCard.createDiv({ cls: "vr-card-head" });
    const secTitle = secHead.createEl("h3", { cls: "vr-card-title" });
    const shieldIcon = secTitle.createSpan({ attr: { "aria-hidden": "true" } });
    setIcon(shieldIcon, "shield-check");
    secTitle.createSpan({ text: "1. Zero-Trust Private Vault" });
    secHead.createSpan({
      cls: "vr-tag",
      text: "Pinned Single-Repo"
    });

    if (this.plugin.isPublicRepoBlocked()) {
      const danger = secCard.createDiv({ cls: "vr-danger-banner" });
      const dTitle = danger.createDiv({ cls: "vr-danger-title" });
      const dIcon = dTitle.createSpan({ attr: { "aria-hidden": "true" } });
      setIcon(dIcon, "octagon-alert");
      dTitle.createSpan({ text: "Non-Private Repository Permanently Blocked" });
      danger.createDiv({
        cls: "vr-danger-desc",
        text: `'${this.plugin.dataState.repo}' is NOT Private. Zero-Trust Edition never transmits notes to public repositories.`
      });
    }

    new Setting(secCard)
      .setName("Private repository")
      .setDesc(
        "Outbound requests are hard-pinned strictly to https://api.github.com/repos/<owner>/<repo>"
      )
      .addText((text) => {
        text.inputEl.autocomplete = "off";
        text.inputEl.spellcheck = false;
        text
          .setPlaceholder("owner/my-private-vault")
          .setValue(this.plugin.dataState.repo)
          .onChange(async (val) => {
            const parsed = parseRepoSlug(val);
            const nextRepo = parsed ? parsed.normalized : val.trim();
            await this.plugin.selectRepository(nextRepo);
          });
      });

    new Setting(secCard)
      .setName("Token storage mode")
      .setDesc(
        "Device-local stays out of Vault files; Session RAM wipes immediately when Obsidian closes"
      )
      .addDropdown((drop) =>
        drop
          .addOption("device-local", "Device-local storage (persists on this device)")
          .addOption("session-ram", "Session RAM only (wiped on close)")
          .setValue(persistence)
          .onChange((val) => {
            this.plugin.setTokenPersistence(val as TokenPersistence);
            this.display();
          })
      );

    if (hasToken && !this.replacingToken) {
      const armedSetting = new Setting(secCard)
        .setName("Single-Repo Token")
        .setDesc(
          persistence === "session-ram"
            ? "Armed in Session RAM (•••••••• — write-only, never written to disk or readable back)"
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
        btn.setButtonText("Wipe Token").onClick(() => {
          this.plugin.wipeToken();
          new Notice("Token wiped from memory and device storage.");
          this.display();
        })
      );
    } else {
      let patInputEl: HTMLInputElement | null = null;
      const tokenSetting = new Setting(secCard)
        .setName("Single-Repo Token (Write-only)")
        .setDesc(
          "Fine-grained PAT scoped to ONLY this 1 Private repository (Contents: Read and write). Once armed, it can never be viewed again."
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
          .setButtonText("Arm Token")
          .setCta()
          .onClick(() => {
            const clean = this.draftPat.trim();
            if (!clean) {
              new Notice("Paste your Fine-grained Single-Repo PAT first.");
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

    new Setting(secCard)
      .setName("Verify Zero-Trust lock")
      .setDesc(
        `Confirms Private status, write scope, and auto-detects default branch (currently '${this.plugin.dataState.branch}')`
      )
      .addButton((btn) =>
        btn
          .setButtonText(this.testingConnection ? "Verifying..." : "Verify Connection")
          .setCta()
          .setDisabled(this.testingConnection)
          .onClick(async () => {
            this.testingConnection = true;
            this.display();
            try {
              const r: RepoAccessReport = await this.plugin.verifyConnection();
              if (!r.canPush) {
                this.healthResult = {
                  ok: false,
                  text: `⚠ ${r.fullName} is Read-only — set Repository permissions → Contents to 'Read and write' on GitHub.`
                };
              } else {
                this.healthResult = {
                  ok: r.isPrivate,
                  text: `✓ Pinned to ${r.fullName} • Private Locked • Branch '${this.plugin.dataState.branch}' • Read & Write`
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
      secCard.createDiv({
        cls: `vr-health ${this.healthResult.ok ? "is-ok" : "is-err"}`,
        text: this.healthResult.text
      });
    }

    // ═══════════════════════════════════════════════════════════════════════
    // CARD 2: This Device
    // ═══════════════════════════════════════════════════════════════════════
    const devCard = root.createDiv({ cls: "vr-card" });
    const devHead = devCard.createDiv({ cls: "vr-card-head" });
    const devTitle = devHead.createEl("h3", { cls: "vr-card-title" });
    const devIcon = devTitle.createSpan({ attr: { "aria-hidden": "true" } });
    setIcon(devIcon, "smartphone");
    devTitle.createSpan({ text: "2. This Device" });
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
          .addOption("manual", "Manual (Sync on click only)")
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
    // ACCORDION: Advanced (Branch, .obsidian, Max File Size, Index)
    // ═══════════════════════════════════════════════════════════════════════
    const adv = root.createEl("details", { cls: "vr-details" });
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

    new Setting(adv)
      .setName("Sync .obsidian settings")
      .setDesc("Automatically excludes workspace layouts, cache, and plugin data.json")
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
      text: "Zero-Trust Edition: OAuth, Device Flow, QR export, obsidian:// URI handlers, external browser calls, and public repository sync are permanently removed. Outbound traffic is pinned strictly to https://api.github.com/repos/<owner>/<repo>."
    });
  }
}
