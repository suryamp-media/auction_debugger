// Runs in the PAGE's main world (injected by content-script.js).
// This is the only context that can see window.pbjs / window.googletag directly.
(function () {
  if (window.__pgdtInjected) return;
  window.__pgdtInjected = true;

  let seq = 0;
  let lastSnapshotKey = "";
  const isTopFrame = window === window.top;
  // Query ID ≈ SlotRenderEndedEvent.responseIdentifier (not on getResponseInformation).
  const lastResponseIdentifierBySlot = new Map();

  function safeSerialize(value) {
    const seen = new WeakSet();
    try {
      return JSON.parse(
        JSON.stringify(value, function (key, val) {
          if (typeof val === "function") return "[Function]";
          if (val instanceof Node) return "[DOMNode]";
          if (val instanceof Window) return "[Window]";
          if (typeof val === "object" && val !== null) {
            if (seen.has(val)) return "[Circular]";
            seen.add(val);
          }
          return val;
        })
      );
    } catch (e) {
      try {
        return { unserializable: true, toStringValue: String(value) };
      } catch (e2) {
        return { unserializable: true };
      }
    }
  }

  function post(record) {
    window.postMessage({ source: "pgdt-page", record }, "*");
  }

  function emit(sourceType, eventName, payload, meta) {
    post(
      Object.assign(
        {
          kind: "event",
          sourceType: sourceType, // 'prebid' | 'gpt' | 'page'
          eventName: eventName,
          payload: safeSerialize(payload),
          ts: Date.now(),
          perf: typeof performance !== "undefined" ? performance.now() : Date.now(),
          seq: seq++,
        },
        meta || {}
      )
    );
  }

  // ---- Prebid.js -----------------------------------------------------
  const PREBID_EVENTS = [
    "auctionDebug",
    "requestBids",
    "beforeRequestBids",
    "auctionInit",
    "bidRequested",
    "beforeBidderHttp",
    "bidAdjustment",
    "bidAccepted",
    "bidResponse",
    "bidRejected",
    "noBid",
    "bidderDone",
    "bidderError",
    "auctionTimeout",
    "bidTimeout",
    "auctionEnd",
    "setTargeting",
    "bidWon",
    "adRenderSucceeded",
    "adRenderFailed",
  ];

  function findPbjsGlobal() {
    const names =
      (window._pbjsGlobals && window._pbjsGlobals.length && window._pbjsGlobals) || ["pbjs"];
    for (const n of names) {
      if (window[n] && typeof window[n].onEvent === "function") return window[n];
    }
    return null;
  }

  function collectAdapters(pbjs) {
    const set = new Set();
    try {
      (pbjs.adUnits || []).forEach((u) => {
        (u.bids || []).forEach((b) => {
          if (b && b.bidder) set.add(b.bidder);
        });
      });
    } catch (e) {
      /* ignore */
    }
    try {
      const bs = pbjs.bidderSettings || {};
      Object.keys(bs).forEach((k) => {
        if (k !== "standard") set.add(k);
      });
    } catch (e) {
      /* ignore */
    }
    return Array.from(set).sort();
  }

  function slotHasPrebidTargeting(slot) {
    try {
      const keys =
        typeof slot.getTargetingKeys === "function"
          ? slot.getTargetingKeys() || []
          : Object.keys((typeof slot.getTargetingMap === "function" && slot.getTargetingMap()) || {});
      return keys.some((k) => typeof k === "string" && k.indexOf("hb_") === 0);
    } catch (e) {
      return false;
    }
  }

  function collectGptSlots() {
    const out = [];
    try {
      if (!window.googletag || !window.googletag.apiReady || !window.googletag.pubads) return out;
      const slots = window.googletag.pubads().getSlots?.() || [];
      slots.forEach((slot) => {
        const elementId = slot.getSlotElementId ? slot.getSlotElementId() : null;
        if (!elementId) return;
        out.push({
          elementId: String(elementId),
          adUnitPath: slot.getAdUnitPath ? slot.getAdUnitPath() : null,
          hasPrebidTargeting: slotHasPrebidTargeting(slot),
        });
      });
    } catch (e) {
      /* ignore */
    }
    return out;
  }

  function buildPageSnapshot() {
    const pbjs = findPbjsGlobal();
    const gptReady = !!(window.googletag && window.googletag.apiReady);
    const gptSlots = collectGptSlots();
    const adUnits = pbjs && Array.isArray(pbjs.adUnits) ? pbjs.adUnits : [];
    const adapters = pbjs ? collectAdapters(pbjs) : [];

    return {
      prebidLoaded: !!pbjs,
      prebidVersion: pbjs && pbjs.version ? String(pbjs.version) : null,
      gptLoaded: gptReady || !!window.googletag,
      adUnitCount: adUnits.length,
      adUnitCodes: adUnits.map((u) => u.code).filter(Boolean),
      gptSlotCount: gptSlots.length,
      gptSlots,
      adapters,
      frame: isTopFrame ? "top" : "child",
      ts: Date.now(),
    };
  }

  function maybeEmitSnapshot(force) {
    // Child frames (ad iframes, etc.) often have no pbjs/googletag. Emitting
    // empty snapshots from them previously flipped Overview back to "Not detected".
    if (!isTopFrame) return;
    const snap = buildPageSnapshot();
    const key = JSON.stringify({
      p: snap.prebidLoaded,
      v: snap.prebidVersion,
      g: snap.gptLoaded,
      a: snap.adUnitCount,
      gc: snap.gptSlotCount,
      ad: snap.adapters,
      gs: snap.gptSlots,
    });
    if (!force && key === lastSnapshotKey) return;
    lastSnapshotKey = key;
    emit("page", "pageSnapshot", snap, {});
  }

  function wrapPrebidAddAdUnits(pbjs) {
    if (!pbjs || pbjs.__pgdtAddAdUnitsWrapped) return;
    if (typeof pbjs.addAdUnits !== "function") return;
    pbjs.__pgdtAddAdUnitsWrapped = true;
    const orig = pbjs.addAdUnits.bind(pbjs);
    pbjs.addAdUnits = function () {
      const result = orig.apply(pbjs, arguments);
      // Lazy inventory: units added minutes later after scroll.
      maybeEmitSnapshot(true);
      return result;
    };
  }

  function hookPrebid() {
    const pbjs = findPbjsGlobal();
    if (!pbjs || pbjs.__pgdtHooked) {
      if (pbjs) {
        wrapPrebidAddAdUnits(pbjs);
        maybeEmitSnapshot(false);
      }
      return !!pbjs;
    }
    pbjs.__pgdtHooked = true;
    wrapPrebidAddAdUnits(pbjs);

    try {
      const past = typeof pbjs.getEvents === "function" ? pbjs.getEvents() : [];
      past.forEach((ev) => {
        emit("prebid", ev.eventType, ev.args, {
          replayed: true,
          origSequence: ev.sequence,
          origElapsed: ev.elapsedTime,
        });
      });
    } catch (e) {
      /* ignore */
    }

    PREBID_EVENTS.forEach((name) => {
      try {
        pbjs.onEvent(name, function (args) {
          emit("prebid", name, args, {});
          maybeEmitSnapshot(false);
        });
      } catch (e) {
        /* event name unsupported in this Prebid version */
      }
    });

    maybeEmitSnapshot(true);
    return true;
  }

  // ---- GPT / googletag -------------------------------------------------
  const GPT_EVENTS = [
    "slotRequested",
    "slotResponseReceived",
    "slotRenderEnded",
    "slotOnload",
    "impressionViewable",
    "slotVisibilityChanged",
  ];

  function stripEvent(event) {
    const out = {};
    for (const k in event) {
      if (k === "slot" || k === "serviceName") continue;
      try {
        JSON.stringify(event[k]);
        out[k] = event[k];
      } catch (e) {
        /* skip non-serializable field */
      }
    }
    return out;
  }

  function wrapGptDefineSlot() {
    const gt = window.googletag;
    if (!gt || gt.__pgdtDefineWrapped) return;
    if (typeof gt.defineSlot !== "function") return;
    gt.__pgdtDefineWrapped = true;

    function wrap(methodName) {
      const orig = gt[methodName];
      if (typeof orig !== "function") return;
      gt[methodName] = function () {
        const slot = orig.apply(this, arguments);
        maybeEmitSnapshot(true);
        return slot;
      };
    }

    wrap("defineSlot");
    wrap("defineOutOfPageSlot");
  }

  function hookGpt() {
    if (!window.googletag) return false;

    // Wrap defineSlot as soon as googletag exists (even before apiReady) so
    // lazy slots defined after long idle still refresh inventory snapshots.
    try {
      if (window.googletag.cmd && typeof window.googletag.cmd.push === "function") {
        window.googletag.cmd.push(function () {
          wrapGptDefineSlot();
        });
      }
      wrapGptDefineSlot();
    } catch (e) {
      /* ignore */
    }

    if (!window.googletag.apiReady) return false;
    if (window.googletag.__pgdtHooked) {
      maybeEmitSnapshot(false);
      return true;
    }
    window.googletag.__pgdtHooked = true;
    wrapGptDefineSlot();

    const pubads = window.googletag.pubads();
    GPT_EVENTS.forEach((name) => {
      pubads.addEventListener(name, function (event) {
        const slot = event.slot;
        const elementId = slot && slot.getSlotElementId ? slot.getSlotElementId() : undefined;
        const info = slot
          ? {
              slotElementId: elementId,
              adUnitPath: slot.getAdUnitPath ? slot.getAdUnitPath() : undefined,
            }
          : {};
        if (name === "slotRenderEnded" && elementId && event && event.responseIdentifier) {
          lastResponseIdentifierBySlot.set(String(elementId), String(event.responseIdentifier));
        }
        emit("gpt", name, Object.assign(stripEvent(event), info), {});
        maybeEmitSnapshot(false);
      });
    });

    maybeEmitSnapshot(true);
    return true;
  }

  // Both libraries can load asynchronously and after this script runs, so poll
  // for a bounded window rather than assuming they exist yet.
  let tries = 0;
  const timer = setInterval(function () {
    tries++;
    const p = hookPrebid();
    const g = hookGpt();
    if (isTopFrame) maybeEmitSnapshot(false);
    if ((p && g) || tries > 240) clearInterval(timer); // ~60s at 250ms
  }, 250);

  // Keep Overview fresh while libraries continue configuring (top frame only).
  if (isTopFrame) {
    setInterval(function () {
      maybeEmitSnapshot(false);
    }, 2000);
  }

  // ---- View slot on page (highlight + GAM banner) --------------------
  const OVERLAY_ROOT_ID = "pgdt-slot-overlay-root";
  let overlayCleanup = null;

  function findGptSlotByElementId(elementId) {
    try {
      if (!window.googletag || !window.googletag.apiReady || !window.googletag.pubads) return null;
      const slots = window.googletag.pubads().getSlots?.() || [];
      for (let i = 0; i < slots.length; i++) {
        const slot = slots[i];
        const id = slot.getSlotElementId ? slot.getSlotElementId() : null;
        if (id != null && String(id) === String(elementId)) return slot;
      }
    } catch (e) {
      /* ignore */
    }
    return null;
  }

  function readLiveGamFields(elementId, fallback) {
    const fb = fallback || {};
    const idKey = String(elementId);
    const out = {
      elementId: idKey,
      adUnitPath: fb.adUnitPath || null,
      lineItemId: fb.lineItemId != null ? String(fb.lineItemId) : null,
      creativeId: fb.creativeId != null ? String(fb.creativeId) : null,
      // GPT public API: Query ID ≈ SlotRenderEndedEvent.responseIdentifier
      queryId:
        fb.queryId != null
          ? String(fb.queryId)
          : lastResponseIdentifierBySlot.has(idKey)
            ? lastResponseIdentifierBySlot.get(idKey)
            : null,
      sourceLabel: fb.sourceLabel || null,
    };

    const slot = findGptSlotByElementId(elementId);
    if (slot) {
      try {
        if (slot.getAdUnitPath) out.adUnitPath = slot.getAdUnitPath() || out.adUnitPath;
      } catch (e) {
        /* ignore */
      }
      try {
        if (slot.getSlotElementId) out.elementId = String(slot.getSlotElementId() || out.elementId);
      } catch (e) {
        /* ignore */
      }
      try {
        const info = typeof slot.getResponseInformation === "function" ? slot.getResponseInformation() : null;
        if (info) {
          if (info.lineItemId != null) out.lineItemId = String(info.lineItemId);
          if (info.creativeId != null) out.creativeId = String(info.creativeId);
          // Note: ResponseInformation has no queryId — that lives on slotRenderEnded.responseIdentifier.
        }
      } catch (e) {
        /* ignore */
      }
    }

    if (!out.queryId && lastResponseIdentifierBySlot.has(out.elementId)) {
      out.queryId = lastResponseIdentifierBySlot.get(out.elementId);
    }

    return out;
  }

  function removeSlotOverlay() {
    if (typeof overlayCleanup === "function") {
      try {
        overlayCleanup();
      } catch (e) {
        /* ignore */
      }
      overlayCleanup = null;
    }
    const existing = document.getElementById(OVERLAY_ROOT_ID);
    if (existing) existing.remove();
    document.querySelectorAll("[data-pgdt-highlighted='1']").forEach((node) => {
      try {
        node.removeAttribute("data-pgdt-highlighted");
        if (node.dataset.pgdtPrevOutline != null) {
          node.style.outline = node.dataset.pgdtPrevOutline;
          delete node.dataset.pgdtPrevOutline;
        } else {
          node.style.outline = "";
        }
        if (node.dataset.pgdtPrevOutlineOffset != null) {
          node.style.outlineOffset = node.dataset.pgdtPrevOutlineOffset;
          delete node.dataset.pgdtPrevOutlineOffset;
        } else {
          node.style.outlineOffset = "";
        }
      } catch (e) {
        /* ignore */
      }
    });
  }

  function fmtField(v) {
    return v == null || v === "" ? "—" : String(v);
  }

  function showSlotOverlay(elementId, fallbackFields) {
    removeSlotOverlay();

    const el = document.getElementById(String(elementId));
    // Silent miss: other frames / the matching frame will handle the same command.
    if (!el) return false;

    const fields = readLiveGamFields(elementId, fallbackFields);

    el.dataset.pgdtHighlighted = "1";
    el.dataset.pgdtPrevOutline = el.style.outline || "";
    el.dataset.pgdtPrevOutlineOffset = el.style.outlineOffset || "";
    el.style.outline = "2px solid #f0b45e";
    el.style.outlineOffset = "2px";

    try {
      el.scrollIntoView({ behavior: "smooth", block: "center", inline: "nearest" });
    } catch (e) {
      try {
        el.scrollIntoView(true);
      } catch (e2) {
        /* ignore */
      }
    }

    const root = document.createElement("div");
    root.id = OVERLAY_ROOT_ID;
    root.setAttribute("data-pgdt", "1");

    const style = document.createElement("style");
    style.textContent = `
      #${OVERLAY_ROOT_ID} {
        position: fixed;
        z-index: 2147483646;
        pointer-events: none;
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      }
      #${OVERLAY_ROOT_ID} .pgdt-banner {
        pointer-events: auto;
        position: relative;
        min-width: 220px;
        max-width: min(420px, 92vw);
        padding: 10px 12px 12px;
        border-radius: 6px;
        background: rgba(30, 32, 36, 0.88);
        border: 1px solid rgba(240, 180, 94, 0.55);
        box-shadow: 0 8px 28px rgba(0, 0, 0, 0.35);
        color: #e6e7ea;
        backdrop-filter: blur(6px);
      }
      #${OVERLAY_ROOT_ID} .pgdt-banner-top {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        margin-bottom: 8px;
      }
      #${OVERLAY_ROOT_ID} .pgdt-ad-label {
        font-size: 10px;
        letter-spacing: 0.08em;
        text-transform: uppercase;
        color: #a7abb3;
      }
      #${OVERLAY_ROOT_ID} .pgdt-close {
        appearance: none;
        border: 1px solid rgba(167, 171, 179, 0.35);
        background: rgba(47, 50, 56, 0.9);
        color: #e6e7ea;
        width: 22px;
        height: 22px;
        border-radius: 4px;
        cursor: pointer;
        font-size: 14px;
        line-height: 1;
        padding: 0;
      }
      #${OVERLAY_ROOT_ID} .pgdt-close:hover {
        border-color: #f0b45e;
        color: #f0b45e;
      }
      #${OVERLAY_ROOT_ID} .pgdt-chip {
        display: block;
        margin-top: 6px;
        padding: 6px 8px;
        border-radius: 5px;
        background: rgba(255, 255, 255, 0.92);
        color: #1e2024;
        font-size: 11px;
        line-height: 1.35;
        box-shadow: 0 1px 2px rgba(0, 0, 0, 0.12);
        word-break: break-all;
      }
      #${OVERLAY_ROOT_ID} .pgdt-chip strong {
        font-weight: 600;
      }
      #${OVERLAY_ROOT_ID} .pgdt-chip .pgdt-val {
        color: #b45309;
        font-weight: 600;
      }
      #${OVERLAY_ROOT_ID} .pgdt-chip.pgdt-id {
        font-weight: 700;
        color: #111;
      }
    `;

    const banner = document.createElement("div");
    banner.className = "pgdt-banner";
    const sourceChip = fields.sourceLabel
      ? '<div class="pgdt-chip"><strong>Source:</strong> <span class="pgdt-val">' +
        escapeOverlayText(fields.sourceLabel) +
        "</span></div>"
      : "";

    banner.innerHTML =
      '<div class="pgdt-banner-top">' +
      '<span class="pgdt-ad-label">Advertisement</span>' +
      '<button type="button" class="pgdt-close" title="Close" aria-label="Close">✕</button>' +
      "</div>" +
      '<div class="pgdt-chip pgdt-id">' +
      escapeOverlayText(fields.elementId) +
      "</div>" +
      sourceChip +
      '<div class="pgdt-chip"><strong>LineItem-ID:</strong> <span class="pgdt-val">' +
      escapeOverlayText(fmtField(fields.lineItemId)) +
      "</span></div>" +
      '<div class="pgdt-chip"><strong>Creative-ID:</strong> <span class="pgdt-val">' +
      escapeOverlayText(fmtField(fields.creativeId)) +
      "</span></div>" +
      '<div class="pgdt-chip"><strong>Query-ID:</strong> <span class="pgdt-val">' +
      escapeOverlayText(fmtField(fields.queryId)) +
      "</span></div>" +
      '<div class="pgdt-chip"><strong>AdUnit Path:</strong> <span class="pgdt-val">' +
      escapeOverlayText(fmtField(fields.adUnitPath)) +
      "</span></div>" +
      '<div class="pgdt-chip"><strong>Element-ID:</strong> <span class="pgdt-val">' +
      escapeOverlayText(fmtField(fields.elementId)) +
      "</span></div>";

    root.appendChild(style);
    root.appendChild(banner);
    document.documentElement.appendChild(root);

    banner.querySelector(".pgdt-close").addEventListener("click", function (ev) {
      ev.preventDefault();
      ev.stopPropagation();
      removeSlotOverlay();
    });

    function positionBanner() {
      const rect = el.getBoundingClientRect();
      const pad = 6;
      const bw = Math.max(rect.width, 240);
      const left = Math.min(Math.max(rect.left, 8), window.innerWidth - Math.min(bw, 420) - 8);
      let top = rect.top + pad;
      if (top < 8) top = 8;
      if (top + 220 > window.innerHeight) top = Math.max(8, window.innerHeight - 230);
      root.style.left = left + "px";
      root.style.top = top + "px";
    }

    positionBanner();
    const onScrollOrResize = function () {
      if (!document.getElementById(OVERLAY_ROOT_ID) || !document.contains(el)) {
        removeSlotOverlay();
        return;
      }
      positionBanner();
    };
    window.addEventListener("scroll", onScrollOrResize, true);
    window.addEventListener("resize", onScrollOrResize);

    overlayCleanup = function () {
      window.removeEventListener("scroll", onScrollOrResize, true);
      window.removeEventListener("resize", onScrollOrResize);
      const node = document.getElementById(OVERLAY_ROOT_ID);
      if (node) node.remove();
    };

    emit("page", "highlightSlotResult", {
      ok: true,
      elementId: String(elementId),
      fields: fields,
    });
    return true;
  }

  function escapeOverlayText(s) {
    return String(s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  window.addEventListener("message", function (event) {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || data.source !== "pgdt-devtools") return;

    if (data.type === "highlight-slot") {
      const payload = data.payload || {};
      const elementId = payload.elementId;
      if (!elementId) return;
      showSlotOverlay(elementId, payload.fields || {});
    } else if (data.type === "clear-slot-highlight") {
      removeSlotOverlay();
    }
  });
})();
