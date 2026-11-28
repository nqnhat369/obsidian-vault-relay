# Vault Relay

> **⚠️ IMPORTANT DISCLAIMER — USE AT YOUR OWN RISK:**
> Vault Relay is an independent open-source project provided **"AS IS" without warranty of any kind** under the [MIT License](LICENSE) (see full [DISCLAIMER.md](DISCLAIMER.md)). All synchronization runs **100% locally** between your device and GitHub — there are **zero backend servers and zero shared/author-owned OAuth Apps**. **Always keep independent backups of your Vault.** The author assumes **zero responsibility or liability** for any data loss, accidental overwrites, public repository exposure, or credential misuse.

Zero-`.git`, zero-dependency Obsidian ↔ Private GitHub sync plugin built for **Android/iOS mobile (`isDesktopOnly: false`)** and **offline/hotspot laptops**.

![Vault Relay UI Preview](assets/preview.png)

---

## Key Capabilities (v3.3.0)

- **20-Second Low-Touch Onboarding:**
  - **Quick Token (Default — 1 Browser Tab):** Click **1A. Pre-filled 1-Click Token ↗** (or **1B. Single-Repo Token ↗** with `Contents: Read and write`), paste your token, and pick your Private Vault from the auto-loaded dropdown.
  - **Optional Self-Owned OAuth / GitHub App (8-Char Code):** Built-in step-by-step guide inside Settings (`Application name`, `https://obsidian.md`, `☑ Enable Device Flow`), with automatic client-side `ghr_` token refresh.
- **High-Contrast Native Dark & Light UI:** Dedicated `.theme-dark` surface hierarchy, accessible lavender text accents (`>= 4.5:1` WCAG AA contrast), labeled inputs, and >= 48px mobile touch targets.
- **Instant Bidirectional Pull & Push (Zero Cache Lag):** Authoritative branch-ref detection (`HTTP 409/404`) + `no-cache` cache-busting so notes created on GitHub or another device pull down immediately on Desktop and Android/iOS.
- **One-Time First-Sync Safety Check:** When connecting a populated 2nd device to an existing cloud repository with differing notes, Vault Relay pauses once to let you choose **Use Cloud Version** (moving local drafts safely to Obsidian Trash) vs **Push This Device**.
- **Public Repository Safety Lock:** Automatically blocks syncing if the target repository is **Public**, preventing accidental publication of private notes.
- **QR & Link Device Pairing:** Pair your phone in seconds via an auto-expiring 60-second zero-dependency SVG QR code (`obsidian://vault-relay-pair`) or copy-paste code — no WebView camera permissions required.
- **Cross-OS Safety & Rate-Limit Resilience:**
  - Normalizes paths to Unicode `NFC` (macOS/iOS ↔ Windows/Android/Linux) and skips case-only duplicate filenames (`Note.md` vs `note.md`) instead of overwriting siblings.
  - Paces large initial Vault uploads, saves checkpoints every 10 files (safe to resume if phone screen sleeps), and honors GitHub `Retry-After` secondary rate limits.
- **Active-Node Priority + 1-Tap Cloud Restore:**
  - Untouched updates from other devices download automatically (`↓`); files touched on the syncing device win cleanly (`↑`) with **zero `(conflict-...)` clutter**, plus a 1-tap **Restore** button whenever a newer cloud note is replaced.

---

## Installation (Mobile & Desktop)

### Option 1 — Via BRAT *(Recommended — Easiest on Android & iOS, Zero Hidden Folders!)*

1. In Obsidian, open **Settings → Community plugins → Browse**, search for **BRAT**, and install + enable it.
2. Open **BRAT** settings → click **Add Beta plugin** → paste:
   ```text
   alann5245-crypto/obsidian-vault-relay
   ```
3. Leave **"Enable after installing the plugin"** checked → tap **Add Plugin** → done! *(BRAT creates `.obsidian/plugins/vault-relay/` automatically and keeps updates 1-click easy.)*

### Option 2 — Manual `.zip` Install (`vault-relay.zip` — Flat Archive, No Nested Subfolder!)

1. Download **`vault-relay.zip`** from the [Latest GitHub Release](https://github.com/alann5245-crypto/obsidian-vault-relay/releases).
2. Locate your Vault's plugins directory:
   - **On Android / iOS:** Open your file manager, turn on **"Show hidden files"** so `.obsidian` is visible, open `.obsidian`, and open the **`plugins`** folder *(if it does not exist yet, create a new folder named exactly **`plugins`** — lowercase, ending with **`s`**)*.
   - **On Windows / macOS / Linux:** Open `<Your Vault>/.obsidian/plugins/` *(enable hidden files: `Ctrl+H` on Linux, `Cmd+Shift+.` on macOS, or *View → Hidden items* on Windows; create `plugins` if missing)*.
3. Extract **`vault-relay.zip`** into `.obsidian/plugins/vault-relay/`:
   - `vault-relay.zip` stores files **flat at the zip root** (no extra wrapper folder inside the zip), so tapping *"Extract to `vault-relay/`"* on Android/iOS/Windows creates the exact 1-level folder automatically.
   - **Verify final folder layout (no folder-inside-folder!):**
     ```text
     <Your Vault>/
     └── .obsidian/
         └── plugins/
             └── vault-relay/
                 ├── main.js
                 ├── manifest.json
                 └── styles.css
     ```
4. Fully close & reopen Obsidian → **Settings → Community plugins** → enable **Vault Relay**.

---

## Quick Connect (20s)

1. Click the **Vault Relay** icon in Obsidian → on the default **Quick Token** tab, click **1A. Pre-filled 1-Click Token ↗** *(or **1B. Single-Repo Token ↗** and set **Contents = Read and write**)*.
2. Paste the token → click **Connect GitHub** → choose your **1 Private Vault repository** from the dropdown.
3. On your 2nd device (Android/iOS), open `Settings → Vault Relay → Pair Mobile (QR)` on your laptop and scan the 60s QR code.

---

## Limitations & Intended Scope

- **Markdown & text-first vaults (`< 10,000` files):** Designed for notes, Canvas, Excalidraw, PDFs, and lightweight attachments — **not** raw video libraries, multi-GB datasets, or `> 50 MB` binary archives (default skip threshold: `15 MB`, adjustable up to `50 MB`).
- **Active-Node Priority (not line-by-line Git merge):** If two devices edit the exact same note offline before syncing, the syncing device's file wins cleanly and offers a 1-tap **Restore** button for the previous cloud version.
- **Case-insensitive OS protection:** Two files in the same folder differing only by letter case (`Todo.md` and `todo.md`) are skipped until one copy is renamed so Windows, macOS, iOS, and Android never overwrite each other.
- **Open-source maintenance boundary:** Provided free under the MIT License; bug reports are welcome for core sync/security issues, while heavy Git/LFS/multi-branch features remain out of scope.

---

## Development

```bash
npm install
npm test
npm run build
```

## License & Liability

Released under the [MIT License](LICENSE) and subject to [DISCLAIMER.md](DISCLAIMER.md). By using this software, you accept full responsibility for your data, backups, repository privacy settings, and GitHub credentials.
