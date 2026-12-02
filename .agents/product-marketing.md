# Product Marketing Context

**Document version:** v3
**Last updated:** 2026-12-02

## Product Overview
**One-liner:** Sync your Obsidian vault across Android, iOS, and Desktop through your own private GitHub repository using a least-privilege single-repo token, with zero `.git` folders and zero middleman servers.
**What it does:** Vault Relay (`v3.5.0`) is a free, open-source Obsidian plugin (`isDesktopOnly: false`, 0 runtime dependencies) that syncs Markdown notes, Canvas files, Excalidraw boards, PDFs, and lightweight attachments directly between Obsidian and a private GitHub repository over GitHub's REST API, guarded by an outbound URL firewall (`assertPinnedRepoUrl` + `assertAllowedGitHubUrl`). It replaces mobile-hostile `.git` working trees with Single-repo fine-grained PAT onboarding, a 4-tier pull-based conflict engine (auto 3-way Markdown merge, hidden `.vault-relay/conflicts/` backups with 30-day/50-record/25 MB pruning, 4 conflict modes, and a `>= 5`-file mass-conflict gate), optional Web Crypto PBKDF2 + AES-256-GCM PIN encryption for the pairing QR payload only (15-minute client-verified expiry + `Confirm & pair` gate), a Public Repository Safety Lock, and third-party `plugins/*/data.json` exclusion. For security-hardened setups, a separate `zero-trust` branch (`3.4.0-zero-trust`) removes OAuth, repo-listing endpoints, and inbound URI handlers entirely.
**Product category:** Obsidian Sync Plugin / Private GitHub Vault Sync
**Product type:** Free & Open-Source Obsidian Community Plugin (Desktop & Mobile)
**Business model:** $0 forever under the MIT License; users bring their own free private GitHub repository (zero author-operated servers, zero telemetry, zero shared OAuth apps).

## Target Audience
**Target users:** Individual Obsidian users, software engineers, researchers, students, and privacy-conscious writers running Obsidian across two or more devices (Windows/macOS/Linux + Android/iOS).
**Decision-makers:** Self-serve individual makers and knowledge workers evaluating free or self-sovereign alternatives to paid cloud sync.
**Primary use case:** Keeping a personal Obsidian vault (< 10,000 files) synchronized across a laptop and a phone without paying a monthly subscription or wrestling with broken mobile Git clients.
**Jobs to be done:**
- Capture a quick thought or daily note on Android/iOS and open it immediately on Desktop without manual exports or cable transfers.
- Back up and version-track an Obsidian vault inside a private GitHub repository you already own, without installing Git CLI or Termux on mobile.
- Protect private notes from accidental public repository exposure, cross-OS filename collisions (`Note.md` vs `note.md`), and messy `(conflict-...)` duplicate files.
**Use cases:**
- Cross-ecosystem sync (e.g., Windows/Linux PC + iPhone/iPad, or MacBook + Android phone) where iCloud Drive is slow or unavailable.
- Laptop Sync on unstable Wi-Fi or mobile hotspots where checkpointed, rate-limit-aware REST transfers succeed without corrupting a `.git` index.
- High-security personal note-taking using the `zero-trust` branch with a fine-grained single-repo token held in session RAM only.

## Problems & Pain Points
**Core problem:** Obsidian is free and local-first, but syncing a vault reliably between Desktop and Mobile usually forces an unpleasant trade-off between recurring subscription fees, unstable mobile Git workarounds, or duplicate conflict files on consumer cloud drives.
**Why alternatives fall short:**
- **Obsidian Sync (Official):** Polished and end-to-end encrypted, but costs $4/month billed annually ($5/month monthly) for 1 vault / 1 GB / 5 MB max file size, or $8/month annually for Plus (verified 2026-11-28 at obsidian.md).
- **Obsidian Git (`Vinzent03/obsidian-git`):** Strong desktop Git client, but its own README warns *"Mobile users: The plugin is highly unstable"* because mobile relies on `isomorphic-git` in JavaScript (memory limits, long working-tree scans, no SSH, and `.git` index corruption if the phone screen sleeps mid-scan; verified 2026-11-28).
- **Remotely Save (`remotely-save/remotely-save`):** Supports S3, Dropbox, OneDrive, and WebDAV (with Google Drive, Box, pCloud, and Full OneDrive gated behind PRO), but does not support GitHub repositories as a sync backend and stores credentials in plugin `data.json` unless excluded (verified 2026-11-28).
- **iCloud Drive / Google Drive / Syncthing:** Slow folder watchers across Windows + iOS, frequent `(conflict)` duplicate files when editing offline, or background battery drain on mobile.
**What it costs them:** $48–$96/year per user in subscriptions, or hours of weekend troubleshooting fixing wedged mobile Git repos and cleaning up duplicate conflict notes.
**Emotional tension:** Fear of losing personal notes during first sync, anxiety about accidentally pushing private journals to a public GitHub repo, and frustration when a mobile note isn't there when opening the laptop.

## Competitive Landscape
*(All competitor facts verified 2026-11-28)*
**Direct:** `Vinzent03/obsidian-git` — great for desktop-only developers who need hunk-by-hunk diffs and branches, but explicitly marked *"highly unstable"* on Android/iOS due to `isomorphic-git` memory and scan limits.
**Secondary (Paid Official):** Official **Obsidian Sync** ($4–$8/mo billed annually) — best if you want turnkey zero-knowledge E2EE, collaborative shared vaults, and to fund Obsidian directly, at a recurring annual cost.
**Secondary (Cloud Buckets):** **Remotely Save** — good if you already run S3/Cloudflare R2/Dropbox/WebDAV and want rclone password encryption, but has no GitHub repo backend and gates several cloud drives behind PRO.
**Indirect:** OS folder sync (**iCloud Drive, Google Drive, OneDrive, Syncthing**) — prone to iCloud-on-Windows lag, background eviction on mobile, or duplicate conflict files.

## Differentiation
**Key differentiators:**
- **Zero-`.git` architecture built for Mobile & Desktop (`isDesktopOnly: false`):** Talks directly to GitHub's REST API with authoritative branch-ref checks (`HTTP 409/404`) and `no-cache` reads, eliminating `.git` working-tree bloat and `isomorphic-git` memory crashes on Android and iOS.
- **20-Second Quick Token + 60-Second SVG QR Pairing:** Connect in one browser tab via pre-filled token links (or a self-owned OAuth/GitHub App with auto `ghr_` token refresh), then pair your phone with a locally rendered 60-second SVG QR code (`obsidian://vault-relay-pair`).
- **Four-layer data safety:** Public Repository Safety Lock (blocks syncing if `private !== true`), One-Time First-Sync Safety Gate on populated second devices (sending replaced local drafts to Obsidian Trash), Unicode `NFC` + case-collision shield (`Todo.md` vs `todo.md`), and Active-Node Priority with a 1-tap **Restore** button.
- **Two editions for two threat models:** Standard Edition (`main` branch) for 20s everyday convenience, plus a dedicated **Zero-Trust Edition** (`zero-trust` branch) with a dual-layer outbound URL firewall (`assertPinnedRepoUrl`), write-only/session-RAM token storage, and zero inbound URI handlers.
**How we do it differently:** Instead of emulating a full Git CLI inside a mobile WebView, Vault Relay treats a single private GitHub repository as an atomic, versioned vault store with 10-file upload checkpoints and native Obsidian `body` theme tokens.
**Why that's better:** Mobile sync finishes in seconds without freezing Obsidian, survives phone screen sleep during initial vault uploads, and leaves zero `(conflict-...)` clutter in your folders.
**Why users choose Vault Relay:** They already trust GitHub with private code, want free cross-platform sync across phone and laptop that sets up in under a minute, and want verifiable local-first code with zero middleman servers.

## Objections & Anti-Personas
| Objection | Response |
|-----------|----------|
| "What if I accidentally pick a public repo and leak my private notes?" | Vault Relay checks `private === true` before syncing and hard-blocks public repositories automatically (`Public Repository Blocked` banner). On the `zero-trust` branch, that lock has no override toggle in code. |
| "What if I connect my second device and overwrite my existing vault?" | On a populated second device with differing notes, Vault Relay pauses once before changing anything and lets you pick **Use Cloud Version** (moving local copies to Obsidian Trash) or **Push This Device**. |
| "What happens when I edit the same note offline on both phone and laptop?" | Active-Node Priority lets the syncing device win cleanly without spawning `(conflict)` files, while recording the replaced cloud commit in a yellow bar with a 1-tap **Restore** button and **History** link. |
| "Where is my GitHub token stored? Can it sync into my vault?" | Tokens live in Obsidian's isolated device-local storage (never written inside vault files or `data.json`). On the `zero-trust` edition, you can hold the token in volatile **Session RAM only**, wiped the moment Obsidian closes. |

**Anti-persona (Who should NOT use Vault Relay):**
- Users storing multi-GB video libraries, raw datasets, or `> 50 MB` binary archives in Obsidian (default skip limit is `15 MB`, configurable up to `50 MB`, designed for vaults `< 10,000` files).
- Teams needing multi-user real-time collaborative editing or line-by-line Git merge / multi-branch workflows (use Obsidian Sync for shared vaults or desktop Git for code repos).
- Threat models requiring client-side zero-knowledge encryption *against GitHub itself* (your repo is private on GitHub over HTTPS, not client-side encrypted before upload; use Obsidian Sync with custom E2EE key or Remotely Save with rclone crypt if you do not trust GitHub private storage).

## Switching Dynamics
**Push:** Paying $48–$96/year just to read personal Markdown notes on a phone, or watching Obsidian Git hang for 20+ minutes on "Getting status" on Android/iOS.
**Pull:** Free private GitHub sync that installs in 60 seconds via BRAT, pairs mobile via QR code, matches native Obsidian Dark & Light themes, and keeps full commit history on GitHub.
**Habit:** Putting up with manual USB/AirDrop transfers or keeping notes split between Apple Notes on mobile and Obsidian on desktop.
**Anxiety:** Worrying an unofficial sync plugin could overwrite notes, expose private thoughts publicly, or route GitHub credentials through a third-party server.

## Customer Language
**How they describe the problem:**
- "Obsidian Git works on my laptop, then completely freezes or runs out of memory on my phone."
- "I mix Windows + iPhone (or Mac + Android), so iCloud isn't an option and I don't want another subscription just for plain text files."
- "Cloud folders keep littering my vault with `(conflict)` copies whenever I edit on the subway."
**How they describe Vault Relay:**
- "Syncs Obsidian to a private GitHub repo without `.git` folder bloat."
- "Set up on laptop in 20 seconds, scanned the QR code on my phone, and notes pulled down immediately."
**Words to use:** private GitHub repo, local-first, Android / iOS / Desktop, zero `.git` folder, 20-second setup, 60-second QR pairing, 1-tap cloud restore, public-repo lock, device-local token, zero middleman servers.
**Words to avoid:** seamless, robust, game-changer, revolutionary, supercharge, unleash, unlock the power of, effortless, military-grade, "it's not X, it's Y", "no X, no Y, no Z" negation lists, exclamation-mark hype.
**Glossary:**
| Term | Meaning |
|------|---------|
| Quick Token | Default 20-second setup tab with pre-filled 1-click classic or single-repo fine-grained GitHub token links |
| Pair Mobile (QR) | Locally generated, auto-expiring 60-second SVG QR code (`obsidian://vault-relay-pair`) that transfers setup to mobile without camera WebView permissions |
| Active-Node Priority | Conflict rule where untouched remote edits pull down (`↓`) and local edits on the active device win (`↑`) with a 1-tap **Restore** button for any replaced cloud version |
| Public Repo Lock | Automatic check blocking sync whenever the target GitHub repository is not Private |
| Zero-Trust Edition | Hardened `zero-trust` branch with pinned single-repo URL firewall, write-only/RAM token mode, and zero OAuth or deep-link surface |

## Brand Voice
| Attribute | Means | Doesn't mean | Example line |
|-----------|-------|--------------|--------------|
| Calm & Direct | Plain declarative sentences leading with user outcomes | Hype, exclamation marks, or startup buzzwords | "Edit a note on your phone, tap Sync Now, and open it on your laptop." |
| Transparent & Verifiable | Naming exact mechanisms (`HTTP 409/404`, `private === true`, `15 MB` default cap) and honest trade-offs | Dumping raw internal class names before explaining why the reader cares | "Tokens stay in Obsidian's device-local storage and are never written inside your vault." |
| Safety-Conscious without Fearmongering | Explaining built-in guardrails clearly and placing legal disclaimers in their proper footer section | Opening the page with a five-line capital-letter legal warning wall | "Vault Relay checks repository privacy before every sync and blocks public repos automatically." |

**Tone by context:**
- **Landing page & README hero:** Crisp, outcome-led, scannable in 5 seconds.
- **Comparison tables:** Fair to competitors, dated (`as of Nov 2026`), explicit about who should pick each tool.
- **Setup guides:** Numbered, concrete UI labels matching the plugin verbatim (`Quick Token (Fastest)`, `Connect GitHub`, `Pair Mobile (QR)`).
- **Security & limitations:** Matter-of-fact, specific numbers (`< 10,000` files, `15 MB` default / `50 MB` max, 60s QR expiry).
**Terms we own:** Vault Relay, Zero-`.git` Sync, Active-Node Priority, Zero-Trust Edition.
**Never use (and why):** "Seamless / robust / streamline" (empty AI filler — state the concrete behavior instead), "End-to-end encrypted" (false — files are stored as readable Markdown in your private GitHub repo over HTTPS), "Official" (independent MIT community plugin).

## Proof Points
**Verifiable product facts (`v3.4.1`):**
- Zero runtime npm dependencies (`package.json` has `devDependencies` only; ships as self-contained `main.js` + `manifest.json` + `styles.css`).
- Supports Obsidian `1.5.0+` across Windows, macOS, Linux, Android, and iOS (`"isDesktopOnly": false`).
- Saves upload checkpoints every 10 files during large initial vault syncs and honors GitHub `Retry-After` secondary rate limits.
- Normalizes file paths to Unicode `NFC` across macOS/iOS and Windows/Android/Linux, and skips case-only duplicates (`Note.md` vs `note.md`) rather than overwriting siblings.
- Pure native Obsidian Dark & Light UI scoped to `body` theme tokens (`--background-primary`, `--interactive-accent`) with accessible touch targets (`>= 38px` desktop, `>= 48px` mobile) and `prefers-reduced-motion` support.
**Value themes:**
| Theme | Proof |
|-------|-------|
| Fast setup | 20s Quick Token flow (1 browser tab) + 60s expiring SVG QR code for second device |
| Mobile reliability | Zero `.git` folder or `isomorphic-git` working-tree scan; 10-file resume checkpoints |
| Mistake-proof safety | Public repo hard-block, First-Sync Safety Check (uses Obsidian Trash), and 1-tap Cloud Restore |
| Verifiable privacy | 100% client-to-GitHub HTTPS, zero author servers, open-source MIT, optional `zero-trust` RAM-only edition |

## Goals
**Business goal:** Drive organic adoption, GitHub stars, and BRAT / manual `.zip` installations among multi-device Obsidian users while earning citations in search and AI answers for free Obsidian mobile sync queries.
**Conversion action:** Primary: Install via BRAT (`nqnhat369/obsidian-vault-relay`) or download `vault-relay-3.4.1.zip`. Secondary: Explore the `zero-trust` branch or star the GitHub repository.
**Current metrics (baseline 2026-11-28):** Newly released `v3.4.1` (9 releases shipped on 2026-11-28 from `1.0.0` to `3.3.1`), 0 stars, GitHub Pages enabled (`workflow` mode) awaiting initial landing page deployment.

## Learnings
- Initial audit (2026-11-28): Leading the GitHub description and README above-the-fold with a 5-line capital-letter `AS-IS / USE AT YOUR OWN RISK` legal block creates immediate switching anxiety; `assets/preview.png` showed `v3.1` OAuth Device Flow (`WDJB-MJHT`) with overlapping labels instead of the `v3.4.1` Quick Token + Sync + QR UI; and the `zero-trust` branch was invisible from `main`.

## Changelog
- **v1 (2026-11-28):** Initial Product Marketing Context auto-drafted and verified from `obsidian-vault-relay` `v3.4.1` (`main` and `zero-trust` branches) and live competitor documentation (`Obsidian Sync`, `Obsidian Git`, `Remotely Save`).
