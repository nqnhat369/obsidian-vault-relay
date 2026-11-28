(() => {
  // 1. Copy BRAT Repository Slug Buttons
  const bratSlug = "alann5245-crypto/obsidian-vault-relay";
  document.querySelectorAll("[data-copy-brat]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const labelEl = btn.querySelector("[data-copy-label]") || btn;
      const original = labelEl.textContent;
      try {
        await navigator.clipboard.writeText(bratSlug);
        labelEl.textContent = "Copied!";
      } catch {
        labelEl.textContent = bratSlug;
      }
      setTimeout(() => {
        labelEl.textContent = original;
      }, 1800);
    });
  });

  // 2. Interactive Plugin UI State Explorer (Accessible ARIA Tabs)
  const tabs = Array.from(document.querySelectorAll('[role="tab"][data-demo-target]'));
  const panels = Array.from(document.querySelectorAll('[role="tabpanel"][data-demo-panel]'));
  const statusFoot = document.getElementById("demo-status-text");

  const statusMessages = {
    sync: "Vault Relay: Synced 2s ago • ↓ 1 pulled · ↑ 2 pushed",
    token: "First-run onboarding • Stored in isolated device-local storage",
    qr: "60s locally generated SVG QR • Zero WebView camera permissions",
    safety: "Guardrails active • Public repos blocked before any upload"
  };

  function activateTab(targetTab, moveFocus = false) {
    const key = targetTab.getAttribute("data-demo-target");
    tabs.forEach((t) => {
      const active = t === targetTab;
      t.setAttribute("aria-selected", active ? "true" : "false");
      t.tabIndex = active ? 0 : -1;
    });
    panels.forEach((p) => {
      const match = p.getAttribute("data-demo-panel") === key;
      p.hidden = !match;
    });
    if (statusFoot && statusMessages[key]) {
      statusFoot.textContent = statusMessages[key];
    }
    if (moveFocus) {
      targetTab.focus();
    }
  }

  tabs.forEach((tab, idx) => {
    tab.addEventListener("click", () => activateTab(tab, false));
    tab.addEventListener("keydown", (e) => {
      let nextIdx = null;
      if (e.key === "ArrowRight") nextIdx = (idx + 1) % tabs.length;
      if (e.key === "ArrowLeft") nextIdx = (idx - 1 + tabs.length) % tabs.length;
      if (e.key === "Home") nextIdx = 0;
      if (e.key === "End") nextIdx = tabs.length - 1;
      if (nextIdx !== null) {
        e.preventDefault();
        activateTab(tabs[nextIdx], true);
      }
    });
  });
})();
