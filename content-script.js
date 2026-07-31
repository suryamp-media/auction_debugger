(function () {
  // Inject the page-world hook as early as possible (document_start) so a
  // page reload captures the full lifecycle from requestBids() onward.
  try {
    const script = document.createElement("script");
    script.src = chrome.runtime.getURL("injected.js");
    script.onload = function () {
      this.remove();
    };
    script.onerror = function () {
      this.remove();
    };
    (document.head || document.documentElement).appendChild(script);
  } catch (e) {
    // Extension context invalidated or page blocks injection — ignore.
  }

  let port = null;
  let reconnectTimer = null;
  let reconnectDelay = 500;
  let pageSuspended = false; // true while page is in bfcache / frozen
  const MAX_RECONNECT_DELAY = 8000;

  function consumeLastError() {
    try {
      return chrome.runtime.lastError;
    } catch (e) {
      return null;
    }
  }

  function isExtensionValid() {
    try {
      return Boolean(chrome.runtime && chrome.runtime.id);
    } catch (e) {
      return false;
    }
  }

  function clearReconnectTimer() {
    if (reconnectTimer != null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  }

  function scheduleReconnect() {
    if (!isExtensionValid() || pageSuspended) return;
    clearReconnectTimer();
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connect();
    }, reconnectDelay);
    reconnectDelay = Math.min(reconnectDelay * 2, MAX_RECONNECT_DELAY);
  }

  function disconnectPort() {
    if (!port) return;
    try {
      port.disconnect();
    } catch (e) {
      /* already disconnected */
    }
    consumeLastError();
    port = null;
  }

  function connect() {
    if (!isExtensionValid() || pageSuspended) return;
    clearReconnectTimer();

    disconnectPort();

    try {
      port = chrome.runtime.connect({ name: "pgdt-content-script" });
      consumeLastError();
      reconnectDelay = 500;

      port.onMessage.addListener((msg) => {
        if (!msg || msg.type !== "cmd") return;
        try {
          window.postMessage(
            {
              source: "pgdt-devtools",
              type: msg.cmd,
              payload: msg.payload || {},
            },
            "*"
          );
        } catch (e) {
          /* page may be closing */
        }
      });

      port.onDisconnect.addListener(() => {
        // Must read lastError or Chrome logs "Unchecked runtime.lastError"
        // when bfcache closes the port (back/forward navigation).
        const err = consumeLastError();
        port = null;
        if (!isExtensionValid() || pageSuspended) return;
        if (err && /invalidated/i.test(String(err.message || err))) return;
        scheduleReconnect();
      });
    } catch (e) {
      consumeLastError();
      port = null;
      scheduleReconnect();
    }
  }

  function postRecord(record) {
    if (!record || pageSuspended) return;
    if (!isExtensionValid()) return;

    if (!port) connect();
    if (!port) return;

    try {
      port.postMessage(record);
      const err = consumeLastError();
      if (err) {
        port = null;
        if (!pageSuspended) scheduleReconnect();
      }
    } catch (e) {
      consumeLastError();
      port = null;
      scheduleReconnect();
    }
  }

  function resumeFromSuspend() {
    pageSuspended = false;
    reconnectDelay = 500;
    connect();
  }

  function suspendForCache() {
    pageSuspended = true;
    clearReconnectTimer();
    disconnectPort();
  }

  // Chrome puts pages in the back/forward cache on navigation; the port
  // closes with the "message channel is closed" lastError unless we handle it.
  window.addEventListener("pagehide", (event) => {
    if (event.persisted) suspendForCache();
  });

  window.addEventListener("pageshow", (event) => {
    if (event.persisted) resumeFromSuspend();
  });

  document.addEventListener("freeze", suspendForCache);
  document.addEventListener("resume", resumeFromSuspend);

  window.addEventListener("message", (event) => {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || data.source !== "pgdt-page" || !data.record) return;
    postRecord(data.record);
  });

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || !msg.type) return;

    if (msg.type === "pgdt-ping" || msg.type === "pgdt-wake") {
      if (!port && !pageSuspended) connect();
      sendResponse({ ok: true, connected: Boolean(port) });
      return true;
    }
  });

  connect();
})();
