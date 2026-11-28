# Vault Relay

> **⚠️ IMPORTANT DISCLAIMER — USE AT YOUR OWN RISK:**
> Vault Relay is an independent open-source project provided **"AS IS" without warranty of any kind** under the [MIT License](LICENSE) (see full [DISCLAIMER.md](DISCLAIMER.md)). All synchronization runs **100% locally** between your device and GitHub — the author operates **zero servers** and never sees your notes or tokens. **Always keep independent backups of your Vault.** The author (`alann5245-crypto`) assumes **zero responsibility or liability** for any data loss, accidental overwrites, public repository exposure, or credential misuse.

Zero-`.git`, zero-dependency Obsidian ↔ Private GitHub sync plugin built for **Android/iOS mobile (`isDesktopOnly: false`)** and **offline/hotspot laptops**.

![Vault Relay v3.0 UI Preview](assets/preview.png)

---

## Key Capabilities (v3.0.0)

- **Zero-`.git` Mobile Speed (`main.js` < 50 KB):** Talks directly to GitHub REST & Git Data APIs via Obsidian's native `requestUrl` — no `.git` folder in WebView memory, no Termux, no external npm dependencies.
- **Two Sign-In Modes with Transparent Security Guidance:**
  - **Sign in with GitHub (Default — Device Flow):** Convenient 8-character browser code flow with repository dropdown & 1-click private repo creation. *(Includes an explicit in-app security warning because OAuth grants broad `repo` access across your repositories.)*
  - **Single-Repo Token (Recommended for Maximum Privacy):** Concise 3-step in-app guide to lock a GitHub Fine-grained Personal Access Token strictly to **1 fixed private repository** (`Contents: Read and write`).
- **Zero-Touch Branch Detection (`main` / `master`):** Automatically detects and tracks your repository's default branch (`master`, `main`, etc.) without manual setup.
- **Public Repository Safety Lock:** Automatically blocks syncing if the target repository is **Public**, preventing accidental publication of private notes.
- **QR & Link Device Pairing:** Pair your mobile device in seconds via an auto-expiring 60-second zero-dependency SVG QR code (`obsidian://vault-relay-pair`) or copy-paste code — no buggy WebView camera permissions required.
- **Active-Node Priority + 1-Tap Cloud Restore:**
  - Untouched updates from other devices download automatically (`↓`); files touched on the syncing device win cleanly (`↑`) with **zero `(conflict-...)` clutter**.
  - Whenever a newer cloud note is replaced, the window stays open with a 1-tap **Restore** button backed by GitHub's blob history.
- **4G Drop Checkpoints & Simultaneous Multi-Device Online Sync:** Per-file pull checkpoints, 45-minute upload cache, and automatic `HTTP 422` fast-forward rebasing when two devices sync at the same second.

---

## Security Comparison: Sign in with GitHub vs. Single-Repo Token

| Mode | Convenience | Security Scope | Recommendation |
|---|---|---|---|
| **Sign in with GitHub** *(Default)* | Lists repos & creates a new private repo in 1 click | Broad `repo` access across your GitHub repositories | Convenient, but wide token blast radius |
| **Single-Repo Token** *(Fine-grained PAT)* | 30-second one-time setup on GitHub | Locked strictly to **1 private repository** (`Contents: Read & Write` only) | **Recommended for personal vaults** |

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
