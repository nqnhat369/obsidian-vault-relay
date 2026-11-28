import { App, PluginSettingTab, Setting, setIcon } from "obsidian";
import { parseRepoSlug } from "./crypto-git.ts";
import type { RepoAccessReport } from "./github-api.ts";
import type VaultRelayPlugin from "./main.ts";
import type { TriggerMode } from "./types.ts";

export class VaultRelaySettingTab extends PluginSettingTab {
  private readonly plugin: VaultRelayPlugin;
  private healthResult: { ok: boolean; text: string } | null = null;
  private testingConnection = false;
  private showToken = false;

  constructor(app: App, plugin: VaultRelayPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();

    const root = containerEl.createDiv({ cls: "vr-settings" });

    // ─── Collapsible Built-in Guide ───
    const guide = root.createEl("details", {
      cls: "vr-details",
      attr: !this.plugin.isConfigured() ? { open: "open" } : {}
    });
    guide.createEl("summary", { text: "Quick Setup (30s) & Sync Rules" });
    const ol = guide.createEl("ol", { cls: "vr-guide-list" });
    ol.createEl("li").innerHTML =
      "<strong>Create Token:</strong> GitHub → Settings → Developer settings → Fine-grained tokens → select <strong>1 private repository</strong> → grant <strong>Contents: Read and write</strong>.";
    ol.createEl("li").innerHTML =
      "<strong>Active-Node Priority:</strong> Devices and GitHub stay independent until synced. The device triggering Sync wins on every file it touched (added/edited/deleted), while untouched updates from other devices pull down automatically.";
    ol.createEl("li").innerHTML =
      "<strong>Zero Clutter:</strong> Never creates <code>(conflict-...)</code> files. Overwritten remote edits surface a 1-tap <strong>Undo</strong> button backed directly by GitHub's blob history.";

    // ─── Card 1: GitHub Storage Layer ───
    const repoCard = root.createDiv({ cls: "vr-card" });
    const repoHead = repoCard.createDiv({ cls: "vr-card-head" });
    const repoTitle = repoHead.createEl("h3", { cls: "vr-card-title" });
    const ghIcon = repoTitle.createSpan({ attr: { "aria-hidden": "true" } });
    setIcon(ghIcon, "cloud");
    repoTitle.createSpan({ text: "GitHub Repository" });
    repoHead.createSpan({ cls: "vr-tag", text: "Device-local token" });

    new Setting(repoCard)
      .setName("Repository")
      .setDesc("owner/repo or GitHub URL")
      .addText((text) =>
        text
          .setPlaceholder("owner/my-vault")
          .setValue(this.plugin.dataState.repo)
          .onChange(async (val) => {
            const parsed = parseRepoSlug(val);
            const nextRepo = parsed ? parsed.normalized : val.trim();
            if (this.plugin.dataState.repo && nextRepo && nextRepo !== this.plugin.dataState.repo) {
              this.plugin.dataState.lastSyncedSha = {};
              this.plugin.dataState.uploadedBlobCache = {};
              this.plugin.dataState.recentOverwrites = [];
            }
            this.plugin.dataState.repo = nextRepo;
            await this.plugin.persistVaultData();
            this.plugin.refreshStatusPill();
          })
      );

    new Setting(repoCard)
      .setName("Branch")
      .addText((text) =>
        text
          .setPlaceholder("main")
          .setValue(this.plugin.dataState.branch)
          .onChange(async (val) => {
            this.plugin.dataState.branch = val.trim() || "main";
            await this.plugin.persistVaultData();
          })
      );

    const tokenSetting = new Setting(repoCard)
      .setName("Access Token")
      .setDesc("Fine-grained PAT (Contents: Read & Write)");

    tokenSetting.addText((text) => {
      text.inputEl.type = this.showToken ? "text" : "password";
      text.inputEl.autocomplete = "off";
      text.inputEl.spellcheck = false;
      text
        .setPlaceholder("github_pat_...")
        .setValue(this.plugin.deviceConfig.pat)
        .onChange((val) => {
          this.plugin.deviceConfig.pat = val.trim();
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

    new Setting(repoCard).setName("Connection").addButton((btn) =>
      btn
        .setButtonText(this.testingConnection ? "Checking..." : "Verify")
        .setCta()
        .setDisabled(this.testingConnection)
        .onClick(async () => {
          this.testingConnection = true;
          this.display();
          try {
            const r: RepoAccessReport = await this.plugin.verifyConnection();
            const vis = r.isPrivate ? "Private" : "Public";
            const perm = r.canPush ? "Read/Write" : "Read-only";
            const quota = r.rateRemaining !== null ? ` • Quota ${r.rateRemaining}` : "";
            this.healthResult = {
              ok: r.canPush,
              text: `✓ ${r.fullName} (${vis} • ${perm}${quota})`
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

    // ─── Card 2: Current Device ───
    const devCard = root.createDiv({ cls: "vr-card" });
    const devHead = devCard.createDiv({ cls: "vr-card-head" });
    const devTitle = devHead.createEl("h3", { cls: "vr-card-title" });
    const devIcon = devTitle.createSpan({ attr: { "aria-hidden": "true" } });
    setIcon(devIcon, "smartphone");
    devTitle.createSpan({ text: "This Device" });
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
          .addOption("smart-auto", "Smart Auto (On open/focus + idle push)")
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
        .setName("Idle push delay (seconds)")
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

    // ─── Advanced Accordion ───
    const adv = root.createEl("details", { cls: "vr-details" });
    adv.createEl("summary", { text: "Advanced" });

    new Setting(adv)
      .setName("Sync .obsidian config")
      .setDesc("Excludes workspace*.json, cache & Token")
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
      .setName("Sync baseline cache")
      .setDesc("Does not delete Vault files")
      .addButton((btn) =>
        btn.setButtonText("Reset").onClick(async () => {
          await this.plugin.resetSyncBaselineCache();
          this.display();
        })
      );
  }
}
