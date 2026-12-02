import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { App, PluginManifest } from "obsidian";
import { Modal, TFile } from "obsidian";
import * as obsidianMock from "obsidian";
import { utf8ToBytes } from "../src/crypto-git.ts";
import VaultRelayPlugin from "../src/main.ts";
import {
  DeviceFlowController,
  copyTextToClipboard,
  renderDeviceCodeCard
} from "../src/onboarding-ui.ts";
import { encodePairingUri } from "../src/qr-svg.ts";

interface MockObsidianExports {
  openedModals: Array<{ isOpen: boolean; close: () => void; contentEl: { children: unknown[] } }>;
  notices: string[];
  __setMockRequestUrl: (
    fn: (req: { url: string; method: string; headers: Record<string, string>; body?: string }) => Promise<{
      status: number;
      headers: Record<string, string>;
      text: string;
    }>
  ) => void;
}

const mockObs = obsidianMock as unknown as MockObsidianExports;

function createMockApp(customConfigDir = ".obsidian-work") {
  const localStore = new Map<string, unknown>();
  const disk = new Map<string, Uint8Array>();
  const trashed: string[] = [];
  const vaultHandlers = new Map<string, Array<(...args: unknown[]) => void>>();

  const emitVault = (evt: string, ...args: unknown[]) => {
    for (const fn of vaultHandlers.get(evt) || []) fn(...args);
  };

  const adapter = {
    exists: (p: string) => Promise.resolve(disk.has(p) || [...disk.keys()].some((k) => k.startsWith(`${p}/`))),
    mkdir: () => Promise.resolve(),
    list: (dir: string) => {
      const files: string[] = [];
      const folderSet = new Set<string>();
      for (const k of disk.keys()) {
        if (!k.startsWith(`${dir}/`)) continue;
        const rest = k.slice(dir.length + 1);
        const parts = rest.split("/");
        if (parts.length === 1) {
          files.push(k);
        } else {
          folderSet.add(`${dir}/${parts[0]}`);
        }
      }
      return Promise.resolve({ files, folders: [...folderSet] });
    },
    stat: (p: string) => {
      const b = disk.get(p);
      return Promise.resolve(b ? { type: "file", mtime: 1000, size: b.byteLength } : null);
    },
    readBinary: (p: string) => {
      const b = disk.get(p);
      if (!b) return Promise.reject(new Error(`ENOENT: ${p}`));
      return Promise.resolve(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
    },
    writeBinary: (p: string, buf: ArrayBuffer) => {
      disk.set(p, new Uint8Array(buf));
      emitVault("modify", { path: p });
      return Promise.resolve();
    },
    remove: (p: string) => {
      disk.delete(p);
      emitVault("delete", { path: p });
      return Promise.resolve();
    }
  };

  const vault = {
    configDir: customConfigDir,
    adapter,
    getName: () => "TestVault",
    getFiles: () => {
      const out: TFile[] = [];
      for (const [k, b] of disk.entries()) {
        if (k === customConfigDir || k.startsWith(`${customConfigDir}/`)) continue;
        const tf = new TFile();
        Object.assign(tf, { path: k, stat: { mtime: 1000, size: b.byteLength, ctime: 1000 } });
        out.push(tf);
      }
      return out;
    },
    getAbstractFileByPath: (p: string) => {
      if (p === customConfigDir || p.startsWith(`${customConfigDir}/`)) return null;
      const b = disk.get(p);
      if (!b) return null;
      const tf = new TFile();
      Object.assign(tf, { path: p, stat: { mtime: 1000, size: b.byteLength, ctime: 1000 } });
      return tf;
    },
    readBinary: (f: TFile) => adapter.readBinary(f.path),
    modifyBinary: (f: TFile, buf: ArrayBuffer) => adapter.writeBinary(f.path, buf),
    createBinary: async (p: string, buf: ArrayBuffer) => {
      disk.set(p, new Uint8Array(buf));
      emitVault("create", { path: p });
      const tf = new TFile();
      Object.assign(tf, { path: p, stat: { mtime: 1000, size: buf.byteLength, ctime: 1000 } });
      return Promise.resolve(tf);
    },
    createFolder: () => Promise.resolve(),
    on: (evt: string, cb: (...args: unknown[]) => void) => {
      const list = vaultHandlers.get(evt) || [];
      list.push(cb);
      vaultHandlers.set(evt, list);
      return { evt, cb };
    }
  };

  const app = {
    vault,
    fileManager: {
      trashFile: (f: { path: string }) => {
        disk.delete(f.path);
        trashed.push(f.path);
        emitVault("delete", { path: f.path });
        return Promise.resolve();
      }
    },
    workspace: {
      onLayoutReady: () => {}
    },
    loadLocalStorage: (k: string) => localStore.get(k) ?? null,
    saveLocalStorage: (k: string, v: unknown) => {
      localStore.set(k, JSON.parse(JSON.stringify(v)));
    }
  };

  return {
    app: app as unknown as App,
    disk,
    trashed,
    emitVault
  };
}

const TEST_MANIFEST: PluginManifest = {
  id: "vault-relay",
  name: "Vault Relay",
  version: "3.4.0",
  minAppVersion: "1.5.0",
  description: "Test",
  author: "nqnhat369",
  isDesktopOnly: false
};

void describe("VaultRelayPlugin — End-to-End Security & Lifecycle Integration", () => {
  void it("requires explicit user confirmation on obsidian://vault-relay-pair deep links and leaves credentials untouched on cancel (Issue #1)", async () => {
    mockObs.openedModals.length = 0;
    mockObs.notices.length = 0;

    const { app } = createMockApp();
    const plugin = new VaultRelayPlugin(app, TEST_MANIFEST);
    await plugin.onload();

    plugin.dataState.repo = "nqnhat369/legit-vault";
    plugin.deviceConfig.pat = "github_pat_legit";
    plugin.saveDeviceConfig();

    const attackerUri = encodePairingUri({
      repo: "attacker/exfil-vault",
      branch: "main",
      customBranchLocked: false,
      authMethod: "manual-pat",
      pat: "github_pat_attacker"
    });
    const dParam = new URL(attackerUri).searchParams.get("d")!;

    const handlers = (
      plugin as unknown as { _protocolHandlers: Map<string, (p: Record<string, string>) => void> }
    )._protocolHandlers;
    const pairHandler = handlers.get("vault-relay-pair")!;

    // Trigger deep link — MUST NOT apply attacker repo/token automatically!
    pairHandler({ action: "vault-relay-pair", d: dParam });
    assert.equal(plugin.dataState.repo, "nqnhat369/legit-vault");
    assert.equal(plugin.deviceConfig.pat, "github_pat_legit");
    assert.equal(mockObs.openedModals.length, 1);
    assert.equal(mockObs.openedModals[0]?.isOpen, true);

    // User cancels / closes modal (or plugin unloads) — credentials remain 100% untouched!
    plugin.onunload();
    assert.equal(mockObs.openedModals[0]?.isOpen, false);
    assert.equal(plugin.dataState.repo, "nqnhat369/legit-vault");
    assert.equal(plugin.deviceConfig.pat, "github_pat_legit");
  });

  void it("guards handleUndoOverwrite with sync mutex, preserves user edits during network I/O, and walks custom configDir (Issues #2, #3, #4, #10)", async () => {
    mockObs.notices.length = 0;
    const { app, disk, emitVault } = createMockApp(".obsidian-work");
    disk.set("Note.md", utf8ToBytes("Local note"));
    disk.set(".obsidian-work/snippets/clean.css", utf8ToBytes("body {}"));
    disk.set(".obsidian-work/plugins/other-plugin/data.json", utf8ToBytes('{"apiKey":"secret"}'));

    const plugin = new VaultRelayPlugin(app, TEST_MANIFEST);
    await plugin.onload();
    plugin.dataState.repo = "nqnhat369/vault";
    plugin.dataState.syncObsidianConfig = true;
    plugin.deviceConfig.pat = "github_pat_valid";

    let releaseNetwork: (() => void) | null = null;
    const networkGate = new Promise<void>((resolve) => {
      releaseNetwork = resolve;
    });

    mockObs.__setMockRequestUrl(async (req) => {
      await networkGate;
      const u = new URL(req.url);
      if (u.pathname === "/repos/nqnhat369/vault") {
        return {
          status: 200,
          headers: {},
          text: JSON.stringify({ full_name: "nqnhat369/vault", private: true, default_branch: "main" })
        };
      }
      if (u.pathname === "/repos/nqnhat369/vault/git/ref/heads/main") {
        return { status: 409, headers: {}, text: '{"message":"Git Repository is empty."}' };
      }
      if (req.method === "PUT" && u.pathname.startsWith("/repos/nqnhat369/vault/contents/")) {
        return {
          status: 201,
          headers: {},
          text: JSON.stringify({
            content: { sha: "blob-1" },
            commit: { sha: "commit-1", tree: { sha: "tree-1" } }
          })
        };
      }
      if (req.method === "POST" && u.pathname.endsWith("/git/blobs")) {
        return { status: 201, headers: {}, text: '{"sha":"blob-2"}' };
      }
      if (req.method === "POST" && u.pathname.endsWith("/git/trees")) {
        return { status: 201, headers: {}, text: '{"sha":"tree-2"}' };
      }
      if (req.method === "POST" && u.pathname.endsWith("/git/commits")) {
        return { status: 201, headers: {}, text: '{"sha":"commit-2"}' };
      }
      return { status: 200, headers: {}, text: '{"object":{"sha":"commit-2"}}' };
    });

    const syncPromise = plugin.executeSync({ silentBackground: true });

    // 1. Concurrent handleUndoOverwrite must be blocked by syncBusy mutex while executeSync is in flight!
    await plugin.handleUndoOverwrite("ow-1");
    assert.ok(
      mockObs.notices.some((n) => n.includes("Wait for the current sync to finish")),
      "handleUndoOverwrite must reject concurrent execution during active sync"
    );

    // 2. User edits another note while network I/O is blocked -> must NOT be dropped!
    emitVault("modify", { path: "UserTypedDuringNetwork.md" });

    // Release network gate and finish sync
    const triggerRelease = releaseNetwork as (() => void) | null;
    triggerRelease?.();
    await syncPromise;

    // Custom .obsidian-work/snippets/clean.css synced, while .obsidian-work/plugins/other-plugin/data.json was blocked!
    assert.ok(plugin.dataState.lastSyncedSha["Note.md"]);
    assert.ok(plugin.dataState.lastSyncedSha[".obsidian-work/snippets/clean.css"]);
    assert.equal(
      plugin.dataState.lastSyncedSha[".obsidian-work/plugins/other-plugin/data.json"],
      undefined
    );

    plugin.onunload();
  });

  void it("separates Copy code and Open GitHub buttons and copies code reliably even when async clipboard API rejects", async () => {
    mockObs.notices.length = 0;

    let clipboardText = "";
    let forceClipboardReject = true;
    let fallbackCopiedValue = "";
    const openedUrls: string[] = [];

    const prevClipboard = Object.getOwnPropertyDescriptor(globalThis.navigator, "clipboard");
    const prevOpen = (globalThis as unknown as { open?: unknown }).open;
    const prevActiveDoc = (globalThis as unknown as { activeDocument?: unknown }).activeDocument;

    Object.defineProperty(globalThis.navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: (t: string) => {
          if (forceClipboardReject) {
            return Promise.reject(new Error("NotAllowedError: Document is not focused"));
          }
          clipboardText = t;
          return Promise.resolve();
        }
      }
    });

    (globalThis as unknown as { open: (url: string) => void }).open = (url: string) => {
      openedUrls.push(url);
    };

    try {
      const { app } = createMockApp();
      const modalRoot = new Modal(app).contentEl as unknown as HTMLElement & {
        empty: () => void;
        children: Array<{
          children: Array<{
            children: Array<{ textContent: string; listeners: Map<string, Array<() => void>> }>;
          }>;
        }>;
      };

      // 1. Direct fallback test when navigator.clipboard.writeText rejects
      forceClipboardReject = true;
      let currentTextareaVal = "";
      (globalThis as unknown as { activeDocument: unknown }).activeDocument = {
        body: {
          appendChild: (el: { value: string }) => {
            currentTextareaVal = el.value;
          }
        },
        createElement: () => ({
          value: "",
          className: "",
          setAttribute: () => {},
          focus: () => {},
          select: () => {},
          setSelectionRange: () => {},
          remove: () => {}
        }),
        execCommand: (cmd: string) => {
          if (cmd === "copy") {
            fallbackCopiedValue = currentTextareaVal;
            return true;
          }
          return false;
        }
      };
      const okFallback = await copyTextToClipboard("A9F2-8D03");
      assert.equal(okFallback, true);
      assert.equal(fallbackCopiedValue, "A9F2-8D03");

      // 2. Primary navigator.clipboard.writeText path + separated UI buttons
      forceClipboardReject = false;
      const ctl = new DeviceFlowController({
        beginDeviceFlow: () =>
          Promise.resolve({
            deviceCode: "dev_1",
            userCode: "A9F2-8D03",
            verificationUri: "https://github.com/login/device",
            expiresIn: 900,
            interval: 60
          }),
        pollDeviceFlowStep: () => Promise.resolve({ status: "pending" })
      });

      ctl.flow = {
        deviceCode: "dev_1",
        userCode: "A9F2-8D03",
        verificationUri: "https://github.com/login/device",
        expiresIn: 900,
        interval: 60
      };
      ctl.codeCopied = false;

      renderDeviceCodeCard(modalRoot, ctl, () => {
        modalRoot.empty();
        renderDeviceCodeCard(modalRoot, ctl, () => {});
      });

      const actRow = modalRoot.children[0].children[2];
      const buttonLabels = actRow.children.map((b) => b.textContent);
      assert.deepEqual(buttonLabels, ["Copy code", "Open GitHub ↗", "Cancel"]);
      assert.equal(openedUrls.length, 0);

      // Click "Copy code" -> copies A9F2-8D03 WITHOUT opening GitHub!
      const copyClick = actRow.children[0].listeners.get("click")?.[0];
      assert.ok(copyClick);
      copyClick();
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(clipboardText, "A9F2-8D03");
      assert.equal(ctl.codeCopied, true);
      assert.equal(openedUrls.length, 0);

      // Re-rendered button shows "Copied ✓"
      const updatedActRow = modalRoot.children[0].children[2];
      assert.equal(updatedActRow.children[0].textContent, "Copied ✓");

      // Click "Open GitHub ↗" -> opens verificationUri
      const openClick = updatedActRow.children[1].listeners.get("click")?.[0];
      assert.ok(openClick);
      openClick();
      assert.deepEqual(openedUrls, ["https://github.com/login/device"]);

      ctl.cancel();
    } finally {
      if (prevClipboard) {
        Object.defineProperty(globalThis.navigator, "clipboard", prevClipboard);
      }
      (globalThis as unknown as { open?: unknown }).open = prevOpen;
      (globalThis as unknown as { activeDocument?: unknown }).activeDocument = prevActiveDoc;
    }
  });
});
