// Map<tabId, { panels: Set<Port>, contentPorts: Set<Port> }>
const tabState = new Map();

function getOrCreateTab(tabId) {
  if (!tabState.has(tabId)) {
    tabState.set(tabId, { panels: new Set(), contentPorts: new Set() });
  }
  return tabState.get(tabId);
}

function consumeLastError() {
  try {
    return chrome.runtime.lastError;
  } catch (e) {
    return null;
  }
}

function safePost(port, message) {
  if (!port) return false;
  try {
    port.postMessage(message);
    consumeLastError();
    return true;
  } catch (e) {
    consumeLastError();
    return false;
  }
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name === "pgdt-content-script") {
    const tabId = port.sender && port.sender.tab ? port.sender.tab.id : null;
    if (tabId == null) return;
    const state = getOrCreateTab(tabId);
    const wasEmpty = state.contentPorts.size === 0;
    state.contentPorts.add(port);

    // Tell panels the page bridge is back (SW recycle / lazy reconnect).
    if (wasEmpty) {
      state.panels.forEach((panelPort) => {
        safePost(panelPort, { type: "content-connected" });
      });
    }

    port.onMessage.addListener((record) => {
      state.panels.forEach((panelPort) => {
        safePost(panelPort, { type: "record", record });
      });
    });

    port.onDisconnect.addListener(() => {
      consumeLastError();
      state.contentPorts.delete(port);
      if (state.contentPorts.size === 0) {
        state.panels.forEach((panelPort) => {
          safePost(panelPort, { type: "content-disconnected" });
        });
      }
    });
    return;
  }

  if (port.name === "pgdt-panel") {
    let boundTabId = null;

    port.onMessage.addListener((msg) => {
      if (!msg || !msg.type) return;

      if (msg.type === "init" && typeof msg.tabId === "number") {
        boundTabId = msg.tabId;
        getOrCreateTab(boundTabId).panels.add(port);
        return;
      }

      // Relay page commands (e.g. highlight-slot) to every content script / frame for the tab.
      if (msg.type === "cmd" && boundTabId != null) {
        const state = tabState.get(boundTabId);
        if (!state) return;
        state.contentPorts.forEach((contentPort) => {
          safePost(contentPort, msg);
        });
      }
    });

    port.onDisconnect.addListener(() => {
      consumeLastError();
      if (boundTabId != null && tabState.has(boundTabId)) {
        tabState.get(boundTabId).panels.delete(port);
      }
    });
  }
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || !msg.type) return;

  if (msg.type === "pgdt-tab-status") {
    const tabId = msg.tabId;
    const state = tabState.get(tabId);
    sendResponse({
      contentConnected: !!(state && state.contentPorts && state.contentPorts.size > 0),
      panelOpen: !!(state && state.panels.size > 0),
    });
    return;
  }

  if (msg.type === "pgdt-wake") {
    sendResponse({ ok: true });
    return;
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  tabState.delete(tabId);
});

// Wake the service worker on install/update so the first content-script connect succeeds.
chrome.runtime.onInstalled.addListener(() => {
  chrome.storage.local.set({ pgdtInstalledAt: Date.now() });
});
