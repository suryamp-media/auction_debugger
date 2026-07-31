(function () {
  "use strict";

  const dot = document.getElementById("status-dot");
  const statusText = document.getElementById("status-text");
  const restrictedEl = document.getElementById("restricted");
  const activateBtn = document.getElementById("activate-btn");
  const reloadBtn = document.getElementById("reload-btn");

  function isRestrictedUrl(url) {
    if (!url) return true;
    return (
      url.startsWith("chrome://") ||
      url.startsWith("chrome-extension://") ||
      url.startsWith("edge://") ||
      url.startsWith("about:") ||
      url.startsWith("devtools://")
    );
  }

  function setStatus(level, text) {
    dot.className = "dot " + level;
    statusText.textContent = text;
  }

  async function getActiveTab() {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    return tabs[0] || null;
  }

  async function refreshStatus() {
    const tab = await getActiveTab();
    if (!tab) {
      setStatus("err", "No active tab found");
      activateBtn.disabled = true;
      reloadBtn.disabled = true;
      return;
    }

    if (isRestrictedUrl(tab.url)) {
      restrictedEl.hidden = false;
      setStatus("warn", "Cannot monitor this page");
      activateBtn.disabled = true;
      reloadBtn.disabled = true;
      return;
    }

    restrictedEl.hidden = true;
    activateBtn.disabled = false;
    reloadBtn.disabled = false;

    let contentConnected = false;
    let panelOpen = false;

    try {
      const bg = await chrome.runtime.sendMessage({ type: "pgdt-tab-status", tabId: tab.id });
      contentConnected = Boolean(bg && bg.contentConnected);
      panelOpen = Boolean(bg && bg.panelOpen);
    } catch (e) {
      /* background waking */
    }

    try {
      const cs = await chrome.tabs.sendMessage(tab.id, { type: "pgdt-ping" });
      contentConnected = Boolean(cs && cs.connected);
    } catch (e) {
      contentConnected = false;
    }

    if (panelOpen && contentConnected) {
      setStatus("ok", "Active — panel is open and capturing");
    } else if (contentConnected) {
      setStatus("ok", "Connected — open DevTools panel to view events");
    } else {
      setStatus("warn", "Not connected — click Activate below");
    }
  }

  activateBtn.addEventListener("click", async () => {
    const tab = await getActiveTab();
    if (!tab || isRestrictedUrl(tab.url)) return;

    activateBtn.disabled = true;
    activateBtn.textContent = "Activating…";

    try {
      await chrome.runtime.sendMessage({ type: "pgdt-wake" });
    } catch (e) {
      /* ignore */
    }

    try {
      await chrome.tabs.sendMessage(tab.id, { type: "pgdt-wake" });
    } catch (e) {
      /* content script may not be on this tab yet — reload fixes it */
    }

    await refreshStatus();
    activateBtn.disabled = false;
    activateBtn.textContent = "Activate on this tab";
  });

  reloadBtn.addEventListener("click", async () => {
    const tab = await getActiveTab();
    if (!tab || isRestrictedUrl(tab.url)) return;
    chrome.tabs.reload(tab.id);
    window.close();
  });

  refreshStatus();
})();
