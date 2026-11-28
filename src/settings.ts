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

    // ─── Collapsible Built-in Guide (All documentation lives neatly here) ───
    const guide = root.createEl("details", {
      cls: "vr-details",
      attr: !this.plugin.isConfigured() ? { open: "open" } : {}
    });
    guide.createEl("summary", { text: "Hướng dẫn thiết lập 30s & Quy tắc đồng bộ" });
    const ol = guide.createEl("ol", { cls: "vr-guide-list" });
    ol.createEl("li").innerHTML =
      "<strong>Tạo Token:</strong> GitHub → Settings → Developer settings → Fine-grained tokens → chọn đúng <strong>1 repo private</strong> → bật quyền <strong>Contents: Read and write</strong>.";
    ol.createEl("li").innerHTML =
      "<strong>Quy tắc 3 Ốc Đảo:</strong> Điện thoại, Laptop và GitHub độc lập. Máy nào bấm Đồng bộ là <strong>cửa trên</strong> cho các file máy đó đã chạm (thêm/sửa/xoá), đồng thời tự kéo về các bài mới máy này chưa đụng.";
    ol.createEl("li").innerHTML =
      "<strong>Không sinh file rác:</strong> Không bao giờ tạo file <code>(conflict-...)</code>. Nếu đè trúng bài máy kia vừa sửa, cửa sổ hiện nút <strong>Hoàn tác</strong> (khôi phục ngay từ kho GitHub bằng 1 chạm).";

    // ─── Card 1: GitHub Storage Layer ───
    const repoCard = root.createDiv({ cls: "vr-card" });
    const repoHead = repoCard.createDiv({ cls: "vr-card-head" });
    const repoTitle = repoHead.createEl("h3", { cls: "vr-card-title" });
    const ghIcon = repoTitle.createSpan({ attr: { "aria-hidden": "true" } });
    setIcon(ghIcon, "cloud");
    repoTitle.createSpan({ text: "Kho GitHub" });
    repoHead.createSpan({ cls: "vr-tag", text: "Token lưu riêng trên máy" });

    new Setting(repoCard)
      .setName("Repo")
      .setDesc("owner/repo hoặc link GitHub")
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
      .setName("Nhánh")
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
        .setTooltip(this.showToken ? "Ẩn" : "Hiện")
        .onClick(() => {
          this.showToken = !this.showToken;
          this.display();
        })
    );

    new Setting(repoCard).setName("Kết nối").addButton((btn) =>
      btn
        .setButtonText(this.testingConnection ? "Đang thử..." : "Kiểm tra")
        .setCta()
        .setDisabled(this.testingConnection)
        .onClick(async () => {
          this.testingConnection = true;
          this.display();
          try {
            const r: RepoAccessReport = await this.plugin.verifyConnection();
            const vis = r.isPrivate ? "Private" : "Public";
            const perm = r.canPush ? "Read/Write" : "Chỉ Read";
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
    devTitle.createSpan({ text: "Thiết bị này" });
    devHead.createSpan({ cls: "vr-tag", text: "Độc lập từng máy" });

    new Setting(devCard).setName("Tên máy").addText((text) =>
      text
        .setPlaceholder("Xiaomi / Laptop")
        .setValue(this.plugin.deviceConfig.deviceLabel)
        .onChange((val) => {
          this.plugin.deviceConfig.deviceLabel = val.trim() || "Device";
          this.plugin.saveDeviceConfig();
        })
    );

    new Setting(devCard)
      .setName("Chế độ")
      .addDropdown((drop) =>
        drop
          .addOption("manual", "Thủ công (Bấm mới đồng bộ)")
          .addOption("smart-auto", "Tự động (Khi mở / chuyển lại app + sau ngừng gõ)")
          .setValue(this.plugin.deviceConfig.triggerMode)
          .onChange((val) => {
            this.plugin.deviceConfig.triggerMode = val as TriggerMode;
            this.plugin.saveDeviceConfig();
            this.plugin.reconfigureAutomationTimers();
            this.display();
          })
      );

    if (this.plugin.deviceConfig.triggerMode === "smart-auto") {
      new Setting(devCard).setName("Tự đồng bộ khi mở / quay lại app").addToggle((tog) =>
        tog.setValue(this.plugin.deviceConfig.autoPullOnOpen).onChange((val) => {
          this.plugin.deviceConfig.autoPullOnOpen = val;
          this.plugin.saveDeviceConfig();
        })
      );

      new Setting(devCard)
        .setName("Chờ ngừng gõ (giây)")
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
    adv.createEl("summary", { text: "Nâng cao" });

    new Setting(adv)
      .setName("Đồng bộ .obsidian")
      .setDesc("Tự loại trừ workspace*.json, cache & Token")
      .addToggle((tog) =>
        tog.setValue(this.plugin.dataState.syncObsidianConfig).onChange(async (val) => {
          this.plugin.dataState.syncObsidianConfig = val;
          await this.plugin.persistVaultData();
          await this.plugin.refreshPendingCountQuietly();
        })
      );

    new Setting(adv)
      .setName("Giới hạn mỗi file (MB)")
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
      .setName("Bộ nhớ đối chiếu")
      .setDesc("Không xoá file trong Vault")
      .addButton((btn) =>
        btn.setButtonText("Đặt lại").onClick(async () => {
          await this.plugin.resetSyncBaselineCache();
          this.display();
        })
      );
  }
}
