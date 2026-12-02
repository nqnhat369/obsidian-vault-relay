import { Notice, setIcon } from "obsidian";
import {
  type DeviceFlowPollResult,
  type DeviceFlowStart,
  GITHUB_OAUTH_APP_NEW_URL,
  OBSIDIAN_HOMEPAGE_URL,
  VaultRelayError,
  buildPrefilledGitHubAppUrl
} from "./github-api.ts";

export interface DeviceFlowHost {
  beginDeviceFlow(): Promise<DeviceFlowStart>;
  pollDeviceFlowStep(deviceCode: string): Promise<DeviceFlowPollResult>;
}

export interface DeviceFlowCallbacks {
  onUpdate: () => void;
  onAuthorized: () => Promise<void>;
  onRateLimitFallback?: () => void;
}

/**
 * Shared RFC 8628 Device Flow polling & lifecycle controller used by both Settings and Sync modal.
 */
export class DeviceFlowController {
  flow: DeviceFlowStart | null = null;
  starting = false;
  private pollTimer: number | null = null;
  private cancelled = false;
  private readonly host: DeviceFlowHost;

  constructor(host: DeviceFlowHost) {
    this.host = host;
  }

  stop(): void {
    this.cancelled = true;
    if (this.pollTimer !== null) {
      window.clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
  }

  cancel(): void {
    this.stop();
    this.flow = null;
  }

  async copyAndOpen(): Promise<void> {
    if (!this.flow) return;
    try {
      await navigator.clipboard.writeText(this.flow.userCode);
    } catch {
      // Clipboard blocked in some mobile WebViews
    }
    window.open(this.flow.verificationUri, "_blank");
  }

  async start(cb: DeviceFlowCallbacks): Promise<void> {
    this.starting = true;
    cb.onUpdate();
    try {
      const started = await this.host.beginDeviceFlow();
      this.flow = started;
      try {
        await navigator.clipboard.writeText(started.userCode);
        new Notice(`Code ${started.userCode} copied — paste on GitHub and click Authorize.`);
      } catch {
        // Clipboard blocked
      }
      window.open(started.verificationUri, "_blank");
      this.startPolling(started, cb);
    } catch (err) {
      if (err instanceof VaultRelayError && err.kind === "rate-limit") {
        cb.onRateLimitFallback?.();
      }
      new Notice(err instanceof Error ? err.message : String(err));
    } finally {
      this.starting = false;
      cb.onUpdate();
    }
  }

  private startPolling(currentFlow: DeviceFlowStart, cb: DeviceFlowCallbacks): void {
    this.stop();
    this.cancelled = false;
    let waitSec = currentFlow.interval;

    const scheduleNext = () => {
      this.pollTimer = window.setTimeout(() => {
        void tick();
      }, waitSec * 1000);
    };

    const tick = async () => {
      if (this.cancelled || !this.flow) return;
      try {
        const res = await this.host.pollDeviceFlowStep(currentFlow.deviceCode);
        if (this.cancelled) return;
        if (res.status === "authorized") {
          this.flow = null;
          await cb.onAuthorized();
          cb.onUpdate();
          return;
        }
        if (res.status === "slow_down") {
          waitSec = res.interval;
        }
        scheduleNext();
      } catch (err) {
        this.flow = null;
        new Notice(err instanceof Error ? err.message : String(err));
        cb.onUpdate();
      }
    };

    scheduleNext();
  }
}

export function renderDeviceCodeCard(
  parent: HTMLElement,
  controller: DeviceFlowController,
  onUpdate: () => void
): void {
  const flow = controller.flow;
  if (!flow) return;

  const codeBox = parent.createDiv({ cls: "vr-device-code-box" });
  codeBox.createDiv({
    cls: "vr-qr-caption",
    text: "Code copied! Paste it on GitHub and click Authorize:"
  });
  codeBox.createDiv({ cls: "vr-user-code", text: flow.userCode });

  const actRow = codeBox.createDiv({ cls: "vr-inline-create" });
  const openBtn = actRow.createEl("button", {
    cls: "vr-btn vr-btn-accent",
    text: "Copy & open GitHub ↗"
  });
  openBtn.addEventListener("click", () => {
    void controller.copyAndOpen();
  });

  const cancelBtn = actRow.createEl("button", { cls: "vr-btn", text: "Cancel" });
  cancelBtn.addEventListener("click", () => {
    controller.cancel();
    onUpdate();
  });
}

export function renderClientIdGuide(
  parent: HTMLElement,
  opts: {
    open: boolean;
    onToggle?: (isOpen: boolean) => void;
    ensureAppSlug: () => string;
  }
): void {
  const guide = parent.createEl("details", { cls: "vr-details" });
  if (opts.open) {
    guide.setAttribute("open", "");
  }
  if (opts.onToggle) {
    const toggleCb = opts.onToggle;
    guide.addEventListener("toggle", () => {
      toggleCb(guide.open);
    });
  }

  guide.createEl("summary", {
    text: "Step-by-step guide: create a personal GitHub OAuth or GitHub App Client ID (30s)"
  });

  const quickBtns = guide.createDiv({ cls: "vr-inline-create" });
  const oauthFormBtn = quickBtns.createEl("button", {
    cls: "vr-btn vr-btn-sm vr-btn-accent",
    text: "Open OAuth app form ↗"
  });
  oauthFormBtn.addEventListener("click", () => {
    window.open(GITHUB_OAUTH_APP_NEW_URL, "_blank");
  });

  const ghAppBtn = quickBtns.createEl("button", {
    cls: "vr-btn vr-btn-sm",
    text: "Single-repo GitHub App ↗"
  });
  ghAppBtn.addEventListener("click", () => {
    const slug = opts.ensureAppSlug();
    window.open(buildPrefilledGitHubAppUrl(slug), "_blank");
  });

  const copyUrlBtn = quickBtns.createEl("button", {
    cls: "vr-btn vr-btn-sm",
    text: "Copy https://obsidian.md"
  });
  copyUrlBtn.addEventListener("click", () => {
    void navigator.clipboard.writeText(OBSIDIAN_HOMEPAGE_URL).then(
      () => new Notice(`Copied ${OBSIDIAN_HOMEPAGE_URL}`),
      () => new Notice(OBSIDIAN_HOMEPAGE_URL)
    );
  });

  const steps = guide.createEl("ol", { cls: "vr-guide-list" });
  const addStep = (lead: string, detail: string) => {
    const li = steps.createEl("li");
    li.createEl("strong", { text: lead });
    li.createSpan({ text: ` ${detail}` });
  };

  addStep("Application name:", "Enter any name you want (for example: My Vault Relay).");
  addStep("Homepage URL:", "Paste https://obsidian.md.");
  addStep("Callback / redirect URL:", "Paste https://obsidian.md and leave wildcard matching unchecked.");
  addStep("Enable Device Flow:", "Check 'Enable Device Flow' so you can sign in with an 8-character code.");
  addStep(
    "Register & paste Client ID:",
    "Click Register application (or Create GitHub App), copy only the Client ID (Ov23li... or Iv23li... — never create a client secret), and paste it into Client ID."
  );
}

export function renderPublicRepoBanner(
  parent: HTMLElement,
  repoLabel: string,
  detailSuffix: string
): void {
  const danger = parent.createDiv({ cls: "vr-danger-banner" });
  const dTitle = danger.createDiv({ cls: "vr-danger-title" });
  const dIcon = dTitle.createSpan({ attr: { "aria-hidden": "true" } });
  setIcon(dIcon, "octagon-alert");
  dTitle.createSpan({ text: "Public repository blocked" });
  danger.createDiv({
    cls: "vr-danger-desc",
    text: `'${repoLabel}' is public — anyone online could view your notes. ${detailSuffix}`
  });
}
