(() => {
  const isVi = (document.documentElement.lang || "").toLowerCase().startsWith("vi");

  // 1. Copy BRAT Repository Slug Buttons
  const bratSlug = "nqnhat369/obsidian-vault-relay";
  document.querySelectorAll("[data-copy-brat]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const labelEl = btn.querySelector("[data-copy-label]") || btn;
      const original = labelEl.textContent;
      try {
        await navigator.clipboard.writeText(bratSlug);
        labelEl.textContent = isVi ? "Đã sao chép!" : "Copied!";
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

  const statusMessages = isVi
    ? {
        sync: "Vault Relay: Đã đồng bộ 2 giây trước • ↓ 1 tải về · ↑ 2 đẩy lên",
        token: "Token giới hạn 1 kho riêng tư • Không ghi vào file Vault",
        qr: "Mã hóa AES-256-GCM bằng mã PIN (hết hạn sau 15 phút) + xác nhận kho",
        safety: "5 lớp chốt an toàn • Chặn kho Công khai & bảo vệ plugins/*/data.json"
      }
    : {
        sync: "Vault Relay: Synced 2s ago • ↓ 1 pulled · ↑ 2 pushed",
        token: "Least-privilege single-repo PAT • Never written inside vault files",
        qr: "Optional AES-256-GCM PIN encryption (15m expiry) + Confirm & pair gate",
        safety: "5 built-in guardrails • Blocks Public repos & excludes plugins/*/data.json"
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
