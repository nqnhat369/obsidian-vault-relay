import { registerHooks } from "node:module";

const OBSIDIAN_VIRTUAL_URL = "data:text/javascript," + encodeURIComponent(`
export const notices = [];
export const openedModals = [];
export const Platform = { isMobile: false };

export class App {}

export class Notice {
  constructor(message) {
    notices.push(String(message));
  }
}

export class TFile {
  constructor(path, mtime = Date.now(), size = 0) {
    this.path = path;
    this.stat = { mtime, size };
  }
}

export function normalizePath(p) {
  return String(p).replace(/\\\\/g, "/").replace(/^\\/+|\\/+$/g, "");
}

export function requireApiVersion() {
  return true;
}

export function setIcon() {}

let customTransport = async () => ({ status: 200, headers: {}, text: "{}" });
export function __setMockRequestUrl(fn) {
  customTransport = fn;
}

export async function requestUrl(req) {
  return customTransport(req);
}

function makeFakeEl(tag = "div") {
  const classes = new Set();
  const attrs = new Map();
  const listeners = new Map();
  const children = [];
  const el = {
    tagName: tag.toUpperCase(),
    textContent: "",
    scrollTop: 0,
    open: false,
    disabled: false,
    value: "",
    type: "text",
    autocomplete: "",
    spellcheck: false,
    get className() {
      return [...classes].join(" ");
    },
    set className(v) {
      classes.clear();
      for (const c of String(v).split(/\\s+/).filter(Boolean)) classes.add(c);
    },
    addClass(c) {
      for (const p of String(c).split(/\\s+/).filter(Boolean)) classes.add(p);
    },
    toggleClass(c, force) {
      if (force) classes.add(c);
      else classes.delete(c);
    },
    setText(t) {
      this.textContent = String(t);
    },
    setAttribute(k, v) {
      attrs.set(k, String(v));
      if (k === "open") this.open = true;
    },
    getAttribute(k) {
      return attrs.get(k) ?? null;
    },
    empty() {
      children.length = 0;
    },
    appendChild(child) {
      children.push(child);
      return child;
    },
    addEventListener(evt, cb) {
      const arr = listeners.get(evt) || [];
      arr.push(cb);
      listeners.set(evt, arr);
    },
    removeEventListener(evt, cb) {
      const arr = listeners.get(evt) || [];
      listeners.set(evt, arr.filter((x) => x !== cb));
    },
    createEl(childTag, opts = {}) {
      const child = makeFakeEl(childTag);
      if (opts.cls) child.addClass(opts.cls);
      if (opts.text) child.setText(opts.text);
      if (opts.value !== undefined) child.value = String(opts.value);
      if (opts.attr) {
        for (const [k, v] of Object.entries(opts.attr)) child.setAttribute(k, v);
      }
      children.push(child);
      return child;
    },
    createDiv(opts = {}) {
      return this.createEl("div", opts);
    },
    createSpan(opts = {}) {
      return this.createEl("span", opts);
    },
    createSvg(svgTag, opts = {}) {
      return this.createEl(svgTag, opts);
    },
    children,
    listeners
  };
  return el;
}

export class Modal {
  constructor(app) {
    this.app = app;
    this.modalEl = makeFakeEl("div");
    this.contentEl = makeFakeEl("div");
    this.isOpen = false;
  }
  open() {
    this.isOpen = true;
    openedModals.push(this);
    if (typeof this.onOpen === "function") this.onOpen();
  }
  close() {
    this.isOpen = false;
    if (typeof this.onClose === "function") this.onClose();
  }
}

export class PluginSettingTab {
  constructor(app, plugin) {
    this.app = app;
    this.plugin = plugin;
    this.containerEl = makeFakeEl("div");
  }
}

export class Setting {
  constructor(containerEl) {
    this.settingEl = containerEl.createDiv({ cls: "setting-item" });
  }
  setName() { return this; }
  setDesc() { return this; }
  setHeading() { return this; }
  addButton(cb) {
    const btn = {
      setButtonText() { return this; },
      setCta() { return this; },
      setDisabled() { return this; },
      onClick() { return this; }
    };
    cb(btn);
    return this;
  }
  addExtraButton(cb) {
    const btn = {
      setIcon() { return this; },
      setTooltip() { return this; },
      onClick() { return this; }
    };
    cb(btn);
    return this;
  }
  addText(cb) {
    const txt = {
      inputEl: makeFakeEl("input"),
      setPlaceholder() { return this; },
      setValue() { return this; },
      onChange() { return this; }
    };
    cb(txt);
    return this;
  }
  addDropdown(cb) {
    const drop = {
      addOption() { return this; },
      setValue() { return this; },
      onChange() { return this; }
    };
    cb(drop);
    return this;
  }
  addToggle(cb) {
    const tog = {
      setValue() { return this; },
      onChange() { return this; }
    };
    cb(tog);
    return this;
  }
  addSlider(cb) {
    const sl = {
      setLimits() { return this; },
      setValue() { return this; },
      onChange() { return this; }
    };
    cb(sl);
    return this;
  }
}

export class Plugin {
  constructor(app, manifest) {
    this.app = app;
    this.manifest = manifest;
    this._protocolHandlers = new Map();
    this._commands = [];
    this._vaultData = null;
  }
  addRibbonIcon() { return makeFakeEl("div"); }
  addStatusBarItem() { return makeFakeEl("div"); }
  addCommand(cmd) { this._commands.push(cmd); return cmd; }
  addSettingTab(tab) { this._settingTab = tab; }
  registerObsidianProtocolHandler(action, handler) {
    this._protocolHandlers.set(action, handler);
  }
  registerEvent() {}
  registerDomEvent() {}
  async loadData() { return this._vaultData; }
  async saveData(d) { this._vaultData = JSON.parse(JSON.stringify(d)); }
}
`);

if (!("window" in globalThis)) {
  Object.assign(globalThis, { window: globalThis });
}
if (!("activeDocument" in globalThis)) {
  Object.assign(globalThis, {
    activeDocument: {
      visibilityState: "visible",
      addEventListener() {},
      removeEventListener() {},
      importNode(node) { return node; }
    }
  });
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "obsidian") {
      return { url: OBSIDIAN_VIRTUAL_URL, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  }
});
