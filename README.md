# Vault Relay

Zero-`.git`, zero-dependency Obsidian ↔ Private GitHub sync plugin built for **Android/iOS mobile (`isDesktopOnly: false`)** and **offline/hotspot laptops**.

## Why Vault Relay?

Traditional Git plugins simulate an entire `.git` object store and packfile index inside mobile WebView memory, leading to slow scans or crashes on Android. **Vault Relay** talks directly to the GitHub REST & Git Data APIs via Obsidian's built-in `requestUrl` (`main.js` < 40 KB, zero external packages, zero Node `Buffer` dependency).

## Core Features (v2.0.0)

- **Active-Node Priority (3 Independent Islands):**
  - Devices and GitHub stay independent until synced.
  - **Untouched files** on the active device automatically pull updates from GitHub (`↓`) or move remotely deleted files into Obsidian `.trash` (`✕`).
  - **Touched files** (added, edited, or deleted on the active device) win 100% and push cleanly in a single atomic commit (`↑`).
- **Zero Conflict File Clutter + 1-Tap GitHub Undo:**
  - Never pollutes your Vault with `(conflict-...)` copies.
  - Whenever an active push overwrites or deletes a file that also had newer edits on GitHub, the sync window stays open and provides a 1-tap **Undo** button backed directly by GitHub's blob history.
- **4G Drop Checkpoints & Simultaneous Multi-Device Online Sync:**
  - Per-file pull checkpoints + 45-minute uploaded blob cache resume interrupted 4G/Hotspot transfers without re-downloading or re-uploading completed files.
  - Automatically rebases on `HTTP 422` non-fast-forward races when two online devices push at the same second.
- **Device-Local Token & Mode Isolation:**
  - Your Fine-grained PAT and trigger mode (`Manual` vs `Smart Auto`) live strictly in device-local storage (`app.saveLocalStorage`) — **never written to `data.json` or synced across devices**.
- **Minimal Native Obsidian UI:**
  - Adapts 100% to your active Obsidian theme (`--interactive-accent`) across Light and Dark modes with ≥ 48px mobile touch targets.

## Quick Setup (30s)

1. Go to GitHub → **Settings → Developer settings → Personal access tokens → Fine-grained tokens → Generate new token**.
2. Under **Repository access**, select **Only select repositories** → pick **1 private repository** for your Vault.
3. Under **Repository permissions**, set **Contents** to **Read and write**.
4. Install **Vault Relay** via **BRAT** (`alann5245-crypto/obsidian-vault-relay`) or copy `main.js`, `manifest.json`, and `styles.css` into `<Vault>/.obsidian/plugins/vault-relay/`, then paste your repo & token in **Settings → Vault Relay**.

## Development

```bash
npm install
npm test
npm run build
```
