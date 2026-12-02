# Vault Relay

**Sync your Obsidian vault across Android, iOS, and Desktop through your own private GitHub repository.**

Connect a private GitHub repo with a single-repo fine-grained token, pair your phone via QR with explicit confirmation, and keep your Markdown notes backed up with full commit history for $0/month.

[![Latest Release](https://img.shields.io/github/v/release/nqnhat369/obsidian-vault-relay?label=release&color=0d9488)](https://github.com/nqnhat369/obsidian-vault-relay/releases/latest)
[![Platforms](https://img.shields.io/badge/platforms-Android%20%7C%20iOS%20%7C%20Desktop-0f172a)](https://github.com/nqnhat369/obsidian-vault-relay#install-in-60-seconds)
[![License: MIT](https://img.shields.io/badge/license-MIT-14b8a6)](LICENSE)
[![Zero Backend](https://img.shields.io/badge/architecture-100%25%20local%20to%20GitHub-334155)](#2-five-built-in-data--secret-guardrails)

[**Install via BRAT (60s)**](#option-1-install-via-brat-recommended-on-mobile--desktop) · [**Setup Guide (Token, OAuth & Edge Cases)**](docs/SETUP.md) · [**Download v3.5.1 (.zip)**](https://github.com/nqnhat369/obsidian-vault-relay/releases/latest) · [**Live Website & Comparison Guide**](https://nqnhat369.github.io/obsidian-vault-relay/) ([**Tiếng Việt**](https://nqnhat369.github.io/obsidian-vault-relay/vi/)) · [**Zero-Trust Edition (`zero-trust` branch)**](https://github.com/nqnhat369/obsidian-vault-relay/tree/zero-trust)

> **100% Local-to-GitHub Architecture:** Vault Relay runs inside Obsidian and talks directly to `api.github.com` over HTTPS, guarded by an outbound URL firewall. There are zero author-operated servers, zero shared OAuth apps, and zero telemetry.

![Vault Relay — Native Obsidian Sync Modal, Single-Repo Token Setup, and Mobile QR Pairing](assets/preview.png)

---

## Why Obsidian Multi-Device Users Switch to Vault Relay

Obsidian is free and local-first, yet syncing notes between a laptop and a phone usually forces an awkward compromise:

- **Paid cloud sync adds another yearly bill** ($48–$96/year) just to read plain Markdown files on your phone.
- **Traditional Git plugins break on mobile** because iOS and Android cannot run native Git, forcing `isomorphic-git` to scan thousands of files in JavaScript memory and stall when the screen locks.
- **Consumer cloud folders spawn `(conflict)` duplicates** whenever you capture a quick note offline on the train and open your laptop later, especially across Windows + iPhone or macOS + Android.

Vault Relay replaces the `.git` working tree with atomic REST sync directly against your own private GitHub repository (`isDesktopOnly: false`), giving you mobile reliability, automatic 3-way Markdown merge, hidden conflict backups, and full GitHub version history.

---

## How Vault Relay Compares *(Verified Dec 2026)*

| Capability | **Vault Relay (`v3.5.1`)** | **Obsidian Sync** *(Official)* | **Obsidian Git** | **Remotely Save** |
| :--- | :--- | :--- | :--- | :--- |
| **Price** | **$0** (MIT + free private GitHub repo) | $4/mo Standard · $8/mo Plus *(billed annually)* | $0 (MIT) | $0 core · Paid PRO add-ons |
| **Android & iOS Reliability** | **Built for Mobile & Desktop** (REST API, 10-file sleep checkpoints) | Native first-party mobile sync | Marked *"highly unstable"* on mobile in official docs (`isomorphic-git` RAM limits) | Supported via S3, Dropbox, OneDrive, WebDAV |
| **First-Run Setup** | **Single-repo fine-grained PAT** + **QR pairing** with confirmation | Sign in with Obsidian account | Requires `.git` clone, token setup, and merge config | Requires S3 bucket keys, WebDAV server, or cloud OAuth |
| **Private GitHub Repo Backend** | **Yes** (zero `.git` folder inside vault) | Uses Obsidian's cloud servers | Yes (requires local `.git` working tree) | Not listed in supported backends |
| **Accidental Public-Repo Protection** | **Automatic hard-block** if repo is Public | Private by default | Manual repo visibility check | Bucket policy managed by user |
| **Offline Edit Collisions** | **4-Tier Conflict Engine** (auto 3-way `.md` merge + hidden backups + `Keep local / Use cloud / Keep both`) | Live merge + version history | Manual conflict markers in Markdown | Duplicate conflict files (Smart Conflict in PRO) |

### Which option fits you best?

- **Pick Vault Relay** if you use Obsidian across Android/iOS and Desktop, want $0 private GitHub sync that sets up in under a minute, and want automatic 3-way Markdown merging with clean hidden backups instead of `.git` bloat or folder clutter.
- **Pick Official Obsidian Sync** if you need client-side zero-knowledge encryption against the storage host itself, multi-user shared vaults, or want to fund Obsidian's core team directly.
- **Pick Obsidian Git** if you only sync between desktop computers and rely on hunk-by-hunk staging, multi-branch workflows, or Git submodules.
- **Pick Remotely Save** if you already store your vault on Cloudflare R2, AWS S3, Dropbox, or Nextcloud WebDAV with `rclone` password encryption.

---

## What You Get in v3.5.1

### 1. 4-Tier Pull-Based Conflict Resolution (Zero Runtime Dependencies)
- **Tier 1 (Identical Content):** When both devices end up with the same bytes (or identical text after `CRLF`/`LF` normalization), Vault Relay updates the sync baseline with zero redundant uploads.
- **Tier 2 (Auto 3-Way Markdown Merge):** When two devices edit different sections of the same `.md` note, a built-in Myers $O(ND)$ 3-way merger combines both changes cleanly, validates YAML frontmatter (closing `---` and no duplicate top-level keys), skips `.excalidraw.md` / `.canvas` / JSON / binaries, and saves both pre-merge copies in `.vault-relay/conflicts/` with a collapsible 1-tap undo.
- **Tier 3 (Hidden Backup Store + 4 Conflict Modes):** Overlapping line edits, binaries, missing base blobs, and delete-vs-modify collisions are backed up to hidden `.vault-relay/conflicts/` (auto-pruned at **30 days**, **50 records**, and **25 MB**). Choose your policy in **Settings → Vault Relay → Conflict resolution**: **Smart merge & backup** *(default)*, **Ask before replacing** *(pauses only the conflicting file while syncing the rest)*, **Always keep this device**, or **Always use cloud**. Resolve single or multiple conflicts from one unified list with **Keep local**, **Use cloud**, or **Keep both** (writes a visible `Name (cloud YYYY-MM-DD HHmm).ext` sibling file).
- **Tier 4 (Mass-Conflict Safety Gate):** If **5 or more** notes collide at once since your last sync, Vault Relay pauses once vault-wide and lets you choose **Smart merge & backup**, **Use cloud for all**, or **Push this device for all**.

### 2. Outbound URL Firewall + Six Data & Secret Guardrails
- **Outbound URL Firewall on `main`:** All repository API calls are pinned to `https://api.github.com/repos/<owner>/<repo>` (`assertPinnedRepoUrl`), while OAuth/user/repo-listing helpers, `Link: rel="next"` pagination headers, and Obsidian's `requestUrl` transport are strictly locked to `https://api.github.com` and `https://github.com` (`assertAllowedGitHubUrl`).
- **Public Repository Safety Lock:** Verifies repository visibility before syncing and blocks transfers automatically if the target repo is Public, preventing accidental exposure of private journals.
- **Third-Party Plugin `data.json` & `.vault-relay` Protection + Custom `configDir`:** Honors custom `Vault#configDir` (e.g. `.obsidian-mobile`), blocks `.vault-relay/` from ever uploading, and excludes `<configDir>/plugins/*/data.json` even when syncing configuration settings.
- **One-Time First-Sync Safety Gate:** When connecting a second device that already contains local notes, Vault Relay pauses once and lets you choose **Use cloud version** (moving replaced local drafts safely to Trash) or **Push this device**.
- **Mid-Sync Edit Safety + Cross-OS Resilience:** Re-verifies exact uploaded blob SHA-1s on mid-sync edits, normalizes paths to Unicode `NFC`, skips case-only duplicates (`Note.md` vs `note.md`), retries transient GitHub `5xx` errors, saves upload checkpoints every 10 files if your phone screen sleeps, and honors GitHub `Retry-After` rate limits.
- **Least-Privilege Onboarding + Optional PIN-Encrypted QR Pairing:** Defaults to a **Single-repo fine-grained PAT** (`Contents: Read and write` on 1 private repo). In `Settings → Vault Relay → Pair mobile (QR)`, clicking **Encrypt QR** protects the **pairing QR payload only** with an optional 6+-character PIN (8-character auto-generated default) using **Web Crypto PBKDF2 + AES-256-GCM** and a **15-minute client-verified expiry**. This encrypts the QR transfer payload—not your cloud notes—and the underlying GitHub token stays active until revoked or expired on GitHub. Incoming `obsidian://vault-relay-pair` links always require explicit **Confirm & pair** approval showing `owner/repo` and `branch`.

### 3. Native Obsidian Dark & Light UI
- Scoped strictly to plugin containers (`.vr-modal`, `.vr-settings`, `.vr-statusbar-pill`) with `rgba()` fallbacks for iOS 15+, incremental $O(1)$ progress updates, `>= 48px` mobile touch targets, and `prefers-reduced-motion` support.

---

## Need Maximum Hardening? Try the Zero-Trust Edition

For threat models where convenience features are unwanted attack surface, Vault Relay maintains a dedicated [**Zero-Trust Edition (`zero-trust` branch)**](https://github.com/nqnhat369/obsidian-vault-relay/tree/zero-trust) ([**Download `vault-relay-zero-trust.zip`**](https://github.com/nqnhat369/obsidian-vault-relay/releases/tag/3.5.1-zero-trust)):

- **Dual-Layer Outbound URL Firewall (`assertPinnedRepoUrl`):** Enforced at both the GitHub client and Obsidian's `requestUrl` transport so requests can only ever reach `https://api.github.com/repos/<owner>/<repo>`.
- **Write-Only & Session-RAM Token Mode:** Clears pasted tokens from the DOM immediately (immune to screen-share leaks) and supports holding your fine-grained PAT purely in volatile RAM, wiped the instant Obsidian closes.
- **Physically Stripped Surface:** Removes all OAuth endpoints, repo-listing calls, QR exports, `window.open` browser calls, `obsidian://` deep-link handlers, and public-repo override toggles from source.

---

## Install in 60 Seconds

### Option 1: Install via BRAT *(Recommended on Mobile & Desktop)*

1. In Obsidian, open **Settings → Community plugins → Browse**, search for **BRAT**, and click **Install** then **Enable**.
2. Open **BRAT** settings → click **Add Beta plugin** → paste:
   ```text
   nqnhat369/obsidian-vault-relay
   ```
3. Keep **"Enable after installing the plugin"** checked and tap **Add Plugin**. BRAT creates `<configDir>/plugins/vault-relay/` automatically and keeps updates 1-click simple on Android, iOS, and Desktop.

### Option 2: Manual `.zip` Install (`vault-relay-3.5.1.zip`)

1. Download **`vault-relay-3.5.1.zip`** from the [Latest GitHub Release](https://github.com/nqnhat369/obsidian-vault-relay/releases/latest).
2. Open your vault's `.obsidian/plugins/` folder *(or your custom `configDir/plugins/`; enable **"Show hidden files"** in your file manager)*.
3. Extract **`vault-relay-3.5.1.zip`** so `vault-relay/` sits directly inside `plugins/`:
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

1. Click the **Vault Relay** ribbon icon in Obsidian. On the **Single-repo token** tab, click **Single-repo token ↗** and grant **Contents = Read and write** on **only 1 private repository** *(or use **Classic token (all repos) ↗** if you prefer classic tokens)*.
2. Paste your token → click **Connect GitHub** → choose your **Private Vault** repository from the dropdown *(need a blank private repo? Click **New private repo ↗** right inside the modal)*.
3. On your phone or tablet, open `Settings → Vault Relay → Pair mobile (QR)` on your laptop, optionally click **Encrypt QR** with the auto-generated 8-char PIN, scan the QR code, verify the repository name, and tap **Confirm & pair**.

> Prefer 8-character GitHub browser sign-in (self-owned OAuth / GitHub App Client ID), or want the full 7-case conflict reference? See the [**Setup & Edge Cases Guide (`docs/SETUP.md`)**](docs/SETUP.md).

---

## Intended Scope & Honest Limitations

- **Built for Markdown & text-first vaults (`< 10,000` files):** Ideal for notes, Canvas, Excalidraw, PDFs, and everyday images. Files over `15 MB` are skipped by default (adjustable up to `50 MB`); raw video libraries and multi-GB archives belong outside GitHub.
- **Line-level 3-way merge for `.md` only (not binary/Canvas merge):** Non-overlapping edits to standard Markdown notes merge automatically; overlapping lines, invalid YAML frontmatter, `.excalidraw.md`, `.canvas`, JSON, and binary files fall back to hidden `.vault-relay/conflicts/` backups with **Keep local**, **Use cloud**, or **Keep both**.
- **Private GitHub HTTPS storage (not client-side E2EE):** Notes are transmitted over HTTPS and stored as standard Markdown inside your private GitHub repository so you can read and browse history on GitHub. Optional `AES-256-GCM (PBKDF2)` encryption applies **only** to the pairing QR payload, not to your synced notes.
- **Device-local `localStorage` credential boundary:** Tokens are stored via `app.saveLocalStorage` so they never touch vault files or sync to cloud folders, but `localStorage` is plaintext inside Obsidian's WebView and can be read by other installed community plugins. Always scope your token to **1 private repository** (`Contents: Read and write`), audit installed plugins, or use the [Zero-Trust Edition's Session-RAM-only mode](https://github.com/nqnhat369/obsidian-vault-relay/tree/zero-trust).
- **Case-insensitive OS safety:** Two files in the same folder differing only by letter case (`Todo.md` and `todo.md`) are skipped with a clear notice until one copy is renamed, preventing silent overwrites across Windows, macOS, iOS, and Android.

---

## Frequently Asked Questions

<details>
<summary><strong>Where is my GitHub token stored? What is the exact security threat model?</strong></summary>
<p>Your token is stored in Obsidian's device-local storage (<code>app.saveLocalStorage</code>) on each device — never inside vault Markdown files or plugin <code>data.json</code>. However, because Obsidian's WebView stores <code>localStorage</code> in plaintext and shares the renderer context across enabled community plugins, another untrusted plugin on the same device could read <code>localStorage</code>. Mitigate this by using a <strong>Fine-Grained Single-Repo PAT</strong> scoped strictly to your 1 vault repository, or use the <a href="https://github.com/nqnhat369/obsidian-vault-relay/tree/zero-trust">Zero-Trust Edition</a> in <strong>Session-RAM-only</strong> mode (which never writes the token to disk or <code>localStorage</code> and wipes it when Obsidian closes).</p>
</details>

<details>
<summary><strong>Does AES-256-GCM encrypt my cloud notes, and does QR expiry revoke my GitHub token?</strong></summary>
<p>No to both. Optional <code>PBKDF2 + AES-256-GCM</code> PIN encryption protects only the <strong>pairing QR payload</strong> (with a 15-minute client-verified expiry); your notes are stored as standard Markdown over HTTPS in your private GitHub repo. Similarly, neither the 15-minute PIN expiry nor the 60-second screen-hide timer revokes your GitHub token—it remains valid until it expires or is revoked on GitHub. Never screenshot or share a pairing QR code, and always verify the repository slug shown in <strong>Confirm &amp; pair</strong>.</p>
</details>

<details>
<summary><strong>What happens if my phone screen turns off during the first upload of a large vault?</strong></summary>
<p>Vault Relay paces initial uploads, saves progress checkpoints every 10 files, and respects GitHub <code>Retry-After</code> headers. Tap <strong>Sync now</strong> when you reopen Obsidian to resume where it paused.</p>
</details>

<details>
<summary><strong>Does Vault Relay work across Windows + iPhone or Linux + Android?</strong></summary>
<p>Yes. Because all transfers run over HTTPS against GitHub's REST API with Unicode <code>NFC</code> path normalization and case-collision checks, any combination of Windows, macOS, Linux, Android, and iOS works identically.</p>
</details>

---

## Development

```bash
npm install
npm run lint
npm test
npm run build
```

---

## License & Disclaimer

Vault Relay is an independent open-source project licensed under the [MIT License](LICENSE) and is not affiliated with Obsidian (Dynalist Inc.) or GitHub, Inc.

**Provided "AS IS" Without Warranty:** Read the full [DISCLAIMER.md](DISCLAIMER.md) before use. All synchronization runs locally between your device and your GitHub account; always maintain independent offline backups of your Obsidian vault and verify that your target GitHub repository remains **Private**. The author assumes no liability for data loss, accidental overwrites, repository misconfiguration, or credential misuse.
