# Vault Relay — Zero-Trust Edition (`3.4.0-zero-trust`)

[**Download `vault-relay-zero-trust.zip`**](https://github.com/nqnhat369/obsidian-vault-relay/releases/tag/3.4.0-zero-trust) · [**Standard Edition (`main`)**](https://github.com/nqnhat369/obsidian-vault-relay) · [**Live Overview & Comparison**](https://nqnhat369.github.io/obsidian-vault-relay/)

> **🔒 HARDENED PERSONAL EDITION (`zero-trust` branch):**
> Stripped down to the smallest, strictest security boundary possible — with native Dark & Light UI, `Vault#configDir` support, third-party plugin `data.json` protection, mid-sync SHA reconciliation, and serialized `data.json` writes. All OAuth/Device Flow endpoints, repo-listing APIs, `obsidian://` protocol handlers, QR token exports, external browser calls (`window.open`), and public-repository overrides have been **physically removed from source**.

---

## Zero-Trust Security Architecture

1. **Dual-Layer Outbound URL Firewall (`assertPinnedRepoUrl`):**
   - Enforced at both the GitHub client layer and the low-level Obsidian `requestUrl` transport.
   - Physically blocks any HTTP request unless its URL is strictly `https://api.github.com/repos/<owner>/<repo>` (or a clean subpath without `..` / encoded traversal, custom ports, or URL credentials). Your token can never be sent to `/user`, `/user/repos`, another repository, or any other domain.
2. **Write-Only & Session-RAM Token Armor:**
   - **Write-only input:** Once pasted and armed, the token is immediately cleared from the DOM input and can **never** be revealed back on screen (zero "show password" eye icon — immune to screen-sharing or shoulder-surfing leaks).
   - **Two storage modes:**
     - **Device-local storage:** Kept in `app.saveLocalStorage` (never written inside vault files or `data.json`, though note that WebView `localStorage` is plaintext to other enabled community plugins).
     - **Session RAM only (Maximum isolation):** Held purely in volatile memory (`sessionPat`) — never written to disk or `localStorage`, and wiped automatically the instant Obsidian closes (plus an `Emergency wipe token` command in the Command Palette).
3. **Permanent Private-Repo-Only Lock & Third-Party Secret Protection:**
   - Syncing to any repository where `private !== true` is **permanently blocked** in code with zero override toggle.
   - Automatically excludes `<configDir>/plugins/*/data.json` even when syncing configuration settings, preventing other plugins' API keys from leaking to GitHub.
4. **Zero Inbound Deep-Link Surface:**
   - `qr-svg.ts`, `pair-modal.ts`, and `registerObsidianProtocolHandler("vault-relay-pair")` are completely deleted so external web pages or notes cannot invoke `obsidian://` pairing links.

---

## Manual Installation (Desktop & Mobile — `vault-relay-zero-trust.zip`)

1. Enable **"Show hidden files"** in your file manager so `<Your Vault>/.obsidian` (or your custom `configDir`) is visible, and open (or create) `plugins/`.
2. Download and extract [**`vault-relay-zero-trust.zip`**](https://github.com/nqnhat369/obsidian-vault-relay/releases/tag/3.4.0-zero-trust) (contains a ready-to-drop **`vault-relay/`** folder inside):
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
