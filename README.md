# Vault Relay — Zero-Trust Edition (`3.5.1-zero-trust`)

[**Download `vault-relay-zero-trust.zip`**](https://github.com/nqnhat369/obsidian-vault-relay/releases/tag/3.5.1-zero-trust) · [**Standard Edition (`main` — `v3.5.1`)**](https://github.com/nqnhat369/obsidian-vault-relay) · [**Live Overview & Comparison**](https://nqnhat369.github.io/obsidian-vault-relay/)

> **HARDENED PERSONAL EDITION (`zero-trust` branch, 0 runtime dependencies):**
> Stripped down to the smallest security boundary possible — combining the **v3.5.1 4-Tier Pull-Based Conflict Engine** (auto 3-way Markdown merge + hidden `.vault-relay/conflicts/` backups) with a dual-layer single-repo URL firewall, write-only / Session-RAM token armor, `Vault#configDir` support, and third-party plugin `data.json` exclusion. All OAuth/Device Flow endpoints, repo-listing APIs, `obsidian://` protocol handlers, QR token exports, external browser calls (`window.open`), and public-repository overrides are **physically removed from source**.

---

## Zero-Trust Security Architecture

1. **Dual-Layer Outbound URL Firewall (`assertPinnedRepoUrl`):**
   - Enforced at both the GitHub client layer and the low-level Obsidian `requestUrl` transport.
   - Physically blocks any HTTP request unless its URL is strictly `https://api.github.com/repos/<owner>/<repo>` (or a clean subpath without `..` / `%2e` / `%2f` traversal, custom ports, or URL credentials). Your token can never be sent to `/user`, `/user/repos`, another repository, or any other domain.
2. **Write-Only & Session-RAM Token Armor:**
   - **Write-only input:** Once pasted and armed, the token is immediately cleared from the DOM input and can **never** be revealed back on screen (zero "show password" eye icon — immune to screen-sharing or shoulder-surfing leaks).
   - **Two storage modes:**
     - **Device-local storage:** Kept in `app.saveLocalStorage` (never written inside vault files or `data.json`, though note that WebView `localStorage` is plaintext to other enabled community plugins).
     - **Session RAM only (Maximum isolation):** Held purely in volatile memory (`sessionPat`) — never written to disk or `localStorage`, and wiped automatically the instant Obsidian closes (plus an `Emergency wipe token` command in the Command Palette).
3. **Permanent Private-Repo-Only Lock & Secret Protection:**
   - Syncing to any repository where `private !== true` is **permanently blocked** in code with zero override toggle.
   - Automatically blocks `.vault-relay/` and `<configDir>/plugins/*/data.json` so hidden conflict backups and third-party plugin API keys never upload to GitHub.
   - Note: files are stored as standard Markdown over HTTPS in your private GitHub repository (not client-side E2EE against GitHub itself).
4. **Zero Inbound Deep-Link & Zero Browser Surface:**
   - `qr-svg.ts`, `pair-modal.ts`, `onboarding-ui.ts`, `window.open`, and `registerObsidianProtocolHandler("vault-relay-pair")` are completely absent from source.

---

## 4-Tier Pull-Based Conflict Resolution (`3.5.1-zero-trust`)

Configure the policy in **Settings → Vault Relay (Zero-Trust) → Conflict resolution**:
- **Smart merge & backup** *(default)* · **Ask before replacing** · **Always keep this device** · **Always use cloud**.
- Hidden backups in `.vault-relay/conflicts/` are routed via `vault.adapter` (clean across Desktop, Android, and iOS) and auto-pruned at **30 days**, **50 records**, and **25 MB**.

| # | Scenario | Default Behavior (`Smart merge & backup`) | Recovery / Other Modes |
| :-: | :--- | :--- | :--- |
| **1** | **Two devices edit different sections of the same `.md` note** | **Auto 3-way merge** (Myers $O(ND)$ diff + sync anchors + YAML frontmatter check). Both originals backed up in `.vault-relay/conflicts/`; modal still auto-closes. | Expand **Auto-merged (undo available)** in the sync modal for 1-tap **Use local** or **Use cloud**. |
| **2** | **Overlapping line edits or invalid post-merge YAML frontmatter** | Active device wins, both copies backed up to `.vault-relay/conflicts/`, calm status badge (`⚠ N conflicts`). | Pick **Keep local**, **Use cloud**, or **Keep both** (`Name (cloud YYYY-MM-DD HHmm).ext`). In **Ask** mode, only that file pauses while other notes sync. |
| **3** | **Binary, `.canvas`, `.json`, or `.excalidraw.md` edited on two devices** | Never text-merged. Backed up to `.vault-relay/conflicts/` and queued in the unified conflict list. | Resolve per file or via **Bulk actions** (**Keep local all** / **Use cloud all** / **Keep both all**). |
| **4** | **Windows `CRLF` vs macOS/Linux/mobile `LF` line endings** | Normalized before diffing; identical text after normalization updates baseline with zero upload. | Preserves local device's dominant line ending on merge. |
| **5** | **Delete-vs-modify** *(deleted locally, edited on cloud)* | Downloads and backs up the edited cloud copy to `.vault-relay/conflicts/` before deleting on cloud. | Tap **Use cloud** to restore, or use **Ask** mode to pause deletion. |
| **6** | **Base blob `B` missing on GitHub** *(HTTP 404 / rewritten history)* | Skips 3-way merge cleanly (`missing-base`), backs up both sides, and finishes sync safely. | Choose **Keep local**, **Use cloud**, or **Keep both**. |
| **7** | **Mass conflict (`>= 5` notes edited on both devices at once)** | **Tier 4 Safety Pause** halts vault-wide before overwriting anything. | Choose **Smart merge & backup**, **Use cloud for all**, or **Push this device for all**. |

---

## Manual Installation (Desktop & Mobile — `vault-relay-zero-trust.zip`)

1. Enable **"Show hidden files"** in your file manager so `<Your Vault>/.obsidian` (or your custom `configDir`) is visible, and open (or create) `plugins/`.
2. Download and extract [**`vault-relay-zero-trust.zip`**](https://github.com/nqnhat369/obsidian-vault-relay/releases/tag/3.5.1-zero-trust) (contains a ready-to-drop **`vault-relay/`** folder inside):
   - **On PC:** *"Extract Here"* inside `plugins/` creates `plugins/vault-relay/` cleanly without spilling loose files.
   - **On Android / iOS:** If your phone's unzipper creates an outer folder (`vault-relay-zero-trust/vault-relay/`), move the inner **`vault-relay`** folder directly into `plugins/`.
3. Restart Obsidian → **Settings → Community plugins** → enable **Vault Relay (Zero-Trust)**.

---

## Manual Setup (Fine-Grained Single-Repo PAT)

1. On GitHub, go to **Settings → Developer settings → Personal access tokens → Fine-grained tokens → Generate new token**.
2. Under **Repository access**, select **Only select repositories** and pick **only your 1 Private Vault repository**.
3. Under **Repository permissions**, set **Contents** to **Read and write** (leave every other permission at *No access*).
4. In Obsidian, open **Vault Relay**, enter `owner/your-private-vault`, choose **Device-local** or **Session RAM only**, paste your `github_pat_...` token, and click **Arm & sync**.

---

## Build & Verify

```bash
npm install
npm run lint
npm test
npm run build
```

## License & Disclaimer

Provided **"AS IS" without warranty of any kind** under the [MIT License](LICENSE) and [DISCLAIMER.md](DISCLAIMER.md). Always maintain independent backups of your Vault.
