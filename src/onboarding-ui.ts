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
 * Copies text to the OS clipboard across Desktop (Electron / popout windows / Linux)
 * and Mobile WebViews (Android / iOS), falling back to synchronous textarea selection
 * whenever async `navigator.clipboard.writeText` is unavailable or rejected.
 */
export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (!text) return false;

  try {
    const clip =
      (typeof window !== "undefined" ? window.navigator?.clipboard : undefined) ??
      (typeof navigator !== "undefined" ? navigator.clipboard : undefined);
    if (clip && typeof clip.writeText === "function") {
      await clip.writeText(text);
      return true;
    }
  } catch {
    // Fall through to synchronous DOM selection fallback
  }

  try {
    const doc = typeof activeDocument !== "undefined" ? activeDocument : null;
    if (!doc?.body) return false;

    const ta = doc.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "true");
    ta.setAttribute("aria-hidden", "true");
    ta.className = "vr-sr-copy";
    doc.body.appendChild(ta);
    try {
      ta.focus();
      ta.select();
      ta.setSelectionRange(0, text.length);
      const legacyExec = (doc as unknown as { execCommand?: (commandId: string) => boolean }).execCommand;
      return typeof legacyExec === "function" ? Boolean(legacyExec.call(doc, "copy")) : false;
    } finally {
      ta.remove();
    }
  } catch {
    return false;
  }
}

/**
 * Shared RFC 8628 Device Flow polling & lifecycle controller used by both Settings and Sync modal.
 */
export class DeviceFlowController {
  flow: DeviceFlowStart | null = null;
  starting = false;
  codeCopied = false;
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
    this.codeCopied = false;
  }

  async copyCode(): Promise<boolean> {
    if (!this.flow) return false;
    const ok = await copyTextToClipboard(this.flow.userCode);
    this.codeCopied = ok;
    if (ok) {
      new Notice(`Copied code ${this.flow.userCode}`);
    } else {
      new Notice(`Select and copy code manually: ${this.flow.userCode}`);
    }
    return ok;
  }

  openGitHub(): void {
    if (!this.flow) return;
    window.open(this.flow.verificationUri, "_blank");
  }

  async start(cb: DeviceFlowCallbacks): Promise<void> {
    this.starting = true;
    this.codeCopied = false;
    cb.onUpdate();
    try {
      const started = await this.host.beginDeviceFlow();
      this.flow = started;
      this.codeCopied = await copyTextToClipboard(started.userCode);
      if (this.codeCopied) {
        new Notice(`Copied code ${started.userCode} — click Open GitHub to authorize.`);
      }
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
          this.codeCopied = false;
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
        this.codeCopied = false;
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
    text: controller.codeCopied
      ? "Code copied — click Open GitHub, paste it, and click Authorize:"
      : "Copy this 8-character code, then open GitHub to authorize:"
  });

  const codeEl = codeBox.createDiv({
    cls: "vr-user-code",
    text: flow.userCode,
    attr: {
      role: "button",
      tabindex: "0",
      "aria-label": `Copy code ${flow.userCode}`
    }
  });
  codeEl.addEventListener("click", () => {
    void controller.copyCode().then(() => onUpdate());
  });
  codeEl.addEventListener("keydown", (ev: KeyboardEvent) => {
    if (ev.key === "Enter" || ev.key === " ") {
      ev.preventDefault();
      void controller.copyCode().then(() => onUpdate());
    }
  });

  const actRow = codeBox.createDiv({ cls: "vr-inline-create" });
  const copyBtn = actRow.createEl("button", {
    cls: controller.codeCopied ? "vr-btn" : "vr-btn vr-btn-accent",
    text: controller.codeCopied ? "Copied ✓" : "Copy code"
  });
  copyBtn.addEventListener("click", () => {
    void controller.copyCode().then(() => onUpdate());
  });

  const openBtn = actRow.createEl("button", {
    cls: controller.codeCopied ? "vr-btn vr-btn-accent" : "vr-btn",
    text: "Open GitHub ↗"
  });
  openBtn.addEventListener("click", () => {
    controller.openGitHub();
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
    void copyTextToClipboard(OBSIDIAN_HOMEPAGE_URL).then((ok) =>
      new Notice(ok ? `Copied ${OBSIDIAN_HOMEPAGE_URL}` : OBSIDIAN_HOMEPAGE_URL)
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
