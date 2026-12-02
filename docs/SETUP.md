# Vault Relay — Complete Setup Guide

[← Back to README](../README.md) · [**Web Setup Guide (EN)**](https://nqnhat369.github.io/obsidian-vault-relay/setup.html) · [**Hướng dẫn Tiếng Việt**](https://nqnhat369.github.io/obsidian-vault-relay/vi/setup.html) · [**Zero-Trust Edition**](https://github.com/nqnhat369/obsidian-vault-relay/tree/zero-trust)

Vault Relay runs **100% locally** between your device and GitHub (`api.github.com`). Because there is **no shared author-operated OAuth App** and **no backend server**, you stay in complete control of your credentials.

> **Fastest path (90% of users):** Use **Method 1 (Fine-Grained Single-Repo Token)** below — takes ~20 seconds and **does not require creating an OAuth App or Client ID**.

---

## Step 0: Create 1 Empty Private Repository

1. Open [github.com/new?visibility=private&name=my-obsidian-vault](https://github.com/new?visibility=private&name=my-obsidian-vault).
2. Confirm visibility is set to **Private** *(Vault Relay automatically blocks Public repositories by default to protect your notes)*.
3. Leave README / `.gitignore` unchecked (an empty repo is ideal) and click **Create repository**.

---

## Step 1: Connect GitHub (Pick Method 1 or Method 2)

### Method 1 — Fine-Grained Single-Repo Token *(Recommended — 20s, Least Privilege)*

No Client ID or GitHub App needed. This token can access **only** your 1 private vault repository.

1. In Obsidian, open **Vault Relay** (ribbon icon or **Settings → Vault Relay**) and stay on the default **Single-repo token** tab.
2. Click **Single-repo token ↗** (opens [github.com/settings/personal-access-tokens/new](https://github.com/settings/personal-access-tokens/new)).
3. Fill in only these fields:
   | Field on GitHub | What to set |
   | :--- | :--- |
   | **Token name** | Any name you like (e.g. `Obsidian Vault Relay`) |
   | **Expiration** | Choose your preferred lifetime (e.g. `90 days` or `Custom`) |
   | **Repository access** | Select **Only select repositories** → pick your **1 Private Vault repository** |
   | **Repository permissions → Contents** | Change from *No access* to **Read and write** *(leave all other permissions at No access)* |
4. Scroll down → click **Generate token** → copy the `github_pat_...` token.
5. Paste it into Vault Relay → click **Connect GitHub** → choose your private repository from the dropdown → done!

*(Note: A **Classic token (all repos) ↗** button is also available as a fallback, but it grants `repo` scope across every private repository on your GitHub account. Use Fine-Grained Single-Repo whenever possible.)*

---

### Method 2 — Self-Owned OAuth App or GitHub App *(Optional — 8-Char Browser Sign-In)*

Because Vault Relay ships with **zero hardcoded author Client IDs** (`DEFAULT_GITHUB_APP_CLIENT_ID = ""`), you create your own personal app once on GitHub. Nobody else — not even the plugin author — can revoke or break your login.

#### Option 2A: Personal OAuth App (Simplest for Device Flow)
1. Open [github.com/settings/applications/new](https://github.com/settings/applications/new) *(or click **Open OAuth app form ↗** inside Vault Relay → **OAuth / GitHub App** tab)*.
2. Fill in the form exactly as follows:
   | Field on GitHub | Exact Value |
   | :--- | :--- |
   | **Application name** | Any name you like (e.g. `My Vault Relay`) — only visible to you |
   | **Homepage URL** | `https://obsidian.md` |
   | **Application description** | *(Optional — leave blank)* |
   | **Authorization callback URL** | `https://obsidian.md` *(leave **Allow wildcard matching** unchecked ☐)* |
   | **Enable Device Flow** | **☑ CHECK THIS BOX** *(required for 8-character code sign-in)* |
3. Click green **Register application**.
4. On the next page, copy **only the `Client ID`** (starts with `Ov23li...`). **Do NOT generate a Client Secret** — Vault Relay never uses or asks for one.
5. Paste the `Client ID` into Vault Relay → click **Sign in with GitHub**.

#### Option 2B: Personal Single-Repo GitHub App (Fine-Grained Device Flow)
1. Click **Single-repo GitHub App ↗** inside Vault Relay (opens a pre-filled GitHub App form with `url=https://obsidian.md`, `public=false`, `contents=write`, webhooks disabled).
2. Confirm **☑ Enable Device Flow** is checked *(leaving **Expire user access tokens** unchecked is simplest, though Vault Relay also refreshes expiring `ghr_` tokens automatically)*.
3. Click **Create GitHub App**, copy **only the `Client ID`** (starts with `Iv23li...`), paste it into Vault Relay, and click **Sign in with GitHub**.
4. When prompted, click **Choose repo on GitHub ↗** to install your personal app on your **1 Private Vault repository**.

#### Entering the 8-Character Code on GitHub
- Click **Copy code**, then **Open GitHub ↗** in Vault Relay, then **Paste (`Ctrl+V` / `Cmd+V`)** directly into the first box on `github.com/login/device` — GitHub fills all 8 boxes automatically.
- **IME / Vietnamese Telex tip:** Avoid typing the 8-character code manually while an IME (such as Vietnamese Telex, Chinese/Japanese IME) is active. Typing repeated letters like `EE` (e.g. `5E98-07EE`) triggers IME accent composition (`e+e → ê`) and can delete the digit in the previous OTP box. Always **Paste**, or switch your keyboard to English (`EN`) first.

---

## Step 2: Install & Pair Your 2nd Device (Android / iOS / Desktop)

### Installing Vault Relay
- **Easiest on Mobile & Desktop (BRAT):**
  1. Install & enable **BRAT** from **Settings → Community plugins → Browse**.
  2. In **BRAT** settings → **Add Beta plugin** → paste `nqnhat369/obsidian-vault-relay` → tap **Add Plugin**.
- **Manual `.zip` Install:**
  1. Download `vault-relay-<version>.zip` from [GitHub Releases](https://github.com/nqnhat369/obsidian-vault-relay/releases/latest).
  2. Enable **"Show hidden files"** in your file manager and open `<Your Vault>/.obsidian/plugins/` *(or `<configDir>/plugins/` if you use a custom Obsidian config folder; create lowercase `plugins` if missing)*.
  3. Extract the zip so `vault-relay/` sits directly inside `plugins/` (`plugins/vault-relay/main.js`, `manifest.json`, `styles.css`).
     - **Mobile unzipper note:** Some Android/iOS file managers create a double-nested folder (`vault-relay-3.5.1/vault-relay/`). Move the inner `vault-relay` folder directly into `plugins/`.
  4. Restart Obsidian → **Settings → Community plugins** → enable **Vault Relay**.

### Pairing via Encrypted QR Code
1. On your configured laptop, open **Settings → Vault Relay → Pair mobile (QR)**.
2. *(Recommended)* Vault Relay auto-generates an **8-character random PIN** (minimum 6 characters). Click **Encrypt QR** to encrypt the **pairing QR payload only** with **Web Crypto PBKDF2 + AES-256-GCM** and a **15-minute client-verified expiry**. *(Note: this protects the QR transfer payload, not cloud notes—notes stay standard Markdown over HTTPS in your private GitHub repo, and the underlying GitHub token remains active until revoked or expired on GitHub.)*
3. Scan the QR code with your phone camera (opens Obsidian) or copy-paste the pairing code into **Pair from laptop (QR)**.
4. Enter the PIN (if encrypted), carefully verify the target **`owner/repo`** and **`branch`** in the confirmation dialog, and tap **Confirm & pair**.

---

## Edge Cases Reference (Conflict Resolution in v3.5.1)

Vault Relay uses a 4-tier pull-based conflict engine with hidden backups in `.vault-relay/conflicts/` (auto-pruned at **30 days**, **50 records**, and **25 MB**, and never synced to GitHub). You can change the default policy under **Settings → Vault Relay → Conflict resolution**.

| # | Scenario | Default Behavior (`Smart merge & backup`) | Recovery / Other Modes |
| :-: | :--- | :--- | :--- |
| **1** | **Two devices edit different sections of the same `.md` note** | **Auto 3-way merge** (Myers diff + sync anchors). Both original copies are saved in `.vault-relay/conflicts/` before writing; no nagging status warning. | Expand the collapsible **Auto-merged (undo available)** section in the sync modal for 1-tap **Use local** or **Use cloud**. |
| **2** | **Overlapping edits on the same lines, or invalid post-merge YAML frontmatter** | Falls back cleanly: active device wins, both copies backed up to `.vault-relay/conflicts/`, and a calm status pill (`⚠ N conflicts`) appears. | Open the sync modal to pick **Keep local**, **Use cloud**, or **Keep both** (extracts a visible `Name (cloud YYYY-MM-DD HHmm).ext` copy). In **Ask** mode, only that file pauses while all other notes sync. |
| **3** | **Binary, `.canvas`, `.json`, or `.excalidraw.md` edited on two devices** | Never text-merged (prevents JSON/drawing corruption). Backed up to `.vault-relay/conflicts/` and queued for choice. | Pick **Keep local**, **Use cloud**, or **Keep both** from the unified conflict list (with **Bulk actions** when `> 1` conflict). |
| **4** | **Windows `CRLF` vs macOS/Linux/mobile `LF` line-ending mismatch** | Normalized before diffing. If text is identical after normalization, Vault Relay updates the baseline with **zero redundant upload**. | Preserves the local device's dominant line ending during 3-way merges. |
| **5** | **Delete-vs-modify** *(deleted on this device, edited on another)* | Downloads and backs up the edited cloud copy to `.vault-relay/conflicts/` before deleting on cloud, then queues a conflict record. | Tap **Use cloud** to restore the edited note immediately. In **Ask** mode, the cloud deletion is paused until you decide. |
| **6** | **Base version `B` missing on GitHub** *(HTTP 404 / rewritten Git history)* | Skips 3-way merge cleanly (`missing-base` reason), backs up both sides to `.vault-relay/conflicts/`, and never crashes sync. | Choose **Keep local**, **Use cloud**, or **Keep both** in the sync modal. |
| **7** | **Mass conflict (`>= 5` notes edited on both devices at once)** | **Tier 4 Safety Pause** stops before overwriting anything and lists affected files. | Pick **Smart merge & backup**, **Use cloud for all**, or **Push this device for all** (all replaced copies are still backed up). |

---

## Quick Troubleshooting

| Symptom | Cause & Fix |
| :--- | :--- |
| **`Write access denied (Read-only token)` (HTTP 403)** | Your Fine-Grained PAT is missing write permission. On GitHub, edit the token → **Repository permissions → Contents** → set to **Read and write**. |
| **Plugin doesn't appear in Community plugins (Mobile)** | Check for double-nested extraction (`plugins/vault-relay-3.5.1/vault-relay/`). Move the inner `vault-relay/` folder directly into `<configDir>/plugins/` and restart Obsidian. |
| **Typing 8-char Device Flow code deletes a digit on GitHub** | Caused by active keyboard IME (e.g. Vietnamese Telex `e+e → ê`). Click **Copy code**, then **Open GitHub ↗** and **Paste** into the first box, or switch keyboard to English (`EN`). |
| **Want zero OAuth, zero QR, and RAM-only tokens?** | Switch to the hardened [**Zero-Trust Edition (`zero-trust` branch)**](https://github.com/nqnhat369/obsidian-vault-relay/tree/zero-trust) with outbound URL firewalling and Session-RAM-only token storage. |
