# Vault Relay

**Sync your Obsidian vault across Android, iOS, and Desktop through your own private GitHub repository.**

Connect a private GitHub repo in 20 seconds, pair your phone with an expiring 60-second QR code, and keep your Markdown notes backed up with full commit history for $0/month.

[![Latest Release](https://img.shields.io/github/v/release/alann5245-crypto/obsidian-vault-relay?label=release&color=0d9488)](https://github.com/alann5245-crypto/obsidian-vault-relay/releases/latest)
[![Platforms](https://img.shields.io/badge/platforms-Android%20%7C%20iOS%20%7C%20Desktop-0f172a)](https://github.com/alann5245-crypto/obsidian-vault-relay#install-in-60-seconds)
[![License: MIT](https://img.shields.io/badge/license-MIT-14b8a6)](LICENSE)
[![Zero Backend](https://img.shields.io/badge/architecture-100%25%20local%20to%20GitHub-334155)](#security--privacy-architecture)

[**Install via BRAT (60s)**](#option-1-install-via-brat-recommended-on-mobile--desktop) · [**Download v3.3.1 (.zip)**](https://github.com/alann5245-crypto/obsidian-vault-relay/releases/latest) · [**Live Website & Comparison Guide**](https://alann5245-crypto.github.io/obsidian-vault-relay/) · [**Zero-Trust Edition (`zero-trust` branch)**](https://github.com/alann5245-crypto/obsidian-vault-relay/tree/zero-trust)

> **100% Local-to-GitHub Architecture:** Vault Relay runs inside Obsidian and talks directly to `api.github.com` over HTTPS. There are zero author-operated servers, zero shared OAuth apps, and zero telemetry.

![Vault Relay v3.3.1 — Native Obsidian Sync Modal, 20-Second Quick Token Setup, and 60-Second Mobile QR Pairing](assets/preview.png)

---

## Why Obsidian Multi-Device Users Switch to Vault Relay

Obsidian is free and local-first, yet syncing notes between a laptop and a phone usually forces an awkward compromise:

- **Paid cloud sync adds another yearly bill** ($48–$96/year) just to read plain Markdown files on your phone.
- **Traditional Git plugins break on mobile** because iOS and Android cannot run native Git, forcing `isomorphic-git` to scan thousands of files in JavaScript memory and stall when the screen locks.
- **Consumer cloud folders spawn `(conflict)` duplicates** whenever you capture a quick note offline on the train and open your laptop later, especially across Windows + iPhone or macOS + Android.

Vault Relay replaces the `.git` working tree with atomic REST sync directly against your own private GitHub repository (`isDesktopOnly: false`), giving you mobile reliability, automatic GitHub version history, and 1-tap conflict recovery.

---

## How Vault Relay Compares *(Verified Nov 2026)*

| Capability | **Vault Relay (`v3.3.1`)** | **Obsidian Sync** *(Official)* | **Obsidian Git** | **Remotely Save** |
| :--- | :--- | :--- | :--- | :--- |
| **Price** | **$0** (MIT + free private GitHub repo) | $4/mo Standard · $8/mo Plus *(billed annually)* | $0 (MIT) | $0 core · Paid PRO add-ons |
| **Android & iOS Reliability** | **Built for Mobile & Desktop** (REST API, 10-file sleep checkpoints) | Native first-party mobile sync | Marked *"highly unstable"* on mobile in official docs (`isomorphic-git` RAM limits) | Supported via S3, Dropbox, OneDrive, WebDAV |
| **First-Run Setup** | **~20s Quick Token** + **60s QR code** for phone | Sign in with Obsidian account | Requires `.git` clone, token setup, and merge config | Requires S3 bucket keys, WebDAV server, or cloud OAuth |
| **Private GitHub Repo Backend** | **Yes** (zero `.git` folder inside vault) | Uses Obsidian's cloud servers | Yes (requires local `.git` working tree) | Not listed in supported backends |
| **Accidental Public-Repo Protection** | **Automatic hard-block** if repo is Public | Private by default | Manual repo visibility check | Bucket policy managed by user |
| **Offline Edit Collisions** | **Active-Node Priority** + **1-Tap Cloud Restore** (zero conflict files) | Live merge + version history | Manual conflict markers in Markdown | Duplicate conflict files (Smart Conflict in PRO) |

### Which option fits you best?

- **Pick Vault Relay** if you use Obsidian across Android/iOS and Desktop, want $0 private GitHub sync that sets up in under a minute, and want clean folders without `.git` bloat or `(conflict)` duplicates.
- **Pick Official Obsidian Sync** if you need client-side zero-knowledge encryption against the storage host itself, multi-user shared vaults, or want to fund Obsidian's core team directly.
- **Pick Obsidian Git** if you only sync between desktop computers and rely on hunk-by-hunk staging, multi-branch workflows, or Git submodules.
- **Pick Remotely Save** if you already store your vault on Cloudflare R2, AWS S3, Dropbox, or Nextcloud WebDAV with `rclone` password encryption.

---

## What You Get in v3.3.1

### 1. 20-Second Connect + 60-Second Mobile QR Pairing
- **Quick Token (Default, 1 Browser Tab):** Click **1A. Pre-filled 1-Click Token ↗** (or **1B. Single-Repo Token ↗** with `Contents: Read and write`), paste the token, and pick your private vault from the auto-loaded dropdown.
- **Pair Mobile via SVG QR:** Open `Settings → Vault Relay → Pair Mobile (QR)` on your laptop and scan the 60-second locally generated SVG QR code (`obsidian://vault-relay-pair`) with your phone camera. Zero WebView camera permissions required.
- **Optional Self-Owned OAuth / GitHub App:** Includes an in-app step-by-step guide (`Application name`, `https://obsidian.md`, `☑ Enable Device Flow`) with automatic client-side `ghr_` token refresh.

### 2. Four Built-In Data Guardrails
- **Public Repository Safety Lock:** Verifies repository visibility before syncing and blocks transfers automatically if the target repo is Public, preventing accidental exposure of private journals.
- **One-Time First-Sync Safety Gate:** When connecting a second device that already contains local notes, Vault Relay pauses once and lets you choose **Use Cloud Version** (moving replaced local drafts safely to Obsidian Trash) or **Push This Device**.
- **Active-Node Priority + 1-Tap Cloud Restore:** Untouched edits from your other devices pull down automatically (`↓`). Notes edited on your current device push cleanly (`↑`) without creating `(conflict-...)` clutter, while surfacing a 1-tap **Restore** button and GitHub **History** link whenever a newer cloud version is replaced.
- **Cross-OS Filename & Sleep Resilience:** Normalizes file paths to Unicode `NFC` across macOS/iOS and Windows/Android/Linux, skips case-only duplicates (`Note.md` vs `note.md`) instead of overwriting siblings, saves upload checkpoints every 10 files if your phone screen sleeps, and honors GitHub `Retry-After` rate limits.

### 3. Native Obsidian Dark & Light UI
- Built strictly on Obsidian's native `body` theme tokens and `.setHeading()` setting groups, matching your active Dark, Light, or AMOLED mobile theme with `>= 48px` mobile touch targets and `prefers-reduced-motion` support.
- Instant bidirectional detection via authoritative branch-ref checks (`HTTP 409/404`) and `no-cache` reads, so a note pushed from your phone pulls down on your laptop right away.

---

## Need Maximum Hardening? Try the Zero-Trust Edition

For threat models where convenience features are unwanted attack surface, Vault Relay maintains a dedicated [**Zero-Trust Edition (`zero-trust` branch)**](https://github.com/alann5245-crypto/obsidian-vault-relay/tree/zero-trust) ([**Download `vault-relay-zero-trust.zip`**](https://github.com/alann5245-crypto/obsidian-vault-relay/releases/tag/3.3.1-zero-trust)):

- **Dual-Layer Outbound URL Firewall (`assertPinnedRepoUrl`):** Enforced at both the GitHub client and Obsidian's `requestUrl` transport so requests can only ever reach `https://api.github.com/repos/<owner>/<repo>`.
- **Write-Only & Session-RAM Token Mode:** Clears pasted tokens from the DOM immediately (immune to screen-share leaks) and supports holding your fine-grained PAT purely in volatile RAM, wiped the instant Obsidian closes.
- **Physically Stripped Surface:** Removes all OAuth endpoints, repo-listing calls, QR exports, `window.open` browser calls, `obsidian://` deep-link handlers, and public-repo override toggles from source.

---

## Install in 60 Seconds

### Option 1: Install via BRAT *(Recommended on Mobile & Desktop)*

1. In Obsidian, open **Settings → Community plugins → Browse**, search for **BRAT**, and click **Install** then **Enable**.
2. Open **BRAT** settings → click **Add Beta plugin** → paste:
   ```text
   alann5245-crypto/obsidian-vault-relay
   ```
3. Keep **"Enable after installing the plugin"** checked and tap **Add Plugin**. BRAT creates `.obsidian/plugins/vault-relay/` automatically and keeps updates 1-click simple on Android, iOS, and Desktop.

### Option 2: Manual `.zip` Install (`vault-relay-3.3.1.zip`)

1. Download **`vault-relay-3.3.1.zip`** from the [Latest GitHub Release](https://github.com/alann5245-crypto/obsidian-vault-relay/releases/latest).
2. Open your vault's `.obsidian/plugins/` folder *(enable **"Show hidden files"** in your file manager; if `plugins` does not exist yet, create a lowercase folder named `plugins`)*.
3. Extract **`vault-relay-3.3.1.zip`** so `vault-relay/` sits directly inside `.obsidian/plugins/`:
   ```text
   <Your Vault>/
   └── .obsidian/
       └── plugins/
           └── vault-relay/
               ├── main.js
               ├── manifest.json
               └── styles.css
   ```
4. Restart Obsidian → **Settings → Community plugins** → enable **Vault Relay**.

---

## Quick Connect (20 Seconds)

1. Click the **Vault Relay** ribbon icon in Obsidian. On the **Quick Token (Fastest)** tab, click **1A. Pre-filled 1-Click Token ↗** *(or **1B. Single-Repo Token ↗** and set **Contents = Read and write**)*.
2. Paste your token → click **Connect GitHub** → choose your **Private Vault** repository from the dropdown *(need a blank private repo? Click **+ New Private Repo ↗** right inside the modal)*.
3. On your phone or tablet, open `Settings → Vault Relay → Pair Mobile (QR)` on your laptop and scan the 60-second QR code.

---

## Intended Scope & Honest Limitations

- **Built for Markdown & text-first vaults (`< 10,000` files):** Ideal for notes, Canvas, Excalidraw, PDFs, and everyday images. Files over `15 MB` are skipped by default (adjustable up to `50 MB`); raw video libraries and multi-GB archives belong outside GitHub.
- **Whole-note Active-Node Priority (not line-by-line Git merge):** When two devices edit the exact same note while offline, the syncing device's note wins cleanly and surfaces a 1-tap **Restore** button for the previous cloud version.
- **Private GitHub HTTPS storage (not client-side E2EE):** Notes are transmitted over HTTPS and stored as standard Markdown inside your private GitHub repository so you can read and browse history on GitHub. Do not store unencrypted secrets if your threat model excludes GitHub private repository storage.
- **Case-insensitive OS safety:** Two files in the same folder differing only by letter case (`Todo.md` and `todo.md`) are skipped with a clear notice until one copy is renamed, preventing silent overwrites across Windows, macOS, iOS, and Android.

---

## Frequently Asked Questions

<details>
<summary><strong>Where is my GitHub token stored? Can it accidentally sync into my vault?</strong></summary>
<p>Your token is saved in Obsidian's isolated device-local storage on each device and is never written into vault Markdown files or plugin <code>data.json</code>. If you want zero disk persistence, the <a href="https://github.com/alann5245-crypto/obsidian-vault-relay/tree/zero-trust">Zero-Trust Edition</a> offers a Session-RAM-only mode that wipes the token when Obsidian closes.</p>
</details>

<details>
<summary><strong>What happens if my phone screen turns off during the first upload of a large vault?</strong></summary>
<p>Vault Relay paces initial uploads, saves progress checkpoints every 10 files, and respects GitHub <code>Retry-After</code> headers. Tap <strong>Sync Now</strong> when you reopen Obsidian to resume where it paused.</p>
</details>

<details>
<summary><strong>Does Vault Relay work across Windows + iPhone or Linux + Android?</strong></summary>
<p>Yes. Because all transfers run over HTTPS against GitHub's REST API with Unicode <code>NFC</code> path normalization and case-collision checks, any combination of Windows, macOS, Linux, Android, and iOS works identically.</p>
</details>

---

## Development

```bash
npm install
npm test
npm run build
```

---

## License & Disclaimer

Vault Relay is an independent open-source project licensed under the [MIT License](LICENSE) and is not affiliated with Obsidian (Dynalist Inc.) or GitHub, Inc.

**Provided "AS IS" Without Warranty:** Read the full [DISCLAIMER.md](DISCLAIMER.md) before use. All synchronization runs locally between your device and your GitHub account; always maintain independent offline backups of your Obsidian vault and verify that your target GitHub repository remains **Private**. The author assumes no liability for data loss, accidental overwrites, repository misconfiguration, or credential misuse.
