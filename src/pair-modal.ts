import { App, Modal, Notice, setIcon } from "obsidian";
import { type PairingPayload, decodePairingInput, encodePairingUri, generateQrSvg } from "./qr-svg.ts";

export interface PairModalHost {
  canExportPairing(): boolean;
  buildPairingPayload(): PairingPayload;
  applyPairingPayload(payload: PairingPayload): Promise<void>;
}

export class PairDeviceModal extends Modal {
  private readonly host: PairModalHost;
  private mode: "send" | "receive";
  private secondsLeft = 60;
  private countdownTimer: ReturnType<typeof setInterval> | null = null;
  private pasteValue = "";
  private applying = false;

  constructor(app: App, host: PairModalHost, initialMode?: "send" | "receive") {
    super(app);
    this.host = host;
    this.mode = initialMode ?? (host.canExportPairing() ? "send" : "receive");
  }

  onOpen(): void {
    this.modalEl.addClass("vr-sync-dialog");
    this.startTimerIfSending();
    this.render();
  }

  onClose(): void {
    this.stopTimer();
    this.contentEl.empty();
  }

  private stopTimer(): void {
    if (this.countdownTimer !== null) {
      clearInterval(this.countdownTimer);
      this.countdownTimer = null;
    }
  }

  private startTimerIfSending(): void {
    this.stopTimer();
    if (this.mode !== "send" || !this.host.canExportPairing()) return;
    this.secondsLeft = 60;
    this.countdownTimer = setInterval(() => {
      this.secondsLeft = Math.max(0, this.secondsLeft - 1);
      if (this.secondsLeft === 0) {
        this.stopTimer();
      }
      this.render();
    }, 1000);
  }

  private render(): void {
    const { contentEl } = this;
    contentEl.empty();

    const root = contentEl.createDiv({ cls: "vr-modal" });

    // Mode Switcher
    const seg = root.createDiv({ cls: "vr-seg-bar" });
    const sendTab = seg.createEl("button", {
      cls: `vr-seg-btn${this.mode === "send" ? " is-active" : ""}`,
      text: "Show QR Code"
    });
    sendTab.disabled = !this.host.canExportPairing();
    sendTab.addEventListener("click", () => {
      this.mode = "send";
      this.startTimerIfSending();
      this.render();
    });

    const recvTab = seg.createEl("button", {
      cls: `vr-seg-btn${this.mode === "receive" ? " is-active" : ""}`,
      text: "Paste Pairing Code"
    });
    recvTab.addEventListener("click", () => {
      this.mode = "receive";
      this.stopTimer();
      this.render();
    });

    if (this.mode === "send" && this.host.canExportPairing()) {
      const warn = root.createDiv({ cls: "vr-advisory" });
      const iconSpan = warn.createSpan({ cls: "vr-adv-icon", attr: { "aria-hidden": "true" } });
      setIcon(iconSpan, "shield-alert");
      warn.createSpan({
        text: "Contains your live token. Scan only with your own phone in private — never screenshot or share."
      });

      if (this.secondsLeft > 0) {
        const uri = encodePairingUri(this.host.buildPairingPayload());
        const qrWrap = root.createDiv({ cls: "vr-qr-wrap" });
        const qrFrame = qrWrap.createDiv({ cls: "vr-qr-frame" });
        const parsedDoc = new DOMParser().parseFromString(generateQrSvg(uri, 212), "image/svg+xml");
        if (parsedDoc.documentElement) {
          qrFrame.appendChild(document.importNode(parsedDoc.documentElement, true));
        }
        qrWrap.createDiv({
          cls: "vr-qr-caption",
          text: `Scan with your phone camera to open in Obsidian • Expires in ${this.secondsLeft}s`
        });

        const footer = root.createDiv({ cls: "vr-footer" });
        const copyBtn = footer.createEl("button", {
          cls: "vr-btn vr-btn-main",
          text: "Copy Pairing Code"
        });
        copyBtn.addEventListener("click", async () => {
          try {
            await navigator.clipboard.writeText(uri);
            new Notice("Pairing code copied — paste it in Vault Relay on your other device.");
          } catch {
            new Notice("Could not access clipboard on this device — scan the QR code above.");
          }
        });
      } else {
        const expired = root.createDiv({ cls: "vr-stage-box" });
        expired.createDiv({ cls: "vr-status-row", text: "QR code expired for your security." });
        const regen = root.createEl("button", {
          cls: "vr-btn vr-btn-accent",
          text: "Generate Fresh QR"
        });
        regen.addEventListener("click", () => {
          this.startTimerIfSending();
          this.render();
        });
      }
      return;
    }

    // Receive / Paste Mode
    const box = root.createDiv({ cls: "vr-stage-box" });
    box.createDiv({
      cls: "vr-qr-caption",
      text: "On your configured device, click Pair Another Device → Copy Pairing Code, then paste below:"
    });
    box.createEl("label", {
      cls: "vr-field-label",
      text: "Pairing Code",
      attr: { for: "vr-pair-code-input" }
    });
    const input = box.createEl("input", {
      cls: "vr-pair-input",
      attr: {
        id: "vr-pair-code-input",
        type: "password",
        placeholder: "obsidian://vault-relay-pair?d=...",
        autocomplete: "off"
      }
    });
    input.value = this.pasteValue;
    input.addEventListener("input", () => {
      this.pasteValue = input.value;
    });

    const footer = root.createDiv({ cls: "vr-footer" });
    const pairBtn = footer.createEl("button", {
      cls: "vr-btn vr-btn-accent vr-btn-main",
      text: this.applying ? "Pairing..." : "Pair This Device"
    });
    pairBtn.disabled = this.applying;
    pairBtn.addEventListener("click", async () => {
      const parsed = decodePairingInput(this.pasteValue);
      if (!parsed) {
        new Notice("Invalid pairing code.");
        return;
      }
      this.applying = true;
      this.render();
      try {
        await this.host.applyPairingPayload(parsed);
        this.close();
      } finally {
        this.applying = false;
      }
    });
  }
}
