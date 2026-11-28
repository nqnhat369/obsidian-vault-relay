# Vault Relay

> **⚠️ IMPORTANT DISCLAIMER — USE AT YOUR OWN RISK:**
> Vault Relay is an independent open-source project provided **"AS IS" without warranty of any kind** under the [MIT License](LICENSE) (see full [DISCLAIMER.md](DISCLAIMER.md)). All synchronization runs **100% locally** between your device and GitHub — the author operates **zero servers** and never sees your notes or tokens. **Always keep independent backups of your Vault.** The author (`alann5245-crypto`) assumes **zero responsibility or liability** for any data loss, accidental overwrites, public repository exposure, or credential misuse.

Zero-`.git`, zero-dependency Obsidian ↔ Private GitHub sync plugin built for **Android/iOS mobile (`isDesktopOnly: false`)** and **offline/hotspot laptops**.

![Vault Relay v3.1 UI Preview](assets/preview.png)

---

## Key Capabilities (v3.1.0)

- **Zero-Settings First-Run Onboarding:** Click the Ribbon Sync icon → click **Sign in with GitHub** (auto-copies an 8-character code and opens your browser) → authorize & pick **1 private repository** → done. No API keys, tokens, or terminal commands required.
- **Single-Repo GitHub App Scope:** Uses GitHub App Device Flow (`Contents: Read and write` on **only** the single repository you grant) — never touches your other repositories. *(Power users can also paste a manual Fine-grained PAT under `Settings → Advanced`.)*
- **Zero-Touch Branch Detection (`main` / `master`):** Automatically detects and tracks your repository's default branch without manual setup.
- **Public Repository Safety Lock:** Automatically blocks syncing if the target repository is **Public**, preventing accidental publication of private notes.
- **QR & Link Device Pairing:** Pair your phone in seconds via an auto-expiring 60-second zero-dependency SVG QR code (`obsidian://vault-relay-pair`) or copy-paste code — no WebView camera permissions required.
- **Active-Node Priority + 1-Tap Cloud Restore:**
  - Untouched updates from other devices download automatically (`↓`); files touched on the syncing device win cleanly (`↑`) with **zero `(conflict-...)` clutter**.
  - Whenever a newer cloud note is replaced, the window stays open with a 1-tap **Restore** button backed by GitHub's blob history.
- **4G Drop Checkpoints & Simultaneous Multi-Device Online Sync:** Per-file pull checkpoints, 45-minute upload cache, and automatic `HTTP 422` fast-forward rebasing.

---

## How Non-Technical Users Connect (30s)

1. **Already have GitHub:** Click the **Vault Relay** icon in Obsidian → click **Sign in with GitHub** → paste the auto-copied 8-character code → select your private vault repository → done.
2. **New to GitHub:** Use the two built-in quick buttons (**1. Create Account ↗** → **2. Create Private Repo ↗**), then click **Sign in with GitHub** above.

---

## Installation

1. **Via BRAT (Mobile & Desktop):** Add beta plugin `alann5245-crypto/obsidian-vault-relay` and enable **Vault Relay**.
2. **Manual:** Copy `main.js`, `manifest.json`, and `styles.css` from the latest [GitHub Release](https://github.com/alann5245-crypto/obsidian-vault-relay/releases) into `<Vault>/.obsidian/plugins/vault-relay/`.

---

## Development

```bash
npm install
npm test
npm run build
```

## License & Liability

Released under the [MIT License](LICENSE) and subject to [DISCLAIMER.md](DISCLAIMER.md). By using this software, you accept full responsibility for your data, backups, repository privacy settings, and GitHub credentials.
