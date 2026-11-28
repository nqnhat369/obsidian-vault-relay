import { App, PluginSettingTab, Setting, setIcon } from "obsidian";
import { parseRepoSlug } from "./crypto-git.ts";
import type { RepoAccessReport } from "./github-api.ts";
import type VaultRelayPlugin from "./main.ts";
import type { TriggerMode } from "./types.ts";

export class VaultRelaySettingTab extends PluginSettingTab {
  private readonly plugin: VaultRelayPlugin;
  private healthResult: { ok: boolean; title: string; detail: string } | null = null;
  private testingConnection = false;
  private showToken = false;

  constructor(app: App, plugin: VaultRelayPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();

    const root = containerEl.createDiv({ cls: "vr-settings-root" });

    // ═══════════════════════════════════════════════════════════════════════
    // CARD 1: GitHub Private Repository & Device-Local PAT
    // ═══════════════════════════════════════════════════════════════════════
    const repoCard = root.createDiv({ cls: "vr-settings-card" });
    const repoHeader = repoCard.createDiv({ cls: "vr-card-header" });
    const repoTitle = repoHeader.createEl("h3", { cls: "vr-card-title" });
    const ghIcon = repoTitle.createSpan({ attr: { "aria-hidden": "true" } });
    setIcon(ghIcon, "git-branch");
    repoTitle.createSpan({ text: "Kết nối Kho GitHub Cố định (Private)" });

    const secPill = repoHeader.createSpan({ cls: "vr-security-pill" });
    const lockIcon = secPill.createSpan({ attr: { "aria-hidden": "true" } });
    setIcon(lockIcon, "shield-check");
    secPill.createSpan({ text: "Zero-.git • Token cất riêng trên máy" });

    new Setting(repoCard)
      .setName("Kho lưu trữ GitHub (owner/repo)")
      .setDesc("Nhập dạng owner/ten-repo hoặc dán nguyên đường dẫn https://github.com/owner/ten-repo")
      .addText((text) =>
        text
          .setPlaceholder("alann5245-crypto/my-obsidian-vault")
          .setValue(this.plugin.dataState.repo)
          .onChange(async (val) => {
            const parsed = parseRepoSlug(val);
            const nextRepo = parsed ? parsed.normalized : val.trim();
            if (this.plugin.dataState.repo && nextRepo && nextRepo !== this.plugin.dataState.repo) {
              // Reset baseline caches when switching to a different repository
              this.plugin.dataState.lastSyncedSha = {};
              this.plugin.dataState.uploadedBlobCache = {};
            }
            this.plugin.dataState.repo = nextRepo;
            await this.plugin.persistVaultData();
            this.plugin.refreshStatusPill();
          })
      );

    new Setting(repoCard)
      .setName("Nhánh đồng bộ (Branch)")
      .setDesc("Mặc định là main (nếu repo cũ của bạn dùng master hãy điền master)")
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
      .setName("Fine-grained Personal Access Token")
      .setDesc(
        "Khuyên dùng Fine-grained Token chỉ bật quyền 'Contents: Read and write' cho đúng 1 repo private. Token KHÔNG bao giờ lưu vào file trong Vault."
      );

    let tokenInputEl: HTMLInputElement | null = null;
    tokenSetting.addText((text) => {
      tokenInputEl = text.inputEl;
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

    tokenSetting.addExtraButton((btn) => {
      btn
        .setIcon(this.showToken ? "eye-off" : "eye")
        .setTooltip(this.showToken ? "Ẩn Token" : "Hiện Token")
        .onClick(() => {
          this.showToken = !this.showToken;
          if (tokenInputEl) {
            tokenInputEl.type = this.showToken ? "text" : "password";
          }
          this.display();
        });
    });

    new Setting(repoCard)
      .setName("Kiểm tra kết nối & Quyền Token")
      .setDesc("Xác minh repo private, nhánh mặc định và quyền ghi trước khi đồng bộ")
      .addButton((btn) => {
        btn
          .setButtonText(this.testingConnection ? "Đang kiểm tra..." : "Kiểm tra kết nối")
          .setCta()
          .setDisabled(this.testingConnection)
          .onClick(async () => {
            this.testingConnection = true;
            this.display();
            try {
              const report: RepoAccessReport = await this.plugin.verifyConnection();
              const visLabel = report.isPrivate ? "Private Repo (An toàn)" : "Public Repo (Cảnh báo: Công khai!)";
              const writeLabel = report.canPush ? "Đủ quyền Read & Write" : "Chỉ có quyền Read (thiếu quyền Write!)";
              const quotaLabel =
                report.rateRemaining !== null && report.rateLimit !== null
                  ? ` • Quota API còn ${report.rateRemaining}/${report.rateLimit}`
                  : "";
              const branchHint =
                report.defaultBranch && report.defaultBranch !== this.plugin.dataState.branch
                  ? ` (Lưu ý: nhánh mặc định của repo đang là '${report.defaultBranch}')`
                  : "";

              this.healthResult = {
                ok: report.canPush,
                title: `Kết nối thành công tới ${report.fullName}`,
                detail: `${visLabel} • ${writeLabel}${quotaLabel}${branchHint}`
              };
            } catch (err) {
              this.healthResult = {
                ok: false,
                title: "Không kết nối được tới GitHub",
                detail: err instanceof Error ? err.message : String(err)
              };
            } finally {
              this.testingConnection = false;
              this.display();
            }
          });
      });

    if (this.healthResult) {
      const box = repoCard.createDiv({
        cls: `vr-health-box ${this.healthResult.ok ? "is-ok" : "is-err"}`
      });
      box.createEl("strong", { text: this.healthResult.title });
      box.createSpan({ text: this.healthResult.detail });
    }

    // ═══════════════════════════════════════════════════════════════════════
    // CARD 2: Per-Device Trigger Mode (Laptop Offline vs Xiaomi 4G)
    // ═══════════════════════════════════════════════════════════════════════
    const deviceCard = root.createDiv({ cls: "vr-settings-card" });
    const devHeader = deviceCard.createDiv({ cls: "vr-card-header" });
    const devTitle = devHeader.createEl("h3", { cls: "vr-card-title" });
    const devIcon = devTitle.createSpan({ attr: { "aria-hidden": "true" } });
    setIcon(devIcon, "smartphone");
    devTitle.createSpan({ text: "Chế độ hoạt động trên thiết bị này" });

    const localBadge = devHeader.createSpan({ cls: "vr-security-pill", text: "Lưu riêng từng máy" });
    localBadge.setAttribute("title", "Laptop và điện thoại Xiaomi có thể chọn chế độ khác nhau mà không đè lên nhau");

    new Setting(deviceCard)
      .setName("Tên gọi thiết bị này")
      .setDesc("Hiển thị trong lịch sử commit và hậu tố tên file nếu phát sinh xung đột")
      .addText((text) =>
        text
          .setPlaceholder("Xiaomi / Laptop")
          .setValue(this.plugin.deviceConfig.deviceLabel)
          .onChange((val) => {
            this.plugin.deviceConfig.deviceLabel = val.trim() || "Device";
            this.plugin.saveDeviceConfig();
          })
      );

    new Setting(deviceCard)
      .setName("Cơ chế kích hoạt đồng bộ")
      .setDesc(
        "Laptop không có Wi-Fi (chỉ phát Hotspot 4G khi cần) nên để Thủ công 1 chạm. Điện thoại Xiaomi có thể bật Tự động thông minh."
      )
      .addDropdown((drop) =>
        drop
          .addOption("manual", "Thủ công 1 chạm (Im lặng khi offline — khuyên dùng cho Laptop)")
          .addOption("smart-auto", "Tự động thông minh (Kéo khi mở app + đẩy sau khi ngừng gõ)")
          .setValue(this.plugin.deviceConfig.triggerMode)
          .onChange((val) => {
            this.plugin.deviceConfig.triggerMode = val as TriggerMode;
            this.plugin.saveDeviceConfig();
            this.plugin.reconfigureAutomationTimers();
            this.display();
          })
      );

    if (this.plugin.deviceConfig.triggerMode === "smart-auto") {
      new Setting(deviceCard)
        .setName("Tự kiểm tra & kéo bài mới khi vừa mở Obsidian")
        .setDesc("Nếu lúc mở máy đang tắt 4G sẽ tự bỏ qua êm ái, không hiện thông báo lỗi làm phiền")
        .addToggle((tog) =>
          tog.setValue(this.plugin.deviceConfig.autoPullOnOpen).onChange((val) => {
            this.plugin.deviceConfig.autoPullOnOpen = val;
            this.plugin.saveDeviceConfig();
          })
        );

      new Setting(deviceCard)
        .setName("Thời gian chờ sau khi ngừng gõ để tự đẩy (giây)")
        .setDesc("Gom toàn bộ lần gõ chữ vào 1 lần đẩy duy nhất để tiết kiệm pin & 4G trên Xiaomi (10 – 120 giây)")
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
    // ACCORDION: Advanced Options (Collapsed by default to avoid overwhelm)
    // ═══════════════════════════════════════════════════════════════════════
    const advDetails = root.createEl("details", { cls: "vr-advanced-details" });
    advDetails.createEl("summary", { text: "Tuỳ chọn nâng cao (thư mục .obsidian, giới hạn file nặng & đặt lại bộ đệm)" });

    new Setting(advDetails)
      .setName("Đồng bộ cấu hình .obsidian an toàn")
      .setDesc(
        "Mặc định tắt. Khi bật sẽ đồng bộ giao diện, phím tắt và plugin nhưng luôn khoá cứng workspace*.json, cache và Access Token."
      )
      .addToggle((tog) =>
        tog.setValue(this.plugin.dataState.syncObsidianConfig).onChange(async (val) => {
          this.plugin.dataState.syncObsidianConfig = val;
          await this.plugin.persistVaultData();
          await this.plugin.refreshPendingCountQuietly();
        })
      );

    new Setting(advDetails)
      .setName("Ngưỡng bỏ qua file quá nặng (MB)")
      .setDesc("Tránh tràn bộ nhớ WebView Android và tránh tốn sạch 4G Hotspot với video/PDF lớn (mặc định 15 MB)")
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

    new Setting(advDetails)
      .setName("Làm mới bộ nhớ đối chiếu SHA-1")
      .setDesc(
        "Chỉ xoá bảng nhớ trạng thái đồng bộ nội bộ (không xoá bất kỳ ghi chú nào trong Vault hay trên GitHub)"
      )
      .addButton((btn) =>
        btn.setButtonText("Đặt lại bộ nhớ đệm").onClick(async () => {
          await this.plugin.resetSyncBaselineCache();
          this.display();
        })
      );
  }
}
