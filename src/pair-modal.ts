import { App, Modal, Notice, setIcon } from "obsidian";
import { copyTextToClipboard } from "./onboarding-ui.ts";
import {
  type PairingPayload,
  decodeEncryptedPairingInput,
  decodePairingInput,
  encodeEncryptedPairingUri,
  encodePairingUri,
  generatePairingPin,
  generateQrSvg,
  isEncryptedPairingInput,
  validatePairingPayload
} from "./qr-svg.ts";

export interface PairModalHost {
  canExportPairing(): boolean;
  getExistingRepo(): string;
  buildPairingPayload(): PairingPayload;
  applyPairingPayload(payload: PairingPayload): Promise<void>;
  registerActiveModal?(modal: { close: () => void }): () => void;
}

export type PairModalMode = "send" | "receive" | "unlock" | "confirm";

export class PairDeviceModal extends Modal {
  private readonly host: PairModalHost;
  private mode: PairModalMode;
  private incomingPayload: PairingPayload | null;
  private encryptedRawUri: string;
  private secondsLeft = 60;
  private countdownTimer: number | null = null;
  private countdownCaptionEl: HTMLElement | null = null;
  private unregisterModal: (() => void) | null = null;

  private draftSendPin = generatePairingPin(8);
  private activeEncryptedUri: string | null = null;
  private encryptingPin = false;

  private pasteValue = "";
  private unlockPin = "";
  private unlocking = false;
  private applying = false;

  constructor(
    app: App,
    host: PairModalHost,
    initialMode?: PairModalMode,
    incomingPayload?: PairingPayload,
    encryptedRawUri?: string
  ) {
    super(app);
    this.host = host;
    this.incomingPayload = incomingPayload ?? null;
    this.encryptedRawUri = encryptedRawUri ?? "";
    this.mode =
      initialMode ??
      (encryptedRawUri
        ? "unlock"
        : incomingPayload
          ? "confirm"
          : host.canExportPairing()
            ? "send"
            : "receive");
  }

  onOpen(): void {
    this.modalEl.addClass("vr-sync-dialog");
    this.unregisterModal = this.host.registerActiveModal?.(this) ?? null;
    this.startTimerIfSending();
    this.render();
  }

  onClose(): void {
    this.stopTimer();
    this.draftSendPin = "";
    this.activeEncryptedUri = null;
    this.unlockPin = "";
    this.unregisterModal?.();
    this.unregisterModal = null;
    this.countdownCaptionEl = null;
    this.contentEl.empty();
  }

  private stopTimer(): void {
    if (this.countdownTimer !== null) {
      window.clearInterval(this.countdownTimer);
      this.countdownTimer = null;
    }
  }

  private formatHideCountdown(): string {
    if (this.activeEncryptedUri) {
      return `Encrypted QR (15m cryptographic expiry) • Hiding from screen in ${this.secondsLeft}s`;
    }
    return `Hiding QR from screen in ${this.secondsLeft}s — token itself remains active until revoked on GitHub`;
  }

  private startTimerIfSending(): void {
    this.stopTimer();
    if (this.mode !== "send" || !this.host.canExportPairing()) return;
    this.secondsLeft = 60;
    this.countdownTimer = window.setInterval(() => {
      this.secondsLeft = Math.max(0, this.secondsLeft - 1);
      if (this.secondsLeft === 0) {
        this.stopTimer();
        this.render();
        return;
      }
      if (this.countdownCaptionEl) {
        this.countdownCaptionEl.setText(this.formatHideCountdown());
      }
    }, 1000);
  }

  private render(): void {
    const { contentEl } = this;
    contentEl.empty();
    this.countdownCaptionEl = null;

    const root = contentEl.createDiv({ cls: "vr-modal" });

    // ─── Unlock PIN-Encrypted Pairing Link (Issue #5) ───
    if (this.mode === "unlock" && this.encryptedRawUri) {
      const box = root.createDiv({ cls: "vr-stage-box" });
      box.createDiv({
        cls: "vr-status-row",
        text: "Unlock encrypted pairing link"
      });
      box.createDiv({
        cls: "vr-qr-caption",
        text: "Enter the PIN or passphrase set on your other device to decrypt and review the repository details:"
      });
      box.createEl("label", {
        cls: "vr-field-label",
        text: "Pairing PIN",
        attr: { for: "vr-pair-unlock-pin" }
      });
      const pinInput = box.createEl("input", {
        cls: "vr-pair-input",
        attr: {
          id: "vr-pair-unlock-pin",
          type: "password",
          placeholder: "Enter 6+ character PIN...",
          autocomplete: "off"
        }
      });
      pinInput.value = this.unlockPin;
      pinInput.addEventListener("input", () => {
        this.unlockPin = pinInput.value;
      });

      const footer = root.createDiv({ cls: "vr-footer" });
      const unlockBtn = footer.createEl("button", {
        cls: "vr-btn vr-btn-accent vr-btn-main",
        text: this.unlocking ? "Decrypting..." : "Unlock & review"
      });
      unlockBtn.disabled = this.unlocking;
      unlockBtn.addEventListener("click", () => {
        void this.handleUnlockEncrypted();
      });

      const cancelBtn = footer.createEl("button", { cls: "vr-btn", text: "Cancel" });
      cancelBtn.addEventListener("click", () => this.close());
      return;
    }

    // ─── Explicit Deep-Link / Pairing Confirmation Gate (Issue #1) ───
    if (this.mode === "confirm" && this.incomingPayload) {
      const check = validatePairingPayload(this.incomingPayload, this.host.getExistingRepo());
      if (!check.ok) {
        const errBox = root.createDiv({ cls: "vr-danger-banner" });
        errBox.createDiv({ cls: "vr-danger-title", text: "Invalid pairing link" });
        errBox.createDiv({ cls: "vr-danger-desc", text: check.error });
        const footer = root.createDiv({ cls: "vr-footer" });
        const closeBtn = footer.createEl("button", { cls: "vr-btn vr-btn-main", text: "Close" });
        closeBtn.addEventListener("click", () => this.close());
        return;
      }

      const { normalized, replacesExistingRepo, previousRepo } = check;
      if (replacesExistingRepo) {
        const danger = root.createDiv({ cls: "vr-danger-banner" });
        const dTitle = danger.createDiv({ cls: "vr-danger-title" });
        const dIcon = dTitle.createSpan({ attr: { "aria-hidden": "true" } });
        setIcon(dIcon, "octagon-alert");
        dTitle.createSpan({ text: "Replace existing repository?" });
        danger.createDiv({
          cls: "vr-danger-desc",
          text: `This pairing request will replace '${previousRepo}' with '${normalized.repo}' and overwrite your saved token. Only confirm if you scanned this QR code from your own device.`
        });
      } else {
        const warn = root.createDiv({ cls: "vr-advisory" });
        const iconSpan = warn.createSpan({ cls: "vr-adv-icon", attr: { "aria-hidden": "true" } });
        setIcon(iconSpan, "shield-alert");
        warn.createSpan({
          text: "Confirm device pairing only if you initiated this QR code or pairing link from your own device. Never confirm links from untrusted notes or websites."
        });
      }

      const summaryBox = root.createDiv({ cls: "vr-stage-box" });
      summaryBox.createDiv({ cls: "vr-status-row", text: "Incoming pairing details" });

      const list = summaryBox.createDiv({ cls: "vr-file-list" });
      const addDetail = (label: string, value: string) => {
        const row = list.createDiv({ cls: "vr-file-row" });
        row.createSpan({ cls: "vr-file-note", text: label });
        row.createSpan({ cls: "vr-file-path", text: value });
      };
      addDetail("Repository", normalized.repo);
      addDetail(
        "Branch",
        normalized.customBranchLocked ? `${normalized.branch} (locked)` : `${normalized.branch} (auto)`
      );
      addDetail(
        "Auth method",
        normalized.authMethod === "manual-pat" ? "Personal access token" : "GitHub OAuth / App"
      );

      const footer = root.createDiv({ cls: "vr-footer" });
      const confirmBtn = footer.createEl("button", {
        cls: "vr-btn vr-btn-accent vr-btn-main",
        text: this.applying ? "Pairing..." : "Confirm & pair"
      });
      confirmBtn.disabled = this.applying;
      confirmBtn.addEventListener("click", () => {
        void this.confirmAndApply(normalized);
      });

      const cancelBtn = footer.createEl("button", {
        cls: "vr-btn",
        text: "Cancel"
      });
      cancelBtn.disabled = this.applying;
      cancelBtn.addEventListener("click", () => {
        this.close();
      });
      return;
    }

    // ─── Mode Switcher (Send vs Receive) ───
    const seg = root.createDiv({ cls: "vr-seg-bar" });
    const sendTab = seg.createEl("button", {
      cls: `vr-seg-btn${this.mode === "send" ? " is-active" : ""}`,
      text: "Show QR code"
    });
    sendTab.disabled = !this.host.canExportPairing();
    sendTab.addEventListener("click", () => {
      this.mode = "send";
      this.startTimerIfSending();
      this.render();
    });

    const recvTab = seg.createEl("button", {
      cls: `vr-seg-btn${this.mode === "receive" ? " is-active" : ""}`,
      text: "Paste pairing code"
    });
    recvTab.addEventListener("click", () => {
      this.mode = "receive";
      this.stopTimer();
      this.render();
    });

    if (this.mode === "send" && this.host.canExportPairing()) {
      const warn = root.createDiv({ cls: "vr-advisory" });
      const iconSpan = warn.createSpan({ cls: "vr-adv-icon", attr: { "aria-hidden": "true" } });
      setIcon(iconSpan, this.activeEncryptedUri ? "shield-check" : "shield-alert");
      warn.createSpan({
        text: this.activeEncryptedUri
          ? "Encrypted with AES-256-GCM and a 15-minute cryptographic expiry. Enter the same PIN on your phone to unlock."
          : "Unencrypted QR: click Encrypt QR below using the auto-generated 8-character PIN for AES-256 encryption + 15m expiry, or scan only in private."
      });

      // Auto-generated 8-char alphanumeric PIN encryption bar
      const pinBox = root.createDiv({ cls: "vr-stage-box" });
      pinBox.createEl("label", {
        cls: "vr-field-label",
        text: "Encryption PIN (6+ chars, 8-char random generated)",
        attr: { for: "vr-pair-send-pin" }
      });
      const pinRow = pinBox.createDiv({ cls: "vr-inline-create" });
      const sendPinInput = pinRow.createEl("input", {
        cls: "vr-pair-input",
        attr: {
          id: "vr-pair-send-pin",
          type: "text",
          placeholder: "6+ character PIN...",
          autocomplete: "off",
          spellcheck: "false"
        }
      });
      sendPinInput.value = this.draftSendPin;
      sendPinInput.addEventListener("input", () => {
        this.draftSendPin = sendPinInput.value;
      });

      const encryptBtn = pinRow.createEl("button", {
        cls: "vr-btn vr-btn-sm vr-btn-accent",
        text: this.encryptingPin ? "Encrypting..." : "Encrypt QR"
      });
      encryptBtn.disabled = this.encryptingPin;
      encryptBtn.addEventListener("click", () => {
        void this.handleEncryptQr();
      });

      const regenPinBtn = pinRow.createEl("button", {
        cls: "vr-btn vr-btn-sm",
        text: "New PIN"
      });
      regenPinBtn.addEventListener("click", () => {
        this.draftSendPin = generatePairingPin(8);
        this.activeEncryptedUri = null;
        this.render();
      });

      if (this.activeEncryptedUri) {
        const clearPinBtn = pinRow.createEl("button", {
          cls: "vr-btn vr-btn-sm",
          text: "Use unencrypted"
        });
        clearPinBtn.addEventListener("click", () => {
          this.activeEncryptedUri = null;
          this.startTimerIfSending();
          this.render();
        });
      }

      if (this.secondsLeft > 0) {
        const uri = this.activeEncryptedUri ?? encodePairingUri(this.host.buildPairingPayload());
        const qrWrap = root.createDiv({ cls: "vr-qr-wrap" });
        const qrFrame = qrWrap.createDiv({ cls: "vr-qr-frame" });
        const parsedDoc = new DOMParser().parseFromString(generateQrSvg(uri, 212), "image/svg+xml");
        if (parsedDoc.documentElement) {
          qrFrame.appendChild(activeDocument.importNode(parsedDoc.documentElement, true));
        }
        this.countdownCaptionEl = qrWrap.createDiv({
          cls: "vr-qr-caption",
          text: this.formatHideCountdown()
        });

        const footer = root.createDiv({ cls: "vr-footer" });
        const copyBtn = footer.createEl("button", {
          cls: "vr-btn vr-btn-main",
          text: this.activeEncryptedUri ? "Copy encrypted pairing code" : "Copy pairing code"
        });
        copyBtn.addEventListener("click", () => {
          void copyTextToClipboard(uri).then((ok) =>
            new Notice(
              ok
                ? "Pairing code copied — paste it in Vault Relay on your other device."
                : "Could not access clipboard on this device — scan the QR code above."
            )
          );
        });
      } else {
        const hiddenBox = root.createDiv({ cls: "vr-stage-box" });
        hiddenBox.createDiv({
          cls: "vr-status-row",
          text: "QR code hidden from screen."
        });
        const showAgainBtn = root.createEl("button", {
          cls: "vr-btn vr-btn-accent",
          text: "Show QR code again"
        });
        showAgainBtn.addEventListener("click", () => {
          this.startTimerIfSending();
          this.render();
        });
      }
      return;
    }

    // ─── Receive / Paste Mode ───
    const box = root.createDiv({ cls: "vr-stage-box" });
    box.createDiv({
      cls: "vr-qr-caption",
      text: "On your configured device, open Pair another device → Copy pairing code, then paste below:"
    });
    box.createEl("label", {
      cls: "vr-field-label",
      text: "Pairing code",
      attr: { for: "vr-pair-code-input" }
    });
    const input = box.createEl("input", {
      cls: "vr-pair-input",
      attr: {
        id: "vr-pair-code-input",
        type: "password",
        placeholder: "obsidian://vault-relay-pair?...",
        autocomplete: "off"
      }
    });
    input.value = this.pasteValue;
    input.addEventListener("input", () => {
      this.pasteValue = input.value;
    });

    const footer = root.createDiv({ cls: "vr-footer" });
    const reviewBtn = footer.createEl("button", {
      cls: "vr-btn vr-btn-accent vr-btn-main",
      text: "Review & pair"
    });
    reviewBtn.addEventListener("click", () => {
      if (isEncryptedPairingInput(this.pasteValue)) {
        this.encryptedRawUri = this.pasteValue.trim();
        this.mode = "unlock";
        this.render();
        return;
      }
      const decoded = decodePairingInput(this.pasteValue);
      const check = validatePairingPayload(decoded, this.host.getExistingRepo());
      if (!check.ok) {
        new Notice(check.error);
        return;
      }
      this.incomingPayload = check.normalized;
      this.mode = "confirm";
      this.render();
    });
  }

  private async handleEncryptQr(): Promise<void> {
    this.encryptingPin = true;
    this.render();
    try {
      this.activeEncryptedUri = await encodeEncryptedPairingUri(
        this.host.buildPairingPayload(),
        this.draftSendPin
      );
      this.startTimerIfSending();
      new Notice("QR code encrypted with AES-256-GCM (valid for 15 minutes).");
    } catch (err) {
      new Notice(err instanceof Error ? err.message : String(err));
    } finally {
      this.encryptingPin = false;
      this.render();
    }
  }

  private async handleUnlockEncrypted(): Promise<void> {
    this.unlocking = true;
    this.render();
    try {
      const decrypted = await decodeEncryptedPairingInput(this.encryptedRawUri, this.unlockPin);
      const check = validatePairingPayload(decrypted, this.host.getExistingRepo());
      if (!check.ok) {
        new Notice(check.error);
        return;
      }
      this.unlockPin = "";
      this.incomingPayload = check.normalized;
      this.mode = "confirm";
    } catch (err) {
      new Notice(err instanceof Error ? err.message : String(err));
    } finally {
      this.unlocking = false;
      this.render();
    }
  }

  private async confirmAndApply(payload: PairingPayload): Promise<void> {
    this.applying = true;
    this.render();
    try {
      await this.host.applyPairingPayload(payload);
      this.close();
    } catch (err) {
      new Notice(err instanceof Error ? err.message : String(err));
      this.applying = false;
      this.render();
    }
  }
}
