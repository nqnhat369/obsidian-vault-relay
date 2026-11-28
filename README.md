# Vault Relay

> **⚠️ IMPORTANT DISCLAIMER — USE AT YOUR OWN RISK:**
> Vault Relay is an independent open-source project provided **"AS IS" without warranty of any kind** under the [MIT License](LICENSE) (see full [DISCLAIMER.md](DISCLAIMER.md)). All synchronization runs **100% locally** between your device and GitHub — there are **zero backend servers and zero shared/author-owned OAuth Apps**. **Always keep independent backups of your Vault.** The author assumes **zero responsibility or liability** for any data loss, accidental overwrites, public repository exposure, or credential misuse.

Zero-`.git`, zero-dependency Obsidian ↔ Private GitHub sync plugin built for **Android/iOS mobile (`isDesktopOnly: false`)** and **offline/hotspot laptops**.

![Vault Relay UI Preview](assets/preview.png)

---

## Key Capabilities (v3.2.1)

- **100% Self-Owned Auth with Built-in Step-by-Step Guide:** Connect via your own personal **OAuth App (`Ov23li...`)** or **Single-Repo GitHub App (`Iv23li...`)** using the field-by-field guide built right into Obsidian Settings (`Application name`, `https://obsidian.md`, `☑ Enable Device Flow`), with automatic client-side `ghr_` token refresh — **or** paste a **Single-Repo Fine-grained Token** directly.
- **Instant Bidirectional Pull & Push (Zero Cache Lag):** Authoritative branch-ref detection (`HTTP 409/404` instead of lagging `repo.size === 0` KB metrics) + `no-cache` cache-busting so notes created on GitHub or another device pull down immediately on both Desktop and Android/iOS.
- **One-Time First-Sync Safety Check:** When connecting a populated 2nd device to an existing cloud repository with differing notes, Vault Relay pauses once to let you choose **Use Cloud Version** (moving local drafts safely to Obsidian Trash) vs **Push This Device**.
- **Zero-Touch Branch Detection (`main` / `master`):** Automatically detects and tracks your repository's default branch without manual setup.
- **Public Repository Safety Lock:** Automatically blocks syncing if the target repository is **Public**, preventing accidental publication of private notes.
- **QR & Link Device Pairing:** Pair your phone in seconds via an auto-expiring 60-second zero-dependency SVG QR code (`obsidian://vault-relay-pair`, carrying refresh credentials when applicable) or copy-paste code — no WebView camera permissions required.
- **Cross-OS Safety & Rate-Limit Resilience:**
  - Normalizes paths to Unicode `NFC` (macOS/iOS ↔ Windows/Android/Linux) and skips case-only duplicate filenames (`Note.md` vs `note.md`) instead of overwriting siblings.
  - Paces large initial Vault uploads and automatically honors GitHub `Retry-After` secondary rate limits.
- **Active-Node Priority + 1-Tap Cloud Restore:**
  - Untouched updates from other devices download automatically (`↓`); files touched on the syncing device win cleanly (`↑`) with **zero `(conflict-...)` clutter**.
  - Whenever a newer cloud note is replaced, the window stays open with a 1-tap **Restore** button backed by GitHub's blob history.

---

## Limitations & Intended Scope

Vault Relay is intentionally minimal. Before installing, confirm it fits your workflow:

- **Markdown & text-first vaults (`< 10,000` files):** Designed for notes, Canvas, Excalidraw, PDFs, and lightweight attachments — **not** raw video libraries, multi-GB datasets, or `> 50 MB` binary archives (default skip threshold: `15 MB`, adjustable up to `50 MB` for mobile WebView memory safety).
- **Active-Node Priority (not line-by-line Git merge):** If two devices edit the exact same note offline before syncing, the syncing device's file wins cleanly and offers a 1-tap **Restore** button for the previous cloud version rather than generating merge-conflict markers.
- **Case-insensitive OS protection:** Two files in the same folder differing only by letter case (`Todo.md` and `todo.md`) are skipped until one copy is renamed so Windows, macOS, iOS, and Android never overwrite each other.
- **Open-source maintenance boundary:** Provided free under the MIT License; bug reports are welcome for core sync/security issues, while heavy Git/LFS/multi-branch features remain out of scope.

---

## Quick Setup (30s — Full Guide Built Into Settings)

1. Open **Settings → Vault Relay** (or click the **Vault Relay** ribbon icon) and follow the built-in step-by-step guide:
   - Click **1A. Open OAuth App Form ↗** (type any **Application name**, paste **`https://obsidian.md`** for **Homepage URL** & **Redirect URI** leaving *Allow wildcard matching* ☐ unchecked, tick **☑ Enable Device Flow**, leave *Expire user access tokens* ☐ unchecked → click **Register application**).
   - Copy **only** your **Client ID** (`Ov23li...` or `Iv23li...`), paste it into Vault Relay, click **Sign in with GitHub**, and select your **1 Private Vault repository**.
2. On your 2nd device (Android/iOS), open `Settings → Vault Relay → Pair Mobile (QR)` on your laptop and scan the 60s QR code.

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
