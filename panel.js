(function () {
  "use strict";

  // =====================================================================
  // 1. Connection to background worker
  // =====================================================================
  // MV3 service workers can go idle and drop ports. Content-script already
  // reconnects; the panel must too or late/lazy auctions after minutes of idle
  // never reach the UI.
  let port = null;
  let portConnectFailed = false;
  let panelReconnectTimer = null;
  let panelReconnectDelay = 500;
  const PANEL_MAX_RECONNECT_DELAY = 8000;
  let contentGoneTimer = null;

  let paused = false;
  let sessionStart = null;
  let autoScroll = true;
  let selectedSlot = null;
  let selectedAuction = null;
  const OVERALL_AUCTION_VIEW = "__overall__";
  let selectedInspectAuction = OVERALL_AUCTION_VIEW; // Auction Inspector: Overall or auction id
  let slotSubtab = "lifecycle";
  let auctionBidderSort = { key: "responsesReceived", dir: -1 };

  function clearPanelReconnectTimer() {
    if (panelReconnectTimer != null) {
      clearTimeout(panelReconnectTimer);
      panelReconnectTimer = null;
    }
  }

  function schedulePanelReconnect() {
    clearPanelReconnectTimer();
    panelReconnectTimer = setTimeout(() => {
      panelReconnectTimer = null;
      connectPanel();
    }, panelReconnectDelay);
    panelReconnectDelay = Math.min(panelReconnectDelay * 2, PANEL_MAX_RECONNECT_DELAY);
  }

  function connectPanel() {
    clearPanelReconnectTimer();
    try {
      if (port) {
        try {
          port.disconnect();
        } catch (e) {
          /* ignore */
        }
        port = null;
      }
      port = chrome.runtime.connect({ name: "pgdt-panel" });
      port.postMessage({ type: "init", tabId: chrome.devtools.inspectedWindow.tabId });
      panelReconnectDelay = 500;
      portConnectFailed = false;

      port.onMessage.addListener((msg) => {
        if (!msg) return;
        if (msg.type === "record") {
          if (paused) return;
          handleRecord(msg.record);
        } else if (msg.type === "content-disconnected") {
          // Content ports often drop briefly when the SW recycles — don't treat
          // that as a full page navigation. Only warn if it stays gone.
          if (contentGoneTimer) clearTimeout(contentGoneTimer);
          contentGoneTimer = setTimeout(() => {
            contentGoneTimer = null;
            setStatus("paused", "Page connection lost — reload the page to resume capture");
          }, 4000);
        } else if (msg.type === "content-connected") {
          if (contentGoneTimer) {
            clearTimeout(contentGoneTimer);
            contentGoneTimer = null;
          }
          setStatus("live", "Receiving events");
        }
      });

      port.onDisconnect.addListener(() => {
        try {
          void chrome.runtime.lastError;
        } catch (e) {
          /* ignore */
        }
        port = null;
        setStatus("paused", "Reconnecting to extension…");
        schedulePanelReconnect();
      });
    } catch (e) {
      port = null;
      portConnectFailed = true;
      schedulePanelReconnect();
    }
  }

  connectPanel();

  // Keep the MV3 service worker awake while the DevTools panel is open so
  // lazy auctions minutes later still flow through the port.
  setInterval(() => {
    if (!port) {
      connectPanel();
      return;
    }
    try {
      port.postMessage({ type: "ping" });
    } catch (e) {
      port = null;
      schedulePanelReconnect();
    }
  }, 20000);

  chrome.devtools.network.onNavigated.addListener(() => {
    resetStore();
    setStatus("live", "Waiting for events…");
    // Ensure we are attached after navigation (SW / content may have recycled).
    if (!port) connectPanel();
  });

  // =====================================================================
  // 2. Educational / lifecycle mapping
  // =====================================================================
  const EVENT_INFO = {
    requestBids: { why: "Publisher code called pbjs.requestBids() to start an auction cycle.", triggeredBy: "Publisher page code", next: "beforeRequestBids" },
    beforeRequestBids: { why: "Prebid is about to build bidder requests from the current ad units.", triggeredBy: "requestBids", next: "auctionInit" },
    auctionInit: { why: "A new auction object was created with a unique auctionId and timeout.", triggeredBy: "beforeRequestBids", next: "bidRequested (per bidder)" },
    bidRequested: { why: "Prebid finished building the request for one bidder and is about to call its adapter.", triggeredBy: "auctionInit", next: "beforeBidderHttp" },
    beforeBidderHttp: { why: "The bidder adapter is about to send its HTTP request to the bidder endpoint.", triggeredBy: "bidRequested", next: "bidResponse, noBid, or bidRejected" },
    bidAdjustment: { why: "Prebid applied a publisher-configured CPM adjustment to a raw bid.", triggeredBy: "bidResponse (internal)", next: "bidAccepted / bidResponse" },
    bidResponse: { why: "A bidder returned a bid and Prebid parsed it into a standard bid object.", triggeredBy: "Bidder HTTP response", next: "bidAccepted (if valid) or bidRejected" },
    bidAccepted: { why: "The bid passed validation (size, price, floors) and was accepted into the auction.", triggeredBy: "bidResponse", next: "auctionEnd (after all bidders finish)" },
    bidRejected: { why: "The bid failed validation — e.g. below a price floor or malformed.", triggeredBy: "bidResponse", next: "auctionEnd" },
    noBid: { why: "The bidder responded with no fill.", triggeredBy: "Bidder HTTP response", next: "auctionEnd" },
    bidderDone: { why: "A bidder adapter finished processing all of its bid requests for this auction.", triggeredBy: "Bidder HTTP response(s)", next: "auctionEnd" },
    bidderError: { why: "A bidder adapter threw or its request failed outright.", triggeredBy: "Bidder HTTP error", next: "auctionEnd" },
    auctionTimeout: { why: "The auction's configured timeout elapsed.", triggeredBy: "Auction timer", next: "bidTimeout (for outstanding bidders)" },
    bidTimeout: { why: "One or more bidders still had requests outstanding when the timeout fired.", triggeredBy: "auctionTimeout", next: "auctionEnd" },
    auctionEnd: { why: "All bidders responded or the timeout was hit, and Prebid selected the winning bid(s).", triggeredBy: "bidResponse / noBid / bidTimeout", next: "setTargeting (after publisher calls setTargetingForGPTAsync)" },
    setTargeting: { why: "Prebid applied hb_* key-values to the GPT slot so the ad server can consider the line item.", triggeredBy: "Publisher called pbjs.setTargetingForGPTAsync()", next: "GPT slotRequested (after pubads().refresh())" },
    bidWon: { why: "This bid was selected to render into its slot.", triggeredBy: "GPT/Prebid render pipeline", next: "adRenderSucceeded" },
    adRenderSucceeded: { why: "Prebid's renderer finished drawing the winning creative.", triggeredBy: "bidWon", next: "GPT slotRenderEnded" },
    adRenderFailed: { why: "Prebid's renderer failed to draw the winning creative.", triggeredBy: "bidWon", next: "—" },
    slotRequested: { why: "GPT sent the ad request to Google Ad Manager for this slot.", triggeredBy: "googletag.pubads().refresh()", next: "slotResponseReceived" },
    slotResponseReceived: { why: "GPT received the ad response for the slot from the ad server.", triggeredBy: "slotRequested", next: "slotRenderEnded" },
    slotRenderEnded: { why: "GPT finished rendering the creative into the slot (or determined it's empty).", triggeredBy: "slotResponseReceived", next: "slotOnload" },
    slotOnload: { why: "The creative iframe finished loading in the browser.", triggeredBy: "slotRenderEnded", next: "impressionViewable" },
    impressionViewable: { why: "The ad met the viewability threshold (typically ≥50% for 1s+).", triggeredBy: "slotOnload", next: "slotVisibilityChanged" },
    slotVisibilityChanged: { why: "The percentage of the slot visible in the viewport changed.", triggeredBy: "User scroll / viewport change", next: "(ongoing)" },
  };

  // Events where an SSP/bidder is meaningfully associated with the row.
  const SSP_EVENTS = new Set([
    "bidRequested",
    "beforeBidderHttp",
    "bidAdjustment",
    "bidResponse",
    "bidAccepted",
    "bidRejected",
    "noBid",
    "bidderDone",
    "bidderError",
    "bidWon",
    "adRenderSucceeded",
    "adRenderFailed",
  ]);

  // Early auction-setup events: enrich Slot / Auction ID / SSP from payload + nearby auctionInit.
  const EARLY_AUCTION_EVENTS = new Set(["auctionDebug", "requestBids", "beforeRequestBids"]);

  function formatSlotList(codes) {
    const list = [...new Set((codes || []).filter(Boolean).map(String))];
    if (!list.length) return "—";
    if (list.length === 1) return list[0];
    if (list.length === 2) return list.join(", ");
    return `${list[0]} +${list.length - 1}`;
  }

  /** Like formatSlotList but appends (GPT) / (Prebid) / (GPT + Prebid) on each id. */
  function formatLabeledSlotList(codes) {
    const list = [...new Set((codes || []).filter(Boolean).map(String))];
    if (!list.length) return "—";
    const labeled = list.map((c) => formatSlotLabel(c));
    if (labeled.length === 1) return labeled[0];
    if (labeled.length === 2) return labeled.join(", ");
    return `${labeled[0]} +${labeled.length - 1}`;
  }

  function collectSlotCodes(value, into, depth) {
    if (depth == null) depth = 0;
    if (value == null || depth > 6) return;
    if (typeof value === "string") return; // never treat arbitrary strings as slot ids
    if (Array.isArray(value)) {
      value.forEach((v) => {
        if (typeof v === "string" && v.length > 1 && v.length < 180) {
          // adUnitCodes string arrays only — caller passes those arrays explicitly via adUnitCodes
        }
        collectSlotCodes(v, into, depth + 1);
      });
      return;
    }
    if (typeof value !== "object") return;
    if (value.adUnitCode) into.add(String(value.adUnitCode));
    if (value.slotElementId) into.add(String(value.slotElementId));
    // AdUnit-like objects use .code; bidder requests use bidderCode / bidderRequestId.
    if (
      value.code &&
      !value.bidderCode &&
      !value.bidderRequestId &&
      (value.mediaTypes || value.sizes || Array.isArray(value.bids))
    ) {
      into.add(String(value.code));
    }
    if (Array.isArray(value.adUnitCodes)) {
      value.adUnitCodes.forEach((c) => {
        if (typeof c === "string" && c) into.add(c);
      });
    }
    if (Array.isArray(value.adUnits)) collectSlotCodes(value.adUnits, into, depth + 1);
    if (Array.isArray(value.bids)) {
      value.bids.forEach((b) => {
        if (b && b.adUnitCode) into.add(String(b.adUnitCode));
      });
    }
    if (value.arguments != null) collectSlotCodes(value.arguments, into, depth + 1);
    if (Array.isArray(value.args)) collectSlotCodes(value.args, into, depth + 1);
  }

  function collectBidderCodes(value, into, depth) {
    if (depth == null) depth = 0;
    if (value == null || depth > 6) return;
    if (Array.isArray(value)) {
      value.forEach((v) => collectBidderCodes(v, into, depth + 1));
      return;
    }
    if (typeof value !== "object") return;
    if (value.bidderCode) into.add(String(value.bidderCode));
    if (value.bidder) into.add(String(value.bidder));
    if (Array.isArray(value.bids)) {
      value.bids.forEach((b) => {
        if (!b) return;
        if (b.bidder) into.add(String(b.bidder));
        if (b.bidderCode) into.add(String(b.bidderCode));
      });
    }
    if (Array.isArray(value.adUnits)) collectBidderCodes(value.adUnits, into, depth + 1);
    if (value.arguments != null) collectBidderCodes(value.arguments, into, depth + 1);
    if (Array.isArray(value.args)) collectBidderCodes(value.args, into, depth + 1);
  }

  function readAuctionIdFromPayload(p) {
    if (p == null) return null;
    if (typeof p === "object" && !Array.isArray(p) && p.auctionId) return p.auctionId;
    if (Array.isArray(p)) {
      for (let i = 0; i < p.length; i++) {
        if (p[i] && p[i].auctionId) return p[i].auctionId;
      }
    }
    if (p && typeof p === "object") {
      if (Array.isArray(p.bids) && p.bids[0] && p.bids[0].auctionId) return p.bids[0].auctionId;
      if (Array.isArray(p.winningBids) && p.winningBids[0] && p.winningBids[0].auctionId) {
        return p.winningBids[0].auctionId;
      }
      if (Array.isArray(p.arguments)) {
        for (let i = 0; i < p.arguments.length; i++) {
          const a = p.arguments[i];
          if (a && typeof a === "object" && a.auctionId) return a.auctionId;
          if (typeof a === "string" && /^[0-9a-f-]{8,}$/i.test(a)) return a;
        }
      }
    }
    return null;
  }

  /** Strict slot codes from an auctionInit payload — never invent from unrelated nested fields. */
  function auctionInitCodes(rec) {
    const p = (rec && rec.payload) || {};
    const set = new Set();
    if (Array.isArray(p.adUnitCodes)) p.adUnitCodes.forEach((c) => c && set.add(String(c)));
    if (Array.isArray(p.adUnits)) p.adUnits.forEach((u) => u && u.code && set.add(String(u.code)));
    if (Array.isArray(p.bidderRequests)) {
      p.bidderRequests.forEach((br) => {
        (br.bids || []).forEach((b) => {
          if (b && b.adUnitCode) set.add(String(b.adUnitCode));
        });
      });
    }
    return set;
  }

  function setsOverlap(a, b) {
    for (const c of a) {
      if (b.has(c)) return true;
    }
    return false;
  }

  function overlapCount(a, b) {
    let n = 0;
    for (const c of a) {
      if (b.has(c)) n++;
    }
    return n;
  }

  /**
   * For early events missing auctionId, bind only to an auctionInit that
   * actually includes the same slot code(s). Prefer exact/tightest match,
   * then nearest in time — never the first unrelated auctionInit.
   */
  function inferNearbyAuctionId(index, slotCodes) {
    if (typeof index !== "number" || index < 0) return null;
    if (!slotCodes || !slotCodes.size) return null;

    const origin = rawEvents[index];
    if (!origin) return null;
    const originTs = origin.ts;
    const candidates = [];

    const forwardLimit = Math.min(rawEvents.length, index + 60);
    for (let i = index + 1; i < forwardLimit; i++) {
      const r = rawEvents[i];
      if (!r || r.eventName !== "auctionInit") continue;
      if (r.ts - originTs > 5000) break;
      const id = r.payload && r.payload.auctionId;
      if (!id) continue;
      const initCodes = auctionInitCodes(r);
      if (!initCodes.size) continue; // do not bind to auctions with unknown slots
      const overlap = overlapCount(slotCodes, initCodes);
      if (!overlap) continue;
      const exact = overlap === slotCodes.size && overlap === initCodes.size;
      const subset = overlap === slotCodes.size; // all early-event slots ⊆ auction
      candidates.push({
        id,
        dt: Math.abs(r.ts - originTs),
        overlap,
        exact,
        subset,
        initSize: initCodes.size,
      });
    }

    if (candidates.length) {
      candidates.sort((a, b) => {
        if (a.exact !== b.exact) return a.exact ? -1 : 1;
        if (a.subset !== b.subset) return a.subset ? -1 : 1;
        if (a.initSize !== b.initSize) return a.initSize - b.initSize;
        if (a.overlap !== b.overlap) return b.overlap - a.overlap;
        return a.dt - b.dt;
      });
      return candidates[0].id;
    }

    // Backward: only auctionInit with real slot overlap (e.g. late auctionDebug).
    for (let i = index - 1; i >= Math.max(0, index - 25); i--) {
      const r = rawEvents[i];
      if (!r || r.eventName !== "auctionInit" || !r.payload || !r.payload.auctionId) continue;
      if (originTs - r.ts > 5000) break;
      const initCodes = auctionInitCodes(r);
      if (!initCodes.size || !setsOverlap(slotCodes, initCodes)) continue;
      return r.payload.auctionId;
    }
    return null;
  }

  /** Explicit slot codes for filtering/display — event-specific, no cross-auction leakage. */
  function explicitSlotCodes(rec) {
    const p = rec.payload;
    const name = rec.eventName;
    const set = new Set();
    if (p == null) return set;

    if (name === "auctionInit") {
      return auctionInitCodes(rec);
    }
    if (name === "beforeRequestBids" && Array.isArray(p)) {
      p.forEach((u) => {
        if (u && u.code) set.add(String(u.code));
      });
      return set;
    }
    if (name === "requestBids" && p && typeof p === "object") {
      if (Array.isArray(p.adUnitCodes)) p.adUnitCodes.forEach((c) => c && set.add(String(c)));
      if (Array.isArray(p.adUnits)) p.adUnits.forEach((u) => u && u.code && set.add(String(u.code)));
      return set;
    }
    if (name === "setTargeting" && p && typeof p === "object" && !Array.isArray(p)) {
      Object.keys(p).forEach((k) => set.add(k));
      return set;
    }
    if (isGptEventName(name)) {
      if (p.slotElementId) set.add(String(p.slotElementId));
      if (p.adUnitCode) set.add(String(p.adUnitCode));
      return set;
    }

    // Generic Prebid bid-level events
    collectSlotCodes(p, set);
    return set;
  }

  function extractLiveMeta(rec, index) {
    const p = rec.payload;
    const name = rec.eventName;
    const slotCodes = explicitSlotCodes(rec);
    const bidderCodes = new Set();

    if (p != null) collectBidderCodes(p, bidderCodes);

    if (name === "beforeRequestBids" && Array.isArray(p)) {
      p.forEach((u) => {
        (u && u.bids ? u.bids : []).forEach((b) => {
          if (b && b.bidder) bidderCodes.add(String(b.bidder));
          if (b && b.bidderCode) bidderCodes.add(String(b.bidderCode));
        });
      });
    }

    if (name === "auctionDebug" && p && p.type && slotCodes.has(String(p.type))) {
      slotCodes.delete(String(p.type));
    }

    let auctionId = readAuctionIdFromPayload(p);
    if (!auctionId && EARLY_AUCTION_EVENTS.has(name)) {
      const idx = typeof index === "number" ? index : rawEvents.indexOf(rec);
      auctionId = inferNearbyAuctionId(idx, slotCodes);
    }

    const slot = formatLabeledSlotList(Array.from(slotCodes));
    const auction = auctionId ? String(auctionId) : "—";
    const auctionShort = auctionId ? String(auctionId).slice(0, 12) : "—";

    // SSP only on per-bidder events. requestBids / beforeRequestBids are too early —
    // publishers/modules can still add/remove bidders there, so a bidder list would mislead.
    let ssp = "—";
    if (SSP_EVENTS.has(name)) {
      if (bidderCodes.size) ssp = formatSlotList(Array.from(bidderCodes).sort());
      else {
        const single =
          (p && (p.bidderCode || p.bidder)) ||
          (p && Array.isArray(p.bids) && p.bids[0] && (p.bids[0].bidder || p.bids[0].bidderCode));
        if (single) ssp = String(single);
      }
    }

    return { slot, auction, auctionShort, ssp, auctionId, slotCodes, bidderCodes };
  }

  function stripHeavyFields(value, depth) {
    if (depth == null) depth = 0;
    if (value == null || typeof value !== "object" || depth > 5) return value;
    if (Array.isArray(value)) return value.map((v) => stripHeavyFields(v, depth + 1));
    const out = {};
    Object.keys(value).forEach((key) => {
      const v = value[key];
      if ((key === "ad" || key === "vastXml" || key === "native") && typeof v === "string" && v.length > 120) {
        out[key] = `[omitted ${v.length} chars — creative body]`;
      } else if (key === "renderer" && v && typeof v === "object") {
        out[key] = { url: v.url || undefined, render: v.render ? "[Function]" : undefined };
      } else {
        out[key] = stripHeavyFields(v, depth + 1);
      }
    });
    return out;
  }

  function summarizeBid(b) {
    if (!b || typeof b !== "object") return b;
    return stripHeavyFields({
      bidderCode: b.bidderCode || b.bidder,
      adUnitCode: b.adUnitCode,
      auctionId: b.auctionId,
      cpm: b.cpm,
      currency: b.currency,
      width: b.width,
      height: b.height,
      mediaType: b.mediaType,
      creativeId: b.creativeId || b.crid,
      dealId: b.dealId,
      timeToRespond: b.timeToRespond,
      adId: b.adId,
      requestId: b.requestId,
      bidId: b.bidId,
      statusMessage: b.statusMessage,
      rejectionReason: b.rejectionReason,
      meta: b.meta,
    });
  }

  /** Event-specific object for the expand panel — what the callback receives, trimmed for debugging. */
  function relevantEventPayload(rec) {
    const p = rec.payload;
    if (p == null) return null;
    const name = rec.eventName;

    switch (name) {
      case "auctionInit":
        return {
          auctionId: p.auctionId,
          timeout: p.timeout,
          timestamp: p.timestamp,
          auctionStart: p.auctionStart,
          adUnitCodes: p.adUnitCodes || (p.adUnits || []).map((u) => u && u.code).filter(Boolean),
          adUnits: (p.adUnits || []).map((u) => ({
            code: u.code,
            mediaTypes: u.mediaTypes,
            sizes: u.sizes,
            bids: (u.bids || []).map((b) => ({ bidder: b.bidder, params: b.params })),
          })),
          bidderRequests: (p.bidderRequests || []).map((br) => ({
            bidderCode: br.bidderCode,
            bidderRequestId: br.bidderRequestId,
            bids: (br.bids || []).map((b) => ({ adUnitCode: b.adUnitCode, bidId: b.bidId, sizes: b.sizes })),
          })),
        };
      case "bidRequested":
      case "beforeBidderHttp":
        return {
          auctionId: p.auctionId,
          bidderCode: p.bidderCode || p.bidder,
          bidderRequestId: p.bidderRequestId,
          auctionStart: p.auctionStart,
          start: p.start,
          timeout: p.timeout,
          src: p.src,
          bids: (p.bids || []).map((b) => ({
            bidId: b.bidId,
            bidder: b.bidder || b.bidderCode,
            adUnitCode: b.adUnitCode,
            mediaTypes: b.mediaTypes,
            sizes: b.sizes,
            params: b.params,
            bidRequestsCount: b.bidRequestsCount,
            bidderRequestsCount: b.bidderRequestsCount,
            bidderWinsCount: b.bidderWinsCount,
          })),
        };
      case "bidResponse":
      case "bidAccepted":
      case "bidRejected":
      case "bidWon":
      case "bidAdjustment":
        return summarizeBid(p);
      case "noBid":
        return {
          auctionId: p.auctionId,
          bidder: p.bidder || p.bidderCode,
          adUnitCode: p.adUnitCode,
          bidId: p.bidId,
          mediaTypes: p.mediaTypes,
        };
      case "bidderDone":
      case "bidderError":
        return {
          auctionId: p.auctionId,
          bidderCode: p.bidderCode || p.bidder,
          bidderRequestId: p.bidderRequestId,
          error: p.error,
        };
      case "bidTimeout": {
        const arr = Array.isArray(p) ? p : p.bids || (p.bidderCode || p.bidder ? [p] : []);
        return {
          timedOutBids: arr.map((b) => ({
            bidder: b.bidder || b.bidderCode,
            adUnitCode: b.adUnitCode,
            auctionId: b.auctionId,
            bidId: b.bidId,
          })),
        };
      }
      case "auctionEnd":
        return {
          auctionId: p.auctionId,
          timestamp: p.timestamp,
          auctionEnd: p.auctionEnd,
          adUnitCodes: p.adUnitCodes || (p.adUnits || []).map((u) => u && u.code).filter(Boolean),
          winningBids: (p.winningBids || []).map(summarizeBid),
          bidsReceived: (p.bidsReceived || []).map(summarizeBid),
        };
      case "setTargeting":
        return p;
      case "requestBids":
        return stripHeavyFields({
          adUnitCodes: p.adUnitCodes || (p.adUnits || []).map((u) => u && u.code).filter(Boolean),
          adUnits: (p.adUnits || []).map((u) => ({
            code: u.code,
            mediaTypes: u.mediaTypes,
            bids: (u.bids || []).map((b) => ({ bidder: b.bidder, params: b.params })),
          })),
          timeout: p.timeout,
          auctionId: p.auctionId,
          labels: p.labels,
          ortb2: p.ortb2,
        });
      case "beforeRequestBids": {
        const units = Array.isArray(p) ? p : p.adUnits || [];
        return {
          adUnitCodes: units.map((u) => u && u.code).filter(Boolean),
          adUnits: units.map((u) => ({
            code: u.code,
            mediaTypes: u.mediaTypes,
            sizes: u.sizes,
            bids: (u.bids || []).map((b) => ({ bidder: b.bidder, params: b.params })),
          })),
        };
      }
      case "slotRequested":
      case "slotResponseReceived":
      case "slotRenderEnded":
      case "slotOnload":
      case "impressionViewable":
      case "slotVisibilityChanged":
        return {
          slotElementId: p.slotElementId,
          adUnitPath: p.adUnitPath,
          isEmpty: p.isEmpty,
          size: p.size,
          creativeId: p.creativeId,
          lineItemId: p.lineItemId,
          // Publisher Console "Query ID" ≈ GPT responseIdentifier (not on getResponseInformation).
          queryId: p.responseIdentifier || p.queryId || null,
          responseIdentifier: p.responseIdentifier || null,
          advertiserId: p.advertiserId,
          campaignId: p.campaignId,
          sourceAgnosticCreativeId: p.sourceAgnosticCreativeId,
          sourceAgnosticLineItemId: p.sourceAgnosticLineItemId,
          isBackfill: p.isBackfill,
          companyIds: p.companyIds,
          inViewPercentage: p.inViewPercentage,
        };
      case "auctionDebug":
        return stripHeavyFields({
          type: p.type,
          arguments: p.arguments || p.args || p,
        });
      default:
        return stripHeavyFields(p);
    }
  }

  function shortDesc(rec, index) {
    const p = rec.payload || {};
    const meta = extractLiveMeta(rec, index);
    switch (rec.eventName) {
      case "auctionInit":
        return `Auction started (timeout ${p.timeout != null ? p.timeout + "ms" : "—"})`;
      case "bidRequested":
        return `Request built for ${meta.ssp !== "—" ? meta.ssp : "bidder"}`;
      case "beforeBidderHttp":
        return `HTTP about to fire for ${meta.ssp !== "—" ? meta.ssp : "bidder"}`;
      case "bidResponse":
        return `${meta.ssp !== "—" ? meta.ssp : "Bidder"} bid ${p.cpm != null ? "$" + fmt(p.cpm) : ""}`.trim();
      case "noBid":
        return `${meta.ssp !== "—" ? meta.ssp : "Bidder"} returned no bid`;
      case "bidTimeout":
        return "One or more bidders timed out";
      case "auctionEnd": {
        const w = (p.winningBids || [])[0];
        return w ? `Winner ${w.bidderCode} @ $${fmt(w.cpm)}` : "Auction ended — no winner";
      }
      case "setTargeting":
        return "hb_* targeting applied to GPT";
      case "slotRenderEnded":
        return p.isEmpty ? "GPT returned empty" : "Creative rendered by GPT";
      case "impressionViewable":
        return "Impression became viewable";
      case "pageSnapshot":
        return "Page library / config snapshot";
      case "auctionDebug":
        return p.type ? `Auction debug (${p.type})` : "Auction debug log";
      case "requestBids":
        return meta.slot !== "—" ? `requestBids for ${meta.slot}` : "Publisher called pbjs.requestBids()";
      case "beforeRequestBids":
        return meta.slot !== "—"
          ? `Preparing bid requests for ${meta.slot}`
          : "Prebid is about to build bidder requests";
      default:
        return EVENT_INFO[rec.eventName]?.why?.split(".")[0] || rec.eventName;
    }
  }

  function fmt(n) {
    if (n == null || isNaN(n)) return "—";
    return Number(n).toFixed(2);
  }
  function fmtInt(n) {
    return n == null || isNaN(n) ? "—" : String(Math.round(n));
  }
  function fmtTs(ts) {
    if (ts == null) return "—";
    const d = new Date(ts);
    return `${d.toLocaleTimeString([], { hour12: false })}.${String(ts % 1000).padStart(3, "0")}`;
  }
  function escapeHtml(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }

  // =====================================================================
  // 3. Store / correlation engine
  // =====================================================================
  let rawEvents = [];
  const MAX_RAW = 8000;
  let auctions = new Map();
  let slots = new Map();
  let bidders = new Map();
  let pageInfo = {
    prebidLoaded: false,
    prebidVersion: null,
    gptLoaded: false,
    adUnitCount: 0,
    adUnitCodes: [],
    gptSlotCount: 0,
    gptSlots: new Map(), // elementId -> { elementId, adUnitPath, hasPrebidTargeting }
    adapters: [],
    firstEventTs: null,
  };

  function resetStore() {
    rawEvents = [];
    auctions = new Map();
    slots = new Map();
    bidders = new Map();
    pageInfo = {
      prebidLoaded: false,
      prebidVersion: null,
      gptLoaded: false,
      adUnitCount: 0,
      adUnitCodes: [],
      gptSlotCount: 0,
      gptSlots: new Map(),
      adapters: [],
      firstEventTs: null,
    };
    sessionStart = null;
    lastRenderedIndex = 0;
    selectedAuction = null;
    selectedInspectAuction = OVERALL_AUCTION_VIEW;
    const live = document.getElementById("live-list");
    if (live) live.innerHTML = "";
    document.getElementById("event-count").textContent = "0 events";
    scheduleRender(true);
  }

  function getAuction(id) {
    if (id == null) id = "unknown";
    if (!auctions.has(id)) {
      auctions.set(id, {
        auctionId: id,
        startTs: null,
        endTs: null,
        timeout: null,
        adUnitCodes: [],
        winningBids: [],
        bidsReceived: [],
        bidderParticipation: new Map(), // bidder -> { invited, responded, responseTime, cpm, status }
        targetingTs: null,
      });
    }
    return auctions.get(id);
  }

  function getSlot(code) {
    if (!code) code = "unknown-slot";
    if (!slots.has(code)) {
      slots.set(code, {
        code,
        adUnitPath: null,
        auctionIds: new Set(),
        gpt: {
          requestTs: null,
          responseTs: null,
          renderTs: null,
          onloadTs: null,
          viewableTs: null,
          isEmpty: null,
          queryId: null,
        },
        events: [], // meaningful lifecycle source events for this slot
      });
    }
    return slots.get(code);
  }

  /** Observable Prebid adUnit.code presence (config and/or auction activity). */
  function isPrebidSlot(code) {
    if (!code || code === "unknown-slot") return false;
    if ((pageInfo.adUnitCodes || []).includes(code)) return true;
    for (const a of auctions.values()) {
      if ((a.adUnitCodes || []).includes(code)) return true;
      if ((a.winningBids || []).some((w) => w && w.adUnitCode === code)) return true;
      if ((a.bidsReceived || []).some((b) => b && b.adUnitCode === code)) return true;
    }
    const s = slots.get(code);
    if (s && Array.isArray(s.events) && s.events.some((e) => e && e.sourceType === "prebid")) return true;
    return false;
  }

  /** Observable GPT slotElementId presence (defineSlot / GPT events). */
  function isGptSlot(code) {
    if (!code || code === "unknown-slot") return false;
    if (pageInfo.gptSlots.has(code)) return true;
    const s = slots.get(code);
    if (!s) return false;
    const g = s.gpt || {};
    if (
      g.requestTs != null ||
      g.responseTs != null ||
      g.renderTs != null ||
      g.onloadTs != null ||
      g.viewableTs != null
    ) {
      return true;
    }
    return Array.isArray(s.events) && s.events.some((e) => e && e.sourceType === "gpt");
  }

  /** Short source tag for dropdowns / chips: "GPT", "Prebid", or "GPT + Prebid". */
  function slotSourceLabel(code) {
    const prebid = isPrebidSlot(code);
    const gpt = isGptSlot(code);
    if (prebid && gpt) return "GPT + Prebid";
    if (gpt) return "GPT";
    if (prebid) return "Prebid";
    return "Unknown";
  }

  /** Source first so native <select> truncation can't hide GPT/Prebid. */
  function formatSlotLabel(code) {
    if (!code) return "";
    return `[${slotSourceLabel(code)}] ${code}`;
  }

  function getBidder(code) {
    if (!code) code = "unknown";
    if (!bidders.has(code)) {
      bidders.set(code, {
        code,
        requestsSent: 0,
        responsesReceived: 0,
        accepted: 0,
        rejected: 0,
        noBids: 0,
        timeouts: 0,
        wins: 0,
        errors: 0,
        cpmSum: 0,
        cpmCount: 0,
        highestCpm: null,
        lowestCpm: null,
        respSum: 0,
        respCount: 0,
        fastestResp: null,
        slowestResp: null,
      });
    }
    return bidders.get(code);
  }

  function ensureParticipation(auctionId, bidderCode) {
    const a = getAuction(auctionId);
    if (!a.bidderParticipation.has(bidderCode)) {
      a.bidderParticipation.set(bidderCode, {
        bidder: bidderCode,
        invited: false,
        responded: false,
        responseTime: null,
        cpm: null,
        status: "Invited",
      });
    }
    return a.bidderParticipation.get(bidderCode);
  }

  function pushSlotEvent(code, rec) {
    if (!code) return;
    const s = getSlot(code);
    s.events.push(rec);
    if (rec.payload && rec.payload.auctionId) s.auctionIds.add(rec.payload.auctionId);
  }

  function handleRecord(rec) {
    const p = rec.payload || {};

    // Internal command ack — update status only, do not store as a console event.
    if (rec.sourceType === "page" && rec.eventName === "highlightSlotResult") {
      if (p && p.ok) setStatus("live", `Viewing slot ${p.elementId || ""} on page`);
      return;
    }

    if (sessionStart == null) sessionStart = rec.ts;
    if (pageInfo.firstEventTs == null) pageInfo.firstEventTs = rec.ts;
    rec.relTs = rec.ts - sessionStart;
    rawEvents.push(rec);
    if (rawEvents.length > MAX_RAW) rawEvents.shift();

    setStatus("live");

    if (rec.sourceType === "page" && rec.eventName === "pageSnapshot") {
      applySnapshot(p);
    } else if (rec.sourceType === "prebid") {
      markPrebidActive(p);
      handlePrebidEvent(rec, p);
    } else if (rec.sourceType === "gpt") {
      markGptActive();
      handleGptEvent(rec, p);
    }

    scheduleRender();
  }

  function markPrebidActive(p) {
    pageInfo.prebidLoaded = true;
    if (p && p.bidderCode && !pageInfo.adapters.includes(p.bidderCode)) {
      pageInfo.adapters = [...pageInfo.adapters, p.bidderCode].sort();
    }
  }

  function markGptActive() {
    pageInfo.gptLoaded = true;
  }

  function applySnapshot(p) {
    // Ignore child-frame empties if any still arrive (defensive).
    if (p.frame === "child" && !p.prebidLoaded && !p.gptLoaded) return;

    // Sticky: once a library is seen, never flip back to inactive from a later
    // empty poll (iframes / brief unload windows caused the Overview flicker).
    if (p.prebidLoaded) pageInfo.prebidLoaded = true;
    if (p.prebidVersion) pageInfo.prebidVersion = p.prebidVersion;
    if (pageInfo.prebidVersion) pageInfo.prebidLoaded = true;
    if (p.gptLoaded) pageInfo.gptLoaded = true;

    if (p.adUnitCount) pageInfo.adUnitCount = Math.max(pageInfo.adUnitCount || 0, p.adUnitCount);
    if (Array.isArray(p.adUnitCodes) && p.adUnitCodes.length) {
      const set = new Set([...(pageInfo.adUnitCodes || []), ...p.adUnitCodes]);
      pageInfo.adUnitCodes = Array.from(set);
      pageInfo.adUnitCount = Math.max(pageInfo.adUnitCount || 0, pageInfo.adUnitCodes.length);
    }
    if (p.gptSlotCount) pageInfo.gptSlotCount = Math.max(pageInfo.gptSlotCount || 0, p.gptSlotCount);

    if (Array.isArray(p.gptSlots)) {
      p.gptSlots.forEach((gs) => {
        if (!gs || !gs.elementId) return;
        const prev = pageInfo.gptSlots.get(gs.elementId) || {};
        pageInfo.gptSlots.set(gs.elementId, {
          elementId: gs.elementId,
          adUnitPath: gs.adUnitPath || prev.adUnitPath || null,
          // Sticky true once hb_* targeting is observed on the GPT slot.
          hasPrebidTargeting: !!(prev.hasPrebidTargeting || gs.hasPrebidTargeting),
        });
        // Late/lazy GPT defineSlot must appear in Slot Inspector even before events.
        const s = getSlot(gs.elementId);
        if (gs.adUnitPath) s.adUnitPath = gs.adUnitPath;
      });
      pageInfo.gptSlotCount = Math.max(pageInfo.gptSlotCount || 0, pageInfo.gptSlots.size);
    }

    if (Array.isArray(p.adapters)) {
      const set = new Set([...(pageInfo.adapters || []), ...p.adapters]);
      pageInfo.adapters = Array.from(set).sort();
    }
    (p.adUnitCodes || []).forEach((code) => getSlot(code));
  }

  function handlePrebidEvent(rec, p) {
    switch (rec.eventName) {
      case "auctionInit": {
        const a = getAuction(p.auctionId);
        a.startTs = rec.ts;
        a.timeout = p.timeout;
        a.adUnitCodes = p.adUnitCodes || (p.adUnits || []).map((u) => u.code).filter(Boolean);
        a.adUnitCodes.forEach((code) => {
          getSlot(code).auctionIds.add(p.auctionId);
          pushSlotEvent(code, rec);
          if (code && !pageInfo.adUnitCodes.includes(code)) {
            pageInfo.adUnitCodes = [...pageInfo.adUnitCodes, code];
            pageInfo.adUnitCount = Math.max(pageInfo.adUnitCount || 0, pageInfo.adUnitCodes.length);
          }
        });
        // Re-paint live rows so requestBids / beforeRequestBids / auctionDebug
        // can pick up this auctionId via nearby-event inference.
        lastRenderedIndex = 0;
        liveFilterSig = "";
        {
          const live = document.getElementById("live-list");
          if (live) live.innerHTML = "";
        }
        break;
      }
      case "bidRequested": {
        const bidderCode = p.bidderCode || p.bidder;
        getBidder(bidderCode).requestsSent++;
        const part = ensureParticipation(p.auctionId, bidderCode);
        part.invited = true;
        if (part.status === "Invited" || !part.status) part.status = "Invited";
        (p.bids || []).forEach((b) => {
          getSlot(b.adUnitCode).auctionIds.add(p.auctionId);
          pushSlotEvent(b.adUnitCode, rec);
        });
        if (!pageInfo.adapters.includes(bidderCode) && bidderCode) {
          pageInfo.adapters = [...pageInfo.adapters, bidderCode].sort();
        }
        break;
      }
      case "beforeBidderHttp": {
        (p.bids || [{ adUnitCode: p.adUnitCode }]).forEach((b) => {
          if (b && b.adUnitCode) pushSlotEvent(b.adUnitCode, rec);
        });
        break;
      }
      case "bidResponse": {
        const b = getBidder(p.bidderCode);
        b.responsesReceived++;
        if (typeof p.cpm === "number") {
          b.cpmSum += p.cpm;
          b.cpmCount++;
          b.highestCpm = b.highestCpm == null ? p.cpm : Math.max(b.highestCpm, p.cpm);
          b.lowestCpm = b.lowestCpm == null ? p.cpm : Math.min(b.lowestCpm, p.cpm);
        }
        if (typeof p.timeToRespond === "number") {
          b.respSum += p.timeToRespond;
          b.respCount++;
          b.fastestResp = b.fastestResp == null ? p.timeToRespond : Math.min(b.fastestResp, p.timeToRespond);
          b.slowestResp = b.slowestResp == null ? p.timeToRespond : Math.max(b.slowestResp, p.timeToRespond);
        }
        const part = ensureParticipation(p.auctionId, p.bidderCode);
        part.responded = true;
        part.responseTime = p.timeToRespond;
        part.cpm = p.cpm;
        if (part.status !== "Winner") part.status = "Lost";
        pushSlotEvent(p.adUnitCode, rec);
        break;
      }
      case "bidAccepted": {
        getBidder(p.bidderCode).accepted++;
        break;
      }
      case "bidRejected": {
        getBidder(p.bidderCode).rejected++;
        pushSlotEvent(p.adUnitCode, rec);
        break;
      }
      case "noBid": {
        const bidderCode = p.bidder || p.bidderCode;
        getBidder(bidderCode).noBids++;
        const part = ensureParticipation(p.auctionId, bidderCode);
        part.responded = true;
        part.status = "No Bid";
        pushSlotEvent(p.adUnitCode, rec);
        break;
      }
      case "bidTimeout": {
        const arr = Array.isArray(p) ? p : p.bids || (p.bidderCode ? [p] : []);
        arr.forEach((b) => {
          const code = b.bidder || b.bidderCode;
          getBidder(code).timeouts++;
          const part = ensureParticipation(b.auctionId || p.auctionId, code);
          if (part.status !== "Winner" && part.status !== "Lost" && part.status !== "No Bid") {
            part.status = "Timed Out";
          }
          if (b.adUnitCode) pushSlotEvent(b.adUnitCode, rec);
        });
        break;
      }
      case "bidderError": {
        getBidder(p.bidderCode || p.bidder).errors++;
        break;
      }
      case "auctionEnd": {
        const a = getAuction(p.auctionId);
        a.endTs = rec.ts;
        a.winningBids = p.winningBids || [];
        a.bidsReceived = p.bidsReceived || [];
        a.winningBids.forEach((w) => {
          getBidder(w.bidderCode).wins++;
          const part = ensureParticipation(p.auctionId, w.bidderCode);
          part.status = "Winner";
          part.cpm = w.cpm;
          part.responded = true;
          if (w.adUnitCode) pushSlotEvent(w.adUnitCode, rec);
        });
        (a.adUnitCodes || []).forEach((code) => {
          if (!a.winningBids.some((w) => w.adUnitCode === code)) pushSlotEvent(code, rec);
        });
        break;
      }
      case "setTargeting": {
        Object.keys(p || {}).forEach((code) => {
          pushSlotEvent(code, rec);
          const s = getSlot(code);
          s.auctionIds.forEach((aid) => {
            const a = getAuction(aid);
            if (!a.targetingTs) a.targetingTs = rec.ts;
          });
        });
        break;
      }
      case "bidWon":
      case "adRenderSucceeded":
      case "adRenderFailed":
        pushSlotEvent(p.adUnitCode, rec);
        break;
      default:
        break;
    }
  }

  function handleGptEvent(rec, p) {
    const code = p.slotElementId;
    if (!code) return;
    const s = getSlot(code);
    s.adUnitPath = p.adUnitPath || s.adUnitPath;
    // Observable GPT slot presence only — never invents a Prebid mapping.
    if (!pageInfo.gptSlots.has(code)) {
      pageInfo.gptSlots.set(code, {
        elementId: code,
        adUnitPath: p.adUnitPath || null,
        hasPrebidTargeting: false,
      });
    } else if (p.adUnitPath) {
      pageInfo.gptSlots.get(code).adUnitPath = p.adUnitPath;
    }
    pageInfo.gptSlotCount = Math.max(pageInfo.gptSlotCount || 0, pageInfo.gptSlots.size);
    pushSlotEvent(code, rec);
    switch (rec.eventName) {
      case "slotRequested":
        s.gpt.requestTs = rec.ts;
        break;
      case "slotResponseReceived":
        s.gpt.responseTs = rec.ts;
        break;
      case "slotRenderEnded":
        s.gpt.renderTs = rec.ts;
        s.gpt.isEmpty = !!p.isEmpty;
        if (p.responseIdentifier || p.queryId) {
          s.gpt.queryId = p.responseIdentifier || p.queryId;
        }
        break;
      case "slotOnload":
        s.gpt.onloadTs = rec.ts;
        break;
      case "impressionViewable":
        s.gpt.viewableTs = rec.ts;
        break;
      default:
        break;
    }
  }

  // =====================================================================
  // 4. Rendering scheduler
  // =====================================================================
  let renderQueued = false;
  let forceFull = false;
  function scheduleRender(full) {
    if (full) forceFull = true;
    if (renderQueued) return;
    renderQueued = true;
    requestAnimationFrame(() => {
      renderQueued = false;
      const doFull = forceFull;
      forceFull = false;
      document.getElementById("event-count").textContent = `${rawEvents.length} events`;
      const active = document.querySelector(".tab-btn.active")?.dataset.tab;
      if (active === "overview") renderOverview();
      if (active === "live") {
        refreshLiveFilters();
        if (doFull) {
          document.getElementById("live-list").innerHTML = "";
          lastRenderedIndex = 0;
        }
        appendLiveRows();
      }
      if (active === "slot") {
        renderSlotSelect();
        if (slotSubtab === "lifecycle") renderSlotLifecycle();
        else renderSlotAnalytics();
      }
      if (active === "auction") renderAuctionInspector();
    });
  }

  function switchToTab(tabId) {
    document.querySelectorAll(".tab-btn").forEach((b) => b.classList.remove("active"));
    document.querySelectorAll(".tab-panel").forEach((p) => p.classList.remove("active"));
    const btn = document.querySelector(`.tab-btn[data-tab="${tabId}"]`);
    const panel = document.getElementById("tab-" + tabId);
    if (btn) btn.classList.add("active");
    if (panel) panel.classList.add("active");
  }

  function openSlotInspector(slotCode, subtab) {
    if (!slotCode) return;
    selectedSlot = slotCode;
    if (selectedInspectAuction && selectedInspectAuction !== OVERALL_AUCTION_VIEW) {
      selectedAuction = selectedInspectAuction;
    }
    slotSubtab = subtab === "analytics" ? "analytics" : "lifecycle";
    document.querySelectorAll(".subtab-btn").forEach((b) => {
      b.classList.toggle("active", b.dataset.subtab === slotSubtab);
    });
    document.getElementById("slot-lifecycle").classList.toggle("active", slotSubtab === "lifecycle");
    document.getElementById("slot-analytics").classList.toggle("active", slotSubtab === "analytics");
    switchToTab("slot");
    scheduleRender(true);
  }

  function setStatus(state, label) {
    const dot = document.getElementById("status-dot");
    dot.className = "status-dot " + state;
    dot.title = label || (state === "live" ? "Receiving events" : "Paused");
  }

  // =====================================================================
  // 5. Page Overview
  // =====================================================================
  function countRenderedAndEmpty() {
    let rendered = 0;
    let empty = 0;
    slots.forEach((s) => {
      if (s.gpt.renderTs != null) {
        if (s.gpt.isEmpty) empty++;
        else rendered++;
      }
    });
    return { rendered, empty };
  }

  function collectPrebidAdUnitCodes() {
    const set = new Set(pageInfo.adUnitCodes || []);
    auctions.forEach((a) => (a.adUnitCodes || []).forEach((c) => c && set.add(c)));
    return Array.from(set).filter((c) => c && c !== "unknown-slot").sort();
  }

  function collectGptSlotIds() {
    const set = new Set();
    // GPT slots come only from googletag inspection or GPT events — never from Prebid-only codes.
    pageInfo.gptSlots.forEach((_, id) => {
      if (id && id !== "unknown-slot") set.add(id);
    });
    slots.forEach((s, code) => {
      if (!code || code === "unknown-slot") return;
      const g = s.gpt || {};
      if (g.requestTs != null || g.responseTs != null || g.renderTs != null || g.onloadTs != null || g.viewableTs != null) {
        set.add(code);
      }
    });
    return Array.from(set).sort();
  }

  function buildSlotMappingRows() {
    const prebidCodes = collectPrebidAdUnitCodes();
    const gptIds = collectGptSlotIds();
    const prebidSet = new Set(prebidCodes);
    const gptSet = new Set(gptIds);
    const rows = [];

    // Exact identifier match only — no heuristics.
    const matched = prebidCodes.filter((c) => gptSet.has(c));
    matched.forEach((id) => {
      const gptMeta = pageInfo.gptSlots.get(id);
      const associated = !!(gptMeta && gptMeta.hasPrebidTargeting);
      rows.push({
        prebid: id,
        gpt: id,
        status: "matched",
        note: associated
          ? "Exact identifier match. Associated with Prebid (hb_* targeting observed on GPT slot)."
          : "Exact identifier match",
      });
    });

    prebidCodes
      .filter((c) => !gptSet.has(c))
      .forEach((id) => {
        rows.push({
          prebid: id,
          gpt: null,
          status: "prebid-only",
          note: "May be intentionally mapped using custom publisher logic.",
        });
      });

    gptIds
      .filter((id) => !prebidSet.has(id))
      .forEach((id) => {
        const gptMeta = pageInfo.gptSlots.get(id);
        const associated = !!(gptMeta && gptMeta.hasPrebidTargeting);
        rows.push({
          prebid: null,
          gpt: id,
          status: "gpt-only",
          note: associated
            ? "May be intentionally mapped using custom publisher logic. Associated with Prebid (hb_* targeting observed — does not identify which ad unit)."
            : "May be intentionally mapped using custom publisher logic.",
        });
      });

    return rows;
  }

  function statusBadge(status) {
    if (status === "matched") return `<span class="map-badge matched">Matched</span>`;
    if (status === "prebid-only") return `<span class="map-badge prebid-only">Prebid Only</span>`;
    return `<span class="map-badge gpt-only">GPT Only</span>`;
  }

  function renderSlotMappingHtml() {
    const rows = buildSlotMappingRows();
    if (!rows.length) {
      return `<div class="hint">No Prebid ad units or GPT slots observed yet.</div>`;
    }
    return `
      <div class="info-banner">
        Slot matching is based only on exact identifier comparison. Publishers may use custom mapping between Prebid ad units and GPT slots. Therefore, unmatched entries are not necessarily configuration errors.
      </div>
      <table class="bidders mapping-table">
        <thead>
          <tr>
            <th>Prebid Ad Unit</th>
            <th>GPT Slot</th>
            <th>Status</th>
            <th>Note</th>
          </tr>
        </thead>
        <tbody>
          ${rows
            .map(
              (r) => `<tr>
              <td class="mono-cell">${r.prebid ? escapeHtml(r.prebid) : "—"}</td>
              <td class="mono-cell">${r.gpt ? escapeHtml(r.gpt) : "—"}</td>
              <td>${statusBadge(r.status)}</td>
              <td class="note-cell">${escapeHtml(r.note)}</td>
            </tr>`
            )
            .join("")}
        </tbody>
      </table>
    `;
  }

  function renderOverview() {
    const root = document.getElementById("overview-root");
    const { rendered, empty } = countRenderedAndEmpty();
    const adapters = pageInfo.adapters.length
      ? pageInfo.adapters
      : Array.from(bidders.keys()).sort();

    const pill = (ok, label) =>
      `<span class="pill ${ok ? "ok" : "bad"}">${ok ? "●" : "○"} ${escapeHtml(label)}</span>`;

    root.innerHTML = `
      <div class="ov-section">
        <h2>Library Detection</h2>
        <div class="summary-card">
          <div>
            <div class="stat-label">Prebid.js</div>
            <div class="stat-value">${pageInfo.prebidLoaded ? pill(true, "Loaded") : pill(false, "Not detected")}</div>
          </div>
          <div>
            <div class="stat-label">Prebid Version</div>
            <div class="stat-value">${escapeHtml(pageInfo.prebidVersion || "—")}</div>
          </div>
          <div>
            <div class="stat-label">GPT</div>
            <div class="stat-value">${pageInfo.gptLoaded ? pill(true, "Loaded") : pill(false, "Not ready")}</div>
          </div>
        </div>
      </div>

      <div class="ov-section">
        <h2>Page Summary</h2>
        <div class="summary-card">
          <div><div class="stat-label">Total GPT Slots</div><div class="stat-value">${fmtInt(pageInfo.gptSlotCount || pageInfo.gptSlots.size)}</div></div>
          <div><div class="stat-label">Total Prebid Ad Units</div><div class="stat-value">${fmtInt(pageInfo.adUnitCount || pageInfo.adUnitCodes.length)}</div></div>
          <div><div class="stat-label">Total Auctions</div><div class="stat-value">${fmtInt(auctions.size)}</div></div>
          <div><div class="stat-label">Total Rendered Slots</div><div class="stat-value">${fmtInt(rendered)}</div></div>
          <div><div class="stat-label">Empty Slots</div><div class="stat-value ${empty ? "metric-bad" : ""}">${fmtInt(empty)}</div></div>
        </div>
      </div>

      <div class="ov-section">
        <h2>Adapters Detected</h2>
        <div class="chip-cloud">
          ${
            adapters.length
              ? adapters.map((a) => `<span class="chip">${escapeHtml(a)}</span>`).join("")
              : `<span class="hint">No bidder adapters detected yet.</span>`
          }
        </div>
      </div>

      <div class="ov-section">
        <h2>Slot Mapping</h2>
        ${renderSlotMappingHtml()}
      </div>
    `;
  }

  // =====================================================================
  // 6. Live Event Console (raw — no interpretation)
  // =====================================================================
  let lastRenderedIndex = 0;
  let liveFilterSig = "";

  function refreshLiveFilters() {
    const eventSel = document.getElementById("live-event-filter");
    const slotSel = document.getElementById("live-slot-filter");
    const bidderSel = document.getElementById("live-bidder-filter");
    const prevE = eventSel.value;
    const prevS = slotSel.value;
    const prevB = bidderSel.value;

    const events = new Set();
    const slotCodes = new Set();
    const bidderCodes = new Set();
    rawEvents.forEach((rec, idx) => {
      if (rec.sourceType === "page") return;
      events.add(rec.eventName);
      const meta = extractLiveMeta(rec, idx);
      const p = rec.payload || {};
      if (meta.slotCodes && meta.slotCodes.size) {
        meta.slotCodes.forEach((c) => slotCodes.add(c));
      } else if (meta.slot && meta.slot !== "—") {
        meta.slot.split(",").forEach((s) => {
          const t = s.replace(/\s*\+\d+$/, "").trim();
          if (t && t !== "—") slotCodes.add(t);
        });
      }
      if (Array.isArray(p.adUnitCodes)) p.adUnitCodes.forEach((c) => c && slotCodes.add(c));
      if (Array.isArray(p.bids)) p.bids.forEach((b) => b && b.adUnitCode && slotCodes.add(b.adUnitCode));
      if (Array.isArray(p)) p.forEach((u) => u && u.code && slotCodes.add(u.code));
      if (p.adUnitCode) slotCodes.add(p.adUnitCode);
      if (p.slotElementId) slotCodes.add(p.slotElementId);
      if (meta.bidderCodes && meta.bidderCodes.size) meta.bidderCodes.forEach((b) => bidderCodes.add(b));
      if (meta.ssp && meta.ssp !== "—") {
        meta.ssp.split(",").forEach((s) => {
          const t = s.replace(/\s*\+\d+$/, "").trim();
          if (t && t !== "—") bidderCodes.add(t);
        });
      }
      if (p.bidderCode) bidderCodes.add(p.bidderCode);
      if (p.bidder) bidderCodes.add(p.bidder);
    });
    slots.forEach((_, code) => slotCodes.add(code));
    bidders.forEach((_, code) => bidderCodes.add(code));

    fillSelect(eventSel, Array.from(events).sort(), "All events", prevE);
    fillSlotSelect(slotSel, Array.from(slotCodes).sort(), "All slots", prevS);
    fillSelect(bidderSel, Array.from(bidderCodes).sort(), "All bidders", prevB);
  }

  function fillSelect(sel, values, allLabel, prev) {
    sel.innerHTML =
      `<option value="">${allLabel}</option>` +
      values.map((v) => `<option value="${escapeHtml(v)}">${escapeHtml(v)}</option>`).join("");
    if (prev && values.includes(prev)) sel.value = prev;
  }

  function fillSlotSelect(sel, values, allLabel, prev) {
    sel.innerHTML =
      `<option value="">${allLabel}</option>` +
      values
        .map((v) => `<option value="${escapeHtml(v)}">${escapeHtml(formatSlotLabel(v))}</option>`)
        .join("");
    if (prev && values.includes(prev)) sel.value = prev;
  }

  function livePasses(rec, index) {
    if (rec.sourceType === "page") return false;
    const text = document.getElementById("live-filter").value.trim().toLowerCase();
    const ev = document.getElementById("live-event-filter").value;
    const slotFilter = document.getElementById("live-slot-filter").value;
    const bidderFilter = document.getElementById("live-bidder-filter").value;
    const meta = extractLiveMeta(rec, index);
    const p = rec.payload || {};

    if (ev && rec.eventName !== ev) return false;
    if (slotFilter) {
      // Strict: event must explicitly reference this slot id — no fuzzy / inferred match.
      if (!meta.slotCodes || !meta.slotCodes.has(slotFilter)) return false;
    }
    if (bidderFilter) {
      const bidders = meta.bidderCodes ? Array.from(meta.bidderCodes) : [];
      if (meta.ssp && meta.ssp !== "—") {
        meta.ssp.split(",").forEach((s) => {
          const t = s.replace(/\s*\+\d+$/, "").trim();
          if (t) bidders.push(t);
        });
      }
      if (!bidders.includes(bidderFilter) && meta.ssp !== bidderFilter) return false;
    }
    if (text) {
      const hay = [rec.eventName, rec.sourceType, meta.auction, meta.slot, meta.ssp, shortDesc(rec, index)]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();
      if (!hay.includes(text)) return false;
    }
    return true;
  }

  function appendLiveRows() {
    const list = document.getElementById("live-list");
    const sig = [
      document.getElementById("live-filter").value,
      document.getElementById("live-event-filter").value,
      document.getElementById("live-slot-filter").value,
      document.getElementById("live-bidder-filter").value,
    ].join("|");

    if (sig !== liveFilterSig) {
      list.innerHTML = "";
      lastRenderedIndex = 0;
      liveFilterSig = sig;
    }

    const frag = document.createDocumentFragment();
    for (let i = lastRenderedIndex; i < rawEvents.length; i++) {
      const rec = rawEvents[i];
      if (!livePasses(rec, i)) continue;
      frag.appendChild(buildEventRow(rec, i));
    }
    lastRenderedIndex = rawEvents.length;
    list.appendChild(frag);
    if (autoScroll) list.scrollTop = list.scrollHeight;
  }

  function buildEventRow(rec, index) {
    const wrap = document.createElement("div");
    const meta = extractLiveMeta(rec, index);
    const relevant = relevantEventPayload(rec);

    const row = document.createElement("div");
    row.className = "event-row live-row";
    row.innerHTML = `
      <span class="t-abs">${fmtTs(rec.ts)}</span>
      <span class="src-dot ${rec.sourceType}"></span>
      <span class="name ${rec.sourceType}">${escapeHtml(rec.eventName)}</span>
      <span class="meta-col" title="Slot (GPT / Prebid)">${escapeHtml(meta.slot)}</span>
      <span class="meta-col" title="Auction ID">${escapeHtml(meta.auctionShort)}</span>
      <span class="meta-col" title="SSP">${escapeHtml(meta.ssp)}</span>
      <span class="desc">${escapeHtml(shortDesc(rec))}</span>
    `;

    const detail = document.createElement("div");
    detail.className = "event-detail";
    detail.style.display = "none";
    detail.innerHTML = `
      <div class="payload-label">Event callback object · ${escapeHtml(rec.eventName)}</div>
      <pre class="payload">${escapeHtml(JSON.stringify(relevant, null, 2))}</pre>
    `;

    row.addEventListener("click", () => {
      detail.style.display = detail.style.display === "none" ? "block" : "none";
    });

    wrap.appendChild(row);
    wrap.appendChild(detail);
    return wrap;
  }

  // =====================================================================
  // 7. Bidder Intelligence (rendered inside Auction Inspector → Overall)
  // =====================================================================
  let bidderSort = { key: "responsesReceived", dir: -1 };
  function renderBidders(container) {
    const wrap = container || document.getElementById("bidders-table-wrap");
    if (!wrap) return;
    const rows = Array.from(bidders.values());
    if (!rows.length) {
      wrap.innerHTML = `<div class="empty-state">No bidder activity yet. Trigger an auction on the page to see stats here.</div>`;
      return;
    }
    rows.forEach((b) => {
      b.avgCpm = b.cpmCount ? b.cpmSum / b.cpmCount : null;
      b.avgResp = b.respCount ? b.respSum / b.respCount : null;
      b.winRate = b.responsesReceived ? (b.wins / b.responsesReceived) * 100 : null;
    });
    rows.sort((a, b) => {
      const av = a[bidderSort.key] ?? -Infinity;
      const bv = b[bidderSort.key] ?? -Infinity;
      return av < bv ? -1 * bidderSort.dir : av > bv ? 1 * bidderSort.dir : 0;
    });

    const cols = [
      ["code", "Bidder Name"],
      ["requestsSent", "Requests Sent"],
      ["responsesReceived", "Responses Received"],
      ["noBids", "No Bid Count"],
      ["timeouts", "Timeout Count"],
      ["avgResp", "Avg Response Time"],
      ["avgCpm", "Average CPM"],
      ["highestCpm", "Highest CPM"],
      ["wins", "Total Wins"],
      ["winRate", "Win Rate"],
      ["rejected", "Rejected"],
      ["errors", "Errors"],
      ["lowestCpm", "Lowest CPM"],
      ["fastestResp", "Fastest (ms)"],
      ["slowestResp", "Slowest (ms)"],
    ];

    const thead = `<thead><tr>${cols
      .map(([key, label]) => `<th data-key="${key}">${label}${bidderSort.key === key ? (bidderSort.dir === 1 ? " ▲" : " ▼") : ""}</th>`)
      .join("")}</tr></thead>`;

    const tbody = `<tbody>${rows
      .map(
        (b) => `<tr>
        <td class="bidder-name">${escapeHtml(b.code)}</td>
        <td>${fmtInt(b.requestsSent)}</td>
        <td>${fmtInt(b.responsesReceived)}</td>
        <td class="${b.noBids ? "metric-bad" : ""}">${fmtInt(b.noBids)}</td>
        <td class="${b.timeouts ? "metric-bad" : ""}">${fmtInt(b.timeouts)}</td>
        <td>${b.avgResp != null ? fmtInt(b.avgResp) + "ms" : "—"}</td>
        <td>${b.avgCpm != null ? "$" + fmt(b.avgCpm) : "—"}</td>
        <td>${b.highestCpm != null ? "$" + fmt(b.highestCpm) : "—"}</td>
        <td class="${b.wins ? "metric-good" : ""}">${fmtInt(b.wins)}</td>
        <td>${b.winRate != null ? fmt(b.winRate) + "%" : "—"}</td>
        <td class="${b.rejected ? "metric-bad" : ""}">${fmtInt(b.rejected)}</td>
        <td class="${b.errors ? "metric-bad" : ""}">${fmtInt(b.errors)}</td>
        <td>${b.lowestCpm != null ? "$" + fmt(b.lowestCpm) : "—"}</td>
        <td>${fmtInt(b.fastestResp)}</td>
        <td>${fmtInt(b.slowestResp)}</td>
      </tr>`
      )
      .join("")}</tbody>`;

    wrap.innerHTML = `<table class="bidders">${thead}${tbody}</table>`;
    wrap.querySelectorAll("th").forEach((th) => {
      th.addEventListener("click", () => {
        const key = th.dataset.key;
        if (bidderSort.key === key) bidderSort.dir *= -1;
        else bidderSort = { key, dir: -1 };
        renderBidders(wrap);
      });
    });
  }

  // =====================================================================
  // 8. Slot Inspector
  // =====================================================================
  function syncViewSlotButton() {
    const btn = document.getElementById("view-slot-btn");
    if (!btn) return;
    btn.disabled = !selectedSlot;
  }

  function getGamFieldsForSlot(slotCode) {
    const s = slots.get(slotCode);
    const gptMeta = pageInfo.gptSlots.get(slotCode);
    const fields = {
      elementId: slotCode,
      adUnitPath: (s && s.adUnitPath) || (gptMeta && gptMeta.adUnitPath) || null,
      lineItemId: null,
      creativeId: null,
      queryId: (s && s.gpt && s.gpt.queryId) || null,
      sourceLabel: slotSourceLabel(slotCode),
    };
    if (!s || !Array.isArray(s.events)) return fields;

    for (let i = s.events.length - 1; i >= 0; i--) {
      const ev = s.events[i];
      if (!ev || ev.sourceType !== "gpt" || ev.eventName !== "slotRenderEnded") continue;
      const p = ev.payload || {};
      if (p.lineItemId != null) fields.lineItemId = p.lineItemId;
      if (p.creativeId != null) fields.creativeId = p.creativeId;
      if (p.responseIdentifier || p.queryId) fields.queryId = p.responseIdentifier || p.queryId;
      if (p.adUnitPath) fields.adUnitPath = p.adUnitPath;
      break;
    }
    return fields;
  }

  function viewSelectedSlotOnPage() {
    const code = selectedSlot || document.getElementById("slot-select").value;
    if (!code) return;
    if (!port) connectPanel();
    if (!port) {
      setStatus("paused", "Extension connection lost — reconnecting…");
      return;
    }
    try {
      port.postMessage({
        type: "cmd",
        cmd: "highlight-slot",
        payload: {
          elementId: code,
          fields: getGamFieldsForSlot(code),
        },
      });
      setStatus("live", `Highlighting slot ${code} on page…`);
    } catch (e) {
      setStatus("paused", "Could not send highlight command");
    }
  }

  function renderSlotSelect() {
    const sel = document.getElementById("slot-select");
    const prev = selectedSlot || sel.value;
    const codes = Array.from(slots.keys()).filter((c) => c !== "unknown-slot").sort();
    if (!codes.length) {
      sel.innerHTML = `<option value="">No slots detected yet…</option>`;
      selectedSlot = null;
      syncViewSlotButton();
      return;
    }
    sel.innerHTML = codes
      .map((c) => `<option value="${escapeHtml(c)}">${escapeHtml(formatSlotLabel(c))}</option>`)
      .join("");
    if (prev && codes.includes(prev)) sel.value = prev;
    selectedSlot = sel.value;
    syncViewSlotButton();
  }

  function orderedAuctionIdsForSlot(slotCode) {
    const s = slots.get(slotCode);
    if (!s) return [];
    return Array.from(s.auctionIds).sort((a, b) => {
      const aa = auctions.get(a);
      const bb = auctions.get(b);
      const ta = (aa && aa.startTs) || 0;
      const tb = (bb && bb.startTs) || 0;
      return ta - tb;
    });
  }

  function renderAuctionSelectForSlot(slotCode) {
    const sel = document.getElementById("auction-select");
    const ids = orderedAuctionIdsForSlot(slotCode);
    const prev = selectedAuction || sel.value;
    if (!ids.length) {
      sel.innerHTML = `<option value="">No auctions for this slot…</option>`;
      selectedAuction = null;
      return;
    }
    sel.innerHTML = ids
      .map((id, idx) => {
        const a = auctions.get(id);
        const w = a && a.winningBids && a.winningBids.find((x) => x.adUnitCode === slotCode);
        const n = idx + 1;
        const state = w
          ? `won by ${w.bidderCode}`
          : a && a.endTs
            ? "ended"
            : "in progress";
        const label = `#${n}/${ids.length} · ${String(id).slice(0, 12)} — ${state}`;
        return `<option value="${escapeHtml(id)}">${escapeHtml(label)}</option>`;
      })
      .join("");
    if (prev && ids.includes(prev)) sel.value = prev;
    else sel.value = ids[ids.length - 1];
    selectedAuction = sel.value;
  }

  function eventAuctionId(rec) {
    const p = rec.payload || {};
    if (p.auctionId) return p.auctionId;
    if (Array.isArray(p.bids) && p.bids[0] && p.bids[0].auctionId) return p.bids[0].auctionId;
    if (Array.isArray(p) && p[0] && p[0].auctionId) return p[0].auctionId;
    if (Array.isArray(p.winningBids) && p.winningBids[0] && p.winningBids[0].auctionId) {
      return p.winningBids[0].auctionId;
    }
    return null;
  }

  function isGptEventName(name) {
    return (
      name === "slotRequested" ||
      name === "slotResponseReceived" ||
      name === "slotRenderEnded" ||
      name === "slotOnload" ||
      name === "impressionViewable" ||
      name === "slotVisibilityChanged"
    );
  }

  /** GPT / setTargeting have no auctionId — attach by time window between this auction and the next. */
  function eventsInAuctionWindow(slotEvents, auctionId, nextAuctionId) {
    const a = auctions.get(auctionId);
    const next = nextAuctionId ? auctions.get(nextAuctionId) : null;
    const start = (a && a.startTs) || 0;
    const endBound = (next && next.startTs) || Number.POSITIVE_INFINITY;
    return slotEvents.filter((rec) => {
      const aid = eventAuctionId(rec);
      if (aid != null) return String(aid) === String(auctionId);
      if (rec.eventName === "setTargeting" || isGptEventName(rec.eventName)) {
        return rec.ts >= start && rec.ts < endBound;
      }
      return false;
    });
  }

  function stepPayload(rec) {
    if (!rec) return null;
    return relevantEventPayload(rec);
  }

  function makeStep(opts) {
    return {
      title: opts.title,
      human: opts.human,
      tech: opts.tech,
      status: opts.status || "success",
      ts: opts.ts != null ? opts.ts : null,
      context: opts.context || null,
      payload: opts.payload != null ? opts.payload : null,
      payloadLabel: opts.payloadLabel || null,
    };
  }

  function buildPrologueSteps(code) {
    const s = slots.get(code);
    const steps = [];
    if (pageInfo.firstEventTs || pageInfo.prebidLoaded || pageInfo.gptLoaded) {
      steps.push(
        makeStep({
          title: "Website Loaded",
          human:
            "The publisher page finished loading enough for the debugger to start listening. Nothing has been auctioned yet — this is just the page becoming ready.",
          tech: "document load / extension inject at document_start",
          status: "success",
          ts: pageInfo.firstEventTs || sessionStart,
          context: "Session capture begins here",
        })
      );
    }
    if (pageInfo.prebidLoaded) {
      steps.push(
        makeStep({
          title: "Prebid Library Loaded",
          human:
            "Prebid.js is available on the page as a global (usually window.pbjs). From this point the publisher can call requestBids(), setConfig(), and register ad units.",
          tech: `pbjs.onEvent / pbjs.version${pageInfo.prebidVersion ? " = " + pageInfo.prebidVersion : ""}`,
          status: "success",
          ts: null,
          context: pageInfo.prebidVersion ? `Detected version ${pageInfo.prebidVersion}` : null,
        })
      );
    }
    if (pageInfo.gptLoaded) {
      steps.push(
        makeStep({
          title: "GPT Library Loaded",
          human:
            "Google Publisher Tag (googletag) is present. The page can define slots, enable services, and later call refresh() to request creatives from Google Ad Manager.",
          tech: "window.googletag / googletag.cmd",
          status: "success",
          ts: null,
        })
      );
    }
    if (pageInfo.adUnitCount) {
      steps.push(
        makeStep({
          title: "Prebid Ad Units Registered",
          human:
            "One or more Prebid ad units were detected. Each ad unit describes a slot code, media types/sizes, and which bidder adapters should compete.",
          tech: "pbjs.adUnits / pbjs.addAdUnits()",
          status: "success",
          ts: null,
          context: `${pageInfo.adUnitCount} ad unit(s) observed`,
        })
      );
    }
    steps.push(
      makeStep({
        title: "Slot Identified",
        human: `This inspector is focused on slot "${code}" (${slotSourceLabel(
          code
        )}). In a standard setup the Prebid adUnit.code matches the GPT slotElementId so both libraries talk about the same DOM container.`,
        tech: "adUnitCode ≡ slotElementId (when publishers use the common pattern)",
        status: "success",
        ts: null,
        context: s && s.adUnitPath ? `GPT ad unit path: ${s.adUnitPath}` : `Slot code: ${code}`,
      })
    );
    return steps;
  }

  function buildAuctionLifecycleSteps(code, auctionId, auctionIndex, totalAuctions, nextAuctionId) {
    const s = slots.get(code);
    const a = auctions.get(auctionId);
    const events = eventsInAuctionWindow(s.events || [], auctionId, nextAuctionId);
    const byName = (name) => events.filter((e) => e.eventName === name);
    const steps = [];
    const duration = a && a.endTs && a.startTs ? a.endTs - a.startTs : null;

    const init = byName("auctionInit")[0];
    if (init || (a && a.startTs)) {
      const rec = init || null;
      const p = (rec && rec.payload) || {};
      steps.push(
        makeStep({
          title: "Auction Started",
          human:
            `Prebid created a new auction that includes this slot. Every competing SSP will be asked to bid before the configured timeout. Think of this as opening a timed bidding round for "${code}".`,
          tech: "pbjs event: auctionInit (triggered after requestBids → beforeRequestBids)",
          status: "success",
          ts: (rec && rec.ts) || (a && a.startTs),
          context: [
            `Auction ID: ${auctionId}`,
            `Timeout: ${p.timeout != null ? p.timeout + "ms" : a && a.timeout != null ? a.timeout + "ms" : "—"}`,
            totalAuctions > 1 ? `Auction ${auctionIndex + 1} of ${totalAuctions} for this slot` : null,
          ]
            .filter(Boolean)
            .join(" · "),
          payload: rec ? stepPayload(rec) : { auctionId, timeout: a && a.timeout, adUnitCodes: a && a.adUnitCodes },
          payloadLabel: "auctionInit callback object",
        })
      );
    }

    const bidReqs = byName("bidRequested");
    const httpReqs = byName("beforeBidderHttp");
    if (bidReqs.length || httpReqs.length) {
      const src = bidReqs.length ? bidReqs : httpReqs;
      const bidderSet = new Set(
        src.map((r) => r.payload?.bidderCode || r.payload?.bidder).filter(Boolean)
      );
      const slotBids = [];
      src.forEach((r) => {
        (r.payload?.bids || []).forEach((b) => {
          if (b && b.adUnitCode === code) slotBids.push(b);
        });
      });
      steps.push(
        makeStep({
          title: "Bid Requests Prepared & Sent",
          human:
            `Prebid finished building bidder requests for this auction and the adapters are about to (or already did) send HTTP calls to each SSP. ${bidderSet.size} bidder(s) were invited to compete for this slot: ${Array.from(bidderSet).join(", ") || "—"}.`,
          tech: "pbjs events: bidRequested → beforeBidderHttp (per bidder adapter)",
          status: "success",
          ts: src[0].ts,
          context: `${bidderSet.size} SSP(s) · ${slotBids.length || "?"} bid request(s) touching this slot`,
          payload: {
            auctionId,
            bidders: Array.from(bidderSet),
            requests: src.map((r) => stepPayload(r)),
          },
          payloadLabel: "bidRequested / beforeBidderHttp objects",
        })
      );
    }

    const responses = byName("bidResponse").filter((r) => !r.payload?.adUnitCode || r.payload.adUnitCode === code);
    const accepted = byName("bidAccepted").filter((r) => !r.payload?.adUnitCode || r.payload.adUnitCode === code);
    const rejected = byName("bidRejected").filter((r) => !r.payload?.adUnitCode || r.payload.adUnitCode === code);
    const noBids = byName("noBid").filter((r) => !r.payload?.adUnitCode || r.payload.adUnitCode === code);

    if (responses.length || accepted.length) {
      const list = responses.length ? responses : accepted;
      const summary = list
        .map((r) => {
          const p = r.payload || {};
          const b = p.bidderCode || p.bidder || "?";
          const cpm = p.cpm != null ? `$${fmt(p.cpm)}` : "no cpm";
          const rt = p.timeToRespond != null ? `${p.timeToRespond}ms` : "?ms";
          return `${b} (${cpm}, ${rt})`;
        })
        .join("; ");
      steps.push(
        makeStep({
          title: "Bid Responses Received",
          human:
            `One or more SSPs returned a bid for this slot. Prebid parses each response into a standard bid object (CPM, size, creative id, etc.) and keeps it for winner selection at auction end. Received: ${summary || list.length + " response(s)"}.`,
          tech: "pbjs event: bidResponse (then optionally bidAccepted after validation)",
          status: "success",
          ts: list[0].ts,
          context: `${list.length} response(s) for this slot`,
          payload: list.map((r) => stepPayload(r)),
          payloadLabel: "bidResponse object(s)",
        })
      );
    }

    if (noBids.length) {
      const names = [...new Set(noBids.map((r) => r.payload?.bidder || r.payload?.bidderCode).filter(Boolean))];
      steps.push(
        makeStep({
          title: "No-Bid Responses",
          human:
            `Some bidders responded but chose not to bid on this slot (common when the request is outside their inventory, floor, or geo). No-bid is a valid response — it is not the same as a timeout. Bidders: ${names.join(", ") || "—"}.`,
          tech: "pbjs event: noBid",
          status: "warning",
          ts: noBids[0].ts,
          context: `${noBids.length} no-bid event(s)`,
          payload: noBids.map((r) => stepPayload(r)),
          payloadLabel: "noBid object(s)",
        })
      );
    }

    if (rejected.length) {
      steps.push(
        makeStep({
          title: "Bids Rejected",
          human:
            "At least one bid arrived but failed Prebid validation (for example below a price floor, wrong size, or malformed). Rejected bids do not compete for the win.",
          tech: "pbjs event: bidRejected",
          status: "warning",
          ts: rejected[0].ts,
          context: rejected
            .map((r) => `${r.payload?.bidderCode || "?"}: ${r.payload?.rejectionReason || "rejected"}`)
            .join(" · "),
          payload: rejected.map((r) => stepPayload(r)),
          payloadLabel: "bidRejected object(s)",
        })
      );
    }

    const timeouts = byName("bidTimeout");
    if (timeouts.length) {
      const timed = [];
      timeouts.forEach((rec) => {
        const p = rec.payload;
        const arr = Array.isArray(p) ? p : p.bids || (p.bidderCode || p.bidder ? [p] : []);
        arr.forEach((b) => {
          if (!b) return;
          if (b.adUnitCode && b.adUnitCode !== code) return;
          timed.push(b.bidder || b.bidderCode);
        });
      });
      steps.push(
        makeStep({
          title: "Bid Timeouts",
          human:
            `The auction timer expired before every bidder finished. Timed-out SSPs are excluded from winner selection for this round. This often means the bidder was slow, blocked, or never responded. ${timed.length ? "Timed out: " + [...new Set(timed)].join(", ") + "." : ""}`,
          tech: "pbjs events: auctionTimeout → bidTimeout",
          status: "warning",
          ts: timeouts[0].ts,
          context: timed.length ? `${[...new Set(timed)].length} bidder(s) timed out` : "Timeout observed",
          payload: stepPayload(timeouts[0]),
          payloadLabel: "bidTimeout object",
        })
      );
    }

    const end = byName("auctionEnd")[0];
    if (end || (a && a.endTs)) {
      const rec = end || null;
      const p = (rec && rec.payload) || {};
      const winner =
        (p.winningBids || []).find((w) => w.adUnitCode === code) ||
        (a && (a.winningBids || []).find((w) => w.adUnitCode === code)) ||
        null;
      steps.push(
        makeStep({
          title: "Auction Completed",
          human:
            `This bidding round is finished. Prebid closes the auction when all bidders respond or the timeout fires, then selects the highest eligible bid per ad unit. ${
              duration != null ? `Observed duration for this auction: ${duration}ms.` : ""
            }`,
          tech: "pbjs event: auctionEnd",
          status: "success",
          ts: (rec && rec.ts) || (a && a.endTs),
          context: winner
            ? `Highest bid for this slot: ${winner.bidderCode} @ $${fmt(winner.cpm)}`
            : "No winning bid recorded for this slot in auctionEnd",
          payload: rec
            ? stepPayload(rec)
            : { auctionId, winningBids: a && a.winningBids, bidsReceived: a && a.bidsReceived },
          payloadLabel: "auctionEnd callback object",
        })
      );

      if (winner) {
        steps.push(
          makeStep({
            title: "Winning Bid Selected",
            human:
              `${winner.bidderCode} produced the winning bid for this slot in this auction. Next, the publisher typically calls pbjs.setTargetingForGPTAsync() so GPT can send those hb_* key-values to Google Ad Manager.`,
            tech: "Derived from auctionEnd.winningBids[] (and later bidWon if render path uses Prebid)",
            status: "success",
            ts: (rec && rec.ts) || (a && a.endTs),
            context: [
              `Bidder: ${winner.bidderCode}`,
              `CPM: $${fmt(winner.cpm)}`,
              winner.currency ? `Currency: ${winner.currency}` : null,
              winner.dealId ? `Deal: ${winner.dealId}` : null,
              winner.creativeId || winner.crid ? `Creative: ${winner.creativeId || winner.crid}` : null,
            ]
              .filter(Boolean)
              .join(" · "),
            payload: summarizeBid(winner),
            payloadLabel: "winning bid object",
          })
        );
      } else {
        steps.push(
          makeStep({
            title: "No Winner for This Slot",
            human:
              "This auction ended without a winning bid for this slot (all no-bids, rejects, or timeouts). The page may still call GPT refresh and show a house ad or empty slot.",
            tech: "auctionEnd.winningBids has no entry for this adUnitCode",
            status: "warning",
            ts: (rec && rec.ts) || (a && a.endTs),
            context: "Continue to targeting / GPT only if the publisher still refreshes the slot",
          })
        );
      }
    }

    const targeting = byName("setTargeting");
    if (targeting.length) {
      const rec = targeting[0];
      const targetingForSlot = rec.payload && rec.payload[code] != null ? rec.payload[code] : rec.payload;
      steps.push(
        makeStep({
          title: "Targeting Applied to GPT",
          human:
            "Prebid copied auction results onto the GPT slot as key-value targeting (hb_pb, hb_bidder, hb_adid, hb_size, …). Google Ad Manager uses those keys when choosing a line item. This step is what connects the header-bidding winner to the ad server request.",
          tech: "pbjs.setTargetingForGPTAsync() → pbjs event: setTargeting",
          status: "success",
          ts: rec.ts,
          context: "hb_* keys written for this slot (see payload)",
          payload: targetingForSlot,
          payloadLabel: "setTargeting payload for this slot",
        })
      );
    }

    const bidWon = byName("bidWon").filter((r) => !r.payload?.adUnitCode || r.payload.adUnitCode === code);
    if (bidWon.length) {
      steps.push(
        makeStep({
          title: "Bid Won (Render Path)",
          human:
            "Prebid signaled that this bid won and is entering the render path. Depending on the integration, rendering may be handled by GPT (most common) or by a Prebid renderer.",
          tech: "pbjs event: bidWon",
          status: "success",
          ts: bidWon[0].ts,
          context: `${bidWon[0].payload?.bidderCode || "bidder"} · CPM ${bidWon[0].payload?.cpm != null ? "$" + fmt(bidWon[0].payload.cpm) : "—"}`,
          payload: stepPayload(bidWon[0]),
          payloadLabel: "bidWon object",
        })
      );
    }

    steps.push(...buildGptDeliverySteps(events));

    if (!steps.length) {
      steps.push(
        makeStep({
          title: "Auction Associated",
          human: `This slot is part of auction ${auctionId}, but detailed per-event milestones have not been observed yet (or are still in flight).`,
          tech: `auctionId ${auctionId}`,
          status: "warning",
          ts: a && a.startTs,
        })
      );
    }

    return steps;
  }

  function buildGptDeliverySteps(eventList) {
    const steps = [];
    const byName = (name) => (eventList || []).filter((e) => e.eventName === name);
    const gptNames = [
      [
        "slotRequested",
        "GPT Ad Request Sent",
        "success",
        "GPT sent an ad request to Google Ad Manager for this slot (usually after pubads().refresh()). GAM will decide which line item/creative to return — often matching Prebid hb_* targeting when that was applied earlier.",
        "googletag event: slotRequested",
      ],
      [
        "slotResponseReceived",
        "GPT Response Received",
        "success",
        "Google Ad Manager responded with an ad decision for this slot. The creative has not necessarily painted on screen yet — that happens on slotRenderEnded / slotOnload.",
        "googletag event: slotResponseReceived",
      ],
      ["slotRenderEnded", "Creative Rendered by GPT", null, null, "googletag event: slotRenderEnded"],
      [
        "slotOnload",
        "Slot Iframe Loaded",
        "success",
        "The creative iframe finished loading in the browser. The ad markup is in the page; viewability may still be pending depending on scroll position.",
        "googletag event: slotOnload",
      ],
      [
        "impressionViewable",
        "Impression Became Viewable",
        "success",
        "The ad met GPT's viewability threshold (typically a meaningful percentage of pixels in view for a short duration). This is usually the last milestone in the delivery lifecycle.",
        "googletag event: impressionViewable",
      ],
    ];

    gptNames.forEach(([name, title, status, human, tech]) => {
      const recs = byName(name);
      if (!recs.length) return;
      // Preserve chronological order: emit each occurrence (multi-refresh safe).
      recs.forEach((rec) => {
        const p = rec.payload || {};
        let st = status || "success";
        let hum = human;
        if (name === "slotRenderEnded") {
          st = p.isEmpty ? "warning" : "success";
          hum = p.isEmpty
            ? "GPT finished rendering but the slot is empty (no fill / unmatched line item). Publishers often show a house ad or collapse the slot in this case."
            : "GPT rendered a creative into the slot DOM. If Prebid targeting matched a GAM line item, this is typically that creative (or a competing GAM line item, depending on delivery).";
        }
        steps.push(
          makeStep({
            title,
            human: hum,
            tech,
            status: st,
            ts: rec.ts,
            context: [
              p.isEmpty != null ? `Empty: ${p.isEmpty ? "Yes" : "No"}` : null,
              p.size ? `Size: ${p.size}` : null,
              p.creativeId ? `Creative ID: ${p.creativeId}` : null,
              p.lineItemId ? `Line item: ${p.lineItemId}` : null,
            ]
              .filter(Boolean)
              .join(" · "),
            payload: stepPayload(rec),
            payloadLabel: `${name} event object`,
          })
        );
      });
    });
    return steps;
  }

  function eventKey(rec) {
    return rec.seq != null ? "s" + rec.seq : "t" + rec.ts + ":" + rec.eventName;
  }

  function attributedGptKeys(code, auctionIds) {
    const keys = new Set();
    const s = slots.get(code);
    if (!s) return keys;
    auctionIds.forEach((id, idx) => {
      eventsInAuctionWindow(s.events || [], id, auctionIds[idx + 1] || null).forEach((rec) => {
        if (isGptEventName(rec.eventName) && rec.eventName !== "slotVisibilityChanged") {
          keys.add(eventKey(rec));
        }
      });
    });
    return keys;
  }

  function splitGptCycles(gptEvents) {
    const sorted = gptEvents.slice().sort((a, b) => a.ts - b.ts || (a.seq || 0) - (b.seq || 0));
    const cycles = [];
    let current = [];
    sorted.forEach((rec) => {
      if (rec.eventName === "slotRequested" && current.length) {
        cycles.push(current);
        current = [rec];
      } else {
        current.push(rec);
      }
    });
    if (current.length) cycles.push(current);
    return cycles;
  }

  function buildSlotLifecycleModel(code) {
    const s = slots.get(code);
    const auctionIds = orderedAuctionIdsForSlot(code);
    const prologue = buildPrologueSteps(code);
    const auctionBlocks = auctionIds.map((id, idx) => ({
      auctionId: id,
      index: idx,
      total: auctionIds.length,
      isSubsequent: idx > 0,
      nextAuctionId: auctionIds[idx + 1] || null,
      auction: auctions.get(id),
      steps: buildAuctionLifecycleSteps(code, id, idx, auctionIds.length, auctionIds[idx + 1] || null),
    }));

    // GPT events with no Prebid auctionId (common for GPT-only / custom-mapped slots)
    // were previously dropped when auctionIds was empty. Surface them explicitly.
    const attributed = attributedGptKeys(code, auctionIds);
    const orphanGpt = ((s && s.events) || []).filter(
      (rec) =>
        isGptEventName(rec.eventName) &&
        rec.eventName !== "slotVisibilityChanged" &&
        !attributed.has(eventKey(rec))
    );
    const gptCycles = splitGptCycles(orphanGpt);
    const gptBlocks = gptCycles.map((cycle, idx) => ({
      index: idx,
      total: gptCycles.length,
      steps: buildGptDeliverySteps(cycle),
      unlinked: auctionIds.length === 0,
    }));

    return { prologue, auctionBlocks, gptBlocks };
  }

  function renderLifecycleStepHtml(st, isLast) {
    const statusCls = st.status === "warning" ? "warn" : st.status === "error" ? "err" : "ok";
    const hasPayload = st.payload != null;
    return `
      <div class="lc-step ${statusCls}${hasPayload ? " has-payload" : ""}">
        <div class="lc-rail">${isLast ? "" : '<div class="lc-line"></div>'}</div>
        <div class="lc-card">
          <div class="lc-head">
            <span class="lc-title">${escapeHtml(st.title)}</span>
            <span class="lc-status">${escapeHtml(st.status)}</span>
            ${hasPayload ? `<span class="lc-json-hint">JSON</span>` : ""}
            <span class="lc-time">${st.ts != null ? fmtTs(st.ts) : "—"}</span>
          </div>
          <div class="lc-human">${escapeHtml(st.human)}</div>
          <div class="lc-tech"><span class="lc-tech-label">Technical</span> <code>${escapeHtml(st.tech)}</code></div>
          ${st.context ? `<div class="lc-ctx">${escapeHtml(st.context)}</div>` : ""}
          ${
            hasPayload
              ? `<div class="lc-expand">
                  <div class="payload-label">${escapeHtml(st.payloadLabel || "Event object")}</div>
                  <pre class="payload">${escapeHtml(JSON.stringify(st.payload, null, 2))}</pre>
                </div>`
              : ""
          }
        </div>
      </div>`;
  }

  function renderSlotLifecycle() {
    const container = document.getElementById("slot-lifecycle");
    const code = selectedSlot || document.getElementById("slot-select").value;
    if (!code || !slots.has(code)) {
      container.innerHTML = `<div class="empty-state">Select a slot above once one is detected.</div>`;
      return;
    }

    const model = buildSlotLifecycleModel(code);
    if (!model.prologue.length && !model.auctionBlocks.length && !model.gptBlocks.length) {
      container.innerHTML = `<div class="empty-state">Waiting for lifecycle activity on this slot…</div>`;
      return;
    }

    const auctionCount = model.auctionBlocks.length;
    const gptCount = model.gptBlocks.length;
    let html = `<div class="lifecycle">`;
    html += `<div class="lc-banner">Lifecycle for <code>${escapeHtml(code)}</code> <span class="slot-source-tag">${escapeHtml(
      slotSourceLabel(code)
    )}</span>${auctionCount ? ` · ${auctionCount} auction(s)` : ""}${
      gptCount && !auctionCount ? ` · GPT delivery observed (no Prebid auction linked to this slot id)` : ""
    }${
      gptCount && auctionCount ? ` · ${gptCount} additional GPT cycle(s) outside auction windows` : ""
    }. Click a step with a <span class="lc-json-hint">JSON</span> badge to inspect the event object.</div>`;

    if (model.prologue.length) {
      html += `<div class="lc-block">
        <div class="lc-block-head">
          <span class="lc-block-title">Page setup</span>
          <span class="lc-block-sub">Shared context before auctions</span>
        </div>
        <div class="lc-block-body">
          ${model.prologue.map((st, i) => renderLifecycleStepHtml(st, i === model.prologue.length - 1 && !auctionCount && !gptCount)).join("")}
        </div>
      </div>`;
    }

    model.auctionBlocks.forEach((block) => {
      const a = block.auction;
      const dur = a && a.endTs && a.startTs ? a.endTs - a.startTs : null;
      const state = a && a.endTs ? "Completed" : "In progress";
      if (block.isSubsequent) {
        html += `<div class="lc-new-auction">
          <div class="lc-new-auction-title">Involved in a new auction</div>
          <div class="lc-new-auction-sub">The same slot <code>${escapeHtml(code)}</code> entered another bidding round. Sequence below is for this auction only.</div>
        </div>`;
      }
      html += `<div class="lc-block auction-block">
        <div class="lc-block-head">
          <span class="lc-block-title">Auction ${block.index + 1} of ${block.total}</span>
          <span class="lc-block-sub"><code>${escapeHtml(String(block.auctionId))}</code> · ${escapeHtml(state)}${
            dur != null ? ` · ${dur}ms` : ""
          }</span>
        </div>
        <div class="lc-block-body">
          ${block.steps.map((st, i) => renderLifecycleStepHtml(st, i === block.steps.length - 1)).join("")}
        </div>
      </div>`;
    });

    model.gptBlocks.forEach((block) => {
      const title =
        block.total > 1
          ? `GPT delivery ${block.index + 1} of ${block.total}`
          : "GPT delivery";
      const sub = block.unlinked
        ? "No Prebid auction id shares this slot’s identifier — showing observed GPT events only (custom mapping possible)"
        : "GPT events observed outside a Prebid auction time window for this slot";
      html += `<div class="lc-block gpt-block">
        <div class="lc-block-head">
          <span class="lc-block-title">${escapeHtml(title)}</span>
          <span class="lc-block-sub">${escapeHtml(sub)}</span>
        </div>
        <div class="lc-block-body">
          ${block.steps.map((st, i) => renderLifecycleStepHtml(st, i === block.steps.length - 1)).join("")}
        </div>
      </div>`;
    });

    html += `</div>`;
    container.innerHTML = html;

    container.querySelectorAll(".lc-step.has-payload .lc-card").forEach((card) => {
      card.addEventListener("click", (e) => {
        if (e.target.closest("pre.payload")) return;
        card.parentElement.classList.toggle("open");
      });
    });
  }

  function gptMetricsForAuction(slotCode, auctionId, nextAuctionId) {
    const s = slots.get(slotCode);
    const windowEvents = eventsInAuctionWindow(s.events || [], auctionId, nextAuctionId);
    const pick = (name) => {
      const list = windowEvents.filter((e) => e.eventName === name);
      return list.length ? list[list.length - 1] : null;
    };
    const render = pick("slotRenderEnded");
    return {
      requestTs: pick("slotRequested")?.ts ?? null,
      responseTs: pick("slotResponseReceived")?.ts ?? null,
      renderTs: render?.ts ?? null,
      onloadTs: pick("slotOnload")?.ts ?? null,
      viewableTs: pick("impressionViewable")?.ts ?? null,
      isEmpty: render ? !!render.payload?.isEmpty : null,
    };
  }

  function renderSlotAnalytics() {
    const body = document.getElementById("slot-analytics-body");
    const code = selectedSlot || document.getElementById("slot-select").value;
    if (!code || !slots.has(code)) {
      body.innerHTML = `<div class="empty-state">Select a slot above once one is detected.</div>`;
      return;
    }

    renderAuctionSelectForSlot(code);
    const ids = orderedAuctionIdsForSlot(code);
    const aid = selectedAuction || document.getElementById("auction-select").value;
    if (!aid || !auctions.has(aid)) {
      const sOnly = slots.get(code);
      const gptOnlyEvents = ((sOnly && sOnly.events) || []).filter(
        (e) => isGptEventName(e.eventName) && e.eventName !== "slotVisibilityChanged"
      );
      if (gptOnlyEvents.length) {
        const pick = (name) => {
          const list = gptOnlyEvents.filter((e) => e.eventName === name);
          return list.length ? list[list.length - 1] : null;
        };
        const render = pick("slotRenderEnded");
        body.innerHTML = `
          <div class="info-banner">
            This slot has GPT activity but no Prebid auction linked by the same identifier
            (see Slot Mapping — it may be GPT-only or custom-mapped). Showing observed GPT timings.
          </div>
          <div class="ov-section">
            <h2>GPT Rendering</h2>
            <div class="summary-card">
              <div><div class="stat-label">GPT Request</div><div class="stat-value">${fmtTs(pick("slotRequested")?.ts)}</div></div>
              <div><div class="stat-label">GPT Response</div><div class="stat-value">${fmtTs(pick("slotResponseReceived")?.ts)}</div></div>
              <div><div class="stat-label">Creative Render</div><div class="stat-value">${fmtTs(render?.ts)}</div></div>
              <div><div class="stat-label">Slot Onload</div><div class="stat-value">${fmtTs(pick("slotOnload")?.ts)}</div></div>
              <div><div class="stat-label">Impression Viewable</div><div class="stat-value">${fmtTs(pick("impressionViewable")?.ts)}</div></div>
              <div><div class="stat-label">Empty Response</div><div class="stat-value ${render?.payload?.isEmpty ? "metric-bad" : ""}">${
                render ? (render.payload?.isEmpty ? "Yes" : "No") : "—"
              }</div></div>
            </div>
          </div>`;
        return;
      }
      body.innerHTML = `<div class="empty-state">No auction data for this slot yet.</div>`;
      return;
    }

    const a = auctions.get(aid);
    const auctionIdx = ids.indexOf(aid);
    const nextAuctionId = auctionIdx >= 0 ? ids[auctionIdx + 1] || null : null;
    const duration = a.endTs && a.startTs ? a.endTs - a.startTs : null;
    const winner = (a.winningBids || []).find((w) => w.adUnitCode === code) || null;
    const status = !a.startTs ? "Unknown" : a.endTs ? "Completed" : "In Progress";
    const gpt = gptMetricsForAuction(code, aid, nextAuctionId);

    (a.bidsReceived || []).forEach((b) => {
      if (b.adUnitCode && b.adUnitCode !== code) return;
      const part = ensureParticipation(aid, b.bidderCode);
      part.responded = true;
      if (part.cpm == null) part.cpm = b.cpm;
      if (part.responseTime == null) part.responseTime = b.timeToRespond;
      if (part.status === "Invited") part.status = "Lost";
    });
    if (winner) {
      const part = ensureParticipation(aid, winner.bidderCode);
      part.status = "Winner";
      part.cpm = winner.cpm;
    }

    const partRows = Array.from(a.bidderParticipation.values());
    const respondedTimes = partRows.filter((p) => p.responseTime != null).map((p) => ({ b: p.bidder, t: p.responseTime }));
    const fastest = respondedTimes.length ? respondedTimes.reduce((m, x) => (x.t < m.t ? x : m)) : null;
    const slowest = respondedTimes.length ? respondedTimes.reduce((m, x) => (x.t > m.t ? x : m)) : null;

    const targetingRec = (slots.get(code).events || []).find(
      (e) => e.eventName === "setTargeting" && e.ts >= (a.startTs || 0) && e.ts < ((nextAuctionId && auctions.get(nextAuctionId)?.startTs) || Infinity)
    );
    const targetingTs = targetingRec?.ts ?? a.targetingTs;
    const targetingDelay =
      targetingTs && a.endTs ? Math.max(0, targetingTs - a.endTs) : targetingTs && a.startTs ? targetingTs - a.startTs : null;
    const renderDelay =
      gpt.renderTs && targetingTs ? gpt.renderTs - targetingTs : gpt.renderTs && a.endTs ? gpt.renderTs - a.endTs : null;
    const ttr = gpt.renderTs && a.startTs ? gpt.renderTs - a.startTs : null;

    body.innerHTML = `
      <div class="info-banner">
        Showing analytics for <code>${escapeHtml(code)}</code>
        <span class="slot-source-tag">${escapeHtml(slotSourceLabel(code))}</span>
        · auction <code>${escapeHtml(String(aid))}</code>
        (${auctionIdx + 1} of ${ids.length} for this slot). Use the Auction dropdown to switch rounds.
        GPT timings below are scoped to this auction’s time window when possible.
      </div>

      <div class="ov-section">
        <h2>Auction Summary</h2>
        <div class="summary-card">
          <div><div class="stat-label">Auction ID</div><div class="stat-value">${escapeHtml(String(aid))}</div></div>
          <div><div class="stat-label">Round</div><div class="stat-value">${auctionIdx + 1} / ${ids.length}</div></div>
          <div><div class="stat-label">Auction Start</div><div class="stat-value">${fmtTs(a.startTs)}</div></div>
          <div><div class="stat-label">Auction End</div><div class="stat-value">${fmtTs(a.endTs)}</div></div>
          <div><div class="stat-label">Total Duration</div><div class="stat-value">${duration != null ? duration + "ms" : "—"}</div></div>
          <div><div class="stat-label">Configured Timeout</div><div class="stat-value">${a.timeout != null ? a.timeout + "ms" : "—"}</div></div>
          <div><div class="stat-label">Auction Status</div><div class="stat-value">${escapeHtml(status)}</div></div>
        </div>
      </div>

      <div class="ov-section">
        <h2>Bidder Participation</h2>
        ${
          partRows.length
            ? `<table class="bidders compact"><thead><tr>
                <th>Bidder Name</th><th>Invited</th><th>Responded</th><th>Response Time</th><th>CPM</th><th>Final Status</th>
              </tr></thead><tbody>
              ${partRows
                .map(
                  (p) => `<tr>
                  <td class="bidder-name">${escapeHtml(p.bidder)}</td>
                  <td>${p.invited ? "Yes" : "No"}</td>
                  <td>${p.responded ? "Yes" : "No"}</td>
                  <td>${p.responseTime != null ? fmtInt(p.responseTime) + "ms" : "—"}</td>
                  <td>${p.cpm != null ? "$" + fmt(p.cpm) : "—"}</td>
                  <td class="${p.status === "Winner" ? "metric-good" : p.status === "Timed Out" || p.status === "No Bid" ? "metric-bad" : ""}">${escapeHtml(p.status)}</td>
                </tr>`
                )
                .join("")}
              </tbody></table>`
            : `<div class="hint">No bidder participation recorded for this auction yet.</div>`
        }
      </div>

      <div class="ov-section">
        <h2>Winning Bid</h2>
        <div class="summary-card">
          <div><div class="stat-label">Winning Bidder</div><div class="stat-value">${winner ? escapeHtml(winner.bidderCode) : "—"}</div></div>
          <div><div class="stat-label">Winning CPM</div><div class="stat-value">${winner && winner.cpm != null ? "$" + fmt(winner.cpm) : "—"}</div></div>
          <div><div class="stat-label">Currency</div><div class="stat-value">${winner ? escapeHtml(winner.currency || "USD") : "—"}</div></div>
          <div><div class="stat-label">Deal ID</div><div class="stat-value">${winner && winner.dealId ? escapeHtml(winner.dealId) : "—"}</div></div>
          <div><div class="stat-label">Creative ID</div><div class="stat-value">${winner && (winner.creativeId || winner.crid) ? escapeHtml(winner.creativeId || winner.crid) : "—"}</div></div>
          <div><div class="stat-label">Advertiser Domain</div><div class="stat-value">${winner && (winner.meta?.advertiserDomains?.[0] || winner.adomain?.[0]) ? escapeHtml(winner.meta?.advertiserDomains?.[0] || winner.adomain?.[0]) : "—"}</div></div>
        </div>
      </div>

      <div class="ov-section">
        <h2>GPT Rendering</h2>
        <div class="summary-card">
          <div><div class="stat-label">GPT Request</div><div class="stat-value">${fmtTs(gpt.requestTs)}</div></div>
          <div><div class="stat-label">GPT Response</div><div class="stat-value">${fmtTs(gpt.responseTs)}</div></div>
          <div><div class="stat-label">Creative Render</div><div class="stat-value">${fmtTs(gpt.renderTs)}</div></div>
          <div><div class="stat-label">Slot Onload</div><div class="stat-value">${fmtTs(gpt.onloadTs)}</div></div>
          <div><div class="stat-label">Impression Viewable</div><div class="stat-value">${fmtTs(gpt.viewableTs)}</div></div>
          <div><div class="stat-label">Empty Response</div><div class="stat-value ${gpt.isEmpty ? "metric-bad" : ""}">${gpt.isEmpty == null ? "—" : gpt.isEmpty ? "Yes" : "No"}</div></div>
        </div>
      </div>

      <div class="ov-section">
        <h2>Timing Breakdown</h2>
        <div class="summary-card">
          <div><div class="stat-label">Total Auction Duration</div><div class="stat-value">${duration != null ? duration + "ms" : "—"}</div></div>
          <div><div class="stat-label">Fastest Bidder</div><div class="stat-value">${fastest ? `${escapeHtml(fastest.b)} (${fmtInt(fastest.t)}ms)` : "—"}</div></div>
          <div><div class="stat-label">Slowest Bidder</div><div class="stat-value">${slowest ? `${escapeHtml(slowest.b)} (${fmtInt(slowest.t)}ms)` : "—"}</div></div>
          <div><div class="stat-label">Targeting Delay</div><div class="stat-value">${targetingDelay != null ? targetingDelay + "ms" : "—"}</div></div>
          <div><div class="stat-label">Render Delay</div><div class="stat-value">${renderDelay != null ? renderDelay + "ms" : "—"}</div></div>
          <div><div class="stat-label">Total Time to Render</div><div class="stat-value">${ttr != null ? ttr + "ms" : "—"}</div></div>
        </div>
      </div>
    `;
  }

  // =====================================================================
  // 9. Auction Inspector
  // =====================================================================
  function orderedAllAuctionIds() {
    return Array.from(auctions.keys()).sort((a, b) => {
      const aa = auctions.get(a);
      const bb = auctions.get(b);
      return ((aa && aa.startTs) || 0) - ((bb && bb.startTs) || 0);
    });
  }

  function slotsParticipatingInAuction(aid) {
    const set = new Set();
    const a = auctions.get(aid);
    if (a) {
      (a.adUnitCodes || []).forEach((c) => c && set.add(String(c)));
      (a.winningBids || []).forEach((w) => w && w.adUnitCode && set.add(String(w.adUnitCode)));
      (a.bidsReceived || []).forEach((b) => b && b.adUnitCode && set.add(String(b.adUnitCode)));
    }
    slots.forEach((s, code) => {
      if (s.auctionIds && s.auctionIds.has(aid)) set.add(code);
    });
    // Also scan events bound to this auction id
    rawEvents.forEach((rec, idx) => {
      const meta = extractLiveMeta(rec, idx);
      if (String(meta.auctionId || "") !== String(aid)) return;
      if (meta.slotCodes) meta.slotCodes.forEach((c) => set.add(c));
    });
    return Array.from(set)
      .filter((c) => c && c !== "unknown-slot")
      .sort();
  }

  function eventsForAuction(aid) {
    const out = [];
    rawEvents.forEach((rec, idx) => {
      if (rec.sourceType === "page") return;
      const meta = extractLiveMeta(rec, idx);
      if (String(meta.auctionId || "") === String(aid)) out.push({ rec, idx, meta });
    });
    return out;
  }

  function computeAuctionBidderStats(aid) {
    const map = new Map();
    function ensure(code) {
      if (!code) code = "unknown";
      if (!map.has(code)) {
        map.set(code, {
          code,
          requestsSent: 0,
          responsesReceived: 0,
          noBids: 0,
          timeouts: 0,
          wins: 0,
          rejected: 0,
          errors: 0,
          cpmSum: 0,
          cpmCount: 0,
          highestCpm: null,
          lowestCpm: null,
          respSum: 0,
          respCount: 0,
          fastestResp: null,
          slowestResp: null,
        });
      }
      return map.get(code);
    }

    eventsForAuction(aid).forEach(({ rec }) => {
      const p = rec.payload || {};
      switch (rec.eventName) {
        case "bidRequested": {
          ensure(p.bidderCode || p.bidder).requestsSent++;
          break;
        }
        case "bidResponse": {
          const b = ensure(p.bidderCode || p.bidder);
          b.responsesReceived++;
          if (typeof p.cpm === "number") {
            b.cpmSum += p.cpm;
            b.cpmCount++;
            b.highestCpm = b.highestCpm == null ? p.cpm : Math.max(b.highestCpm, p.cpm);
            b.lowestCpm = b.lowestCpm == null ? p.cpm : Math.min(b.lowestCpm, p.cpm);
          }
          if (typeof p.timeToRespond === "number") {
            b.respSum += p.timeToRespond;
            b.respCount++;
            b.fastestResp = b.fastestResp == null ? p.timeToRespond : Math.min(b.fastestResp, p.timeToRespond);
            b.slowestResp = b.slowestResp == null ? p.timeToRespond : Math.max(b.slowestResp, p.timeToRespond);
          }
          break;
        }
        case "noBid":
          ensure(p.bidder || p.bidderCode).noBids++;
          break;
        case "bidRejected":
          ensure(p.bidderCode || p.bidder).rejected++;
          break;
        case "bidderError":
          ensure(p.bidderCode || p.bidder).errors++;
          break;
        case "bidTimeout": {
          const arr = Array.isArray(p) ? p : p.bids || (p.bidderCode || p.bidder ? [p] : []);
          arr.forEach((b) => {
            if (!b) return;
            if (b.auctionId && String(b.auctionId) !== String(aid)) return;
            ensure(b.bidder || b.bidderCode).timeouts++;
          });
          break;
        }
        default:
          break;
      }
    });

    const a = auctions.get(aid);
    (a && a.winningBids ? a.winningBids : []).forEach((w) => {
      if (w && w.bidderCode) ensure(w.bidderCode).wins++;
    });

    return map;
  }

  function renderInspectAuctionSelect() {
    const sel = document.getElementById("inspect-auction-select");
    const countEl = document.getElementById("inspect-auction-count");
    const ids = orderedAllAuctionIds();
    const prev = selectedInspectAuction || sel.value || OVERALL_AUCTION_VIEW;

    const overallOpt = `<option value="${OVERALL_AUCTION_VIEW}">Overall — all auctions (Bidder Intelligence)</option>`;
    const auctionOpts = ids
      .map((id, idx) => {
        const a = auctions.get(id);
        let slotN = (a && a.adUnitCodes && a.adUnitCodes.length) || 0;
        if (!slotN) {
          slots.forEach((s) => {
            if (s.auctionIds && s.auctionIds.has(id)) slotN++;
          });
        }
        const state = a && a.endTs ? "ended" : "in progress";
        const label = `#${idx + 1}/${ids.length} · ${String(id).slice(0, 12)} — ${slotN} slot(s) · ${state}`;
        return `<option value="${escapeHtml(id)}">${escapeHtml(label)}</option>`;
      })
      .join("");

    sel.innerHTML = overallOpt + auctionOpts;

    if (prev === OVERALL_AUCTION_VIEW || prev === "" || (!ids.includes(prev) && prev !== OVERALL_AUCTION_VIEW)) {
      sel.value = OVERALL_AUCTION_VIEW;
    } else {
      sel.value = prev;
    }
    selectedInspectAuction = sel.value;

    if (countEl) {
      countEl.textContent = ids.length
        ? `${ids.length} auction(s) · pick Overall or a specific auction`
        : "No auctions yet — Overall still shows page-wide bidder stats when available";
    }
  }

  function renderAuctionInspector() {
    const root = document.getElementById("auction-inspector-root");
    renderInspectAuctionSelect();
    const aid = selectedInspectAuction || document.getElementById("inspect-auction-select").value;

    // Overall view = former Bidder Intelligence tab (page-wide)
    if (aid === OVERALL_AUCTION_VIEW || !aid) {
      root.innerHTML = `
        <div class="ov-section">
          <h2>Overall Bidder Intelligence</h2>
          <div class="info-banner">
            Page-wide SSP performance across every auction and slot on this page.
            Choose a specific auction in the View dropdown above for per-auction breakdown, slots, and event console.
          </div>
          <div id="bidders-table-wrap" class="table-scroll overall-bidders-wrap"></div>
        </div>`;
      renderBidders(document.getElementById("bidders-table-wrap"));
      return;
    }

    if (!auctions.has(aid)) {
      root.innerHTML = `<div class="empty-state">Selected auction is no longer available. Switch to Overall or another auction.</div>`;
      return;
    }

    const a = auctions.get(aid);
    const duration = a.endTs && a.startTs ? a.endTs - a.startTs : null;
    const status = !a.startTs ? "Unknown" : a.endTs ? "Completed" : "In Progress";
    const slotList = slotsParticipatingInAuction(aid);
    const auctionEvents = eventsForAuction(aid);
    const bidderMap = computeAuctionBidderStats(aid);
    const bidderRows = Array.from(bidderMap.values());
    bidderRows.forEach((b) => {
      b.avgCpm = b.cpmCount ? b.cpmSum / b.cpmCount : null;
      b.avgResp = b.respCount ? b.respSum / b.respCount : null;
      b.winRate = b.responsesReceived ? (b.wins / b.responsesReceived) * 100 : null;
    });
    bidderRows.sort((x, y) => {
      const av = x[auctionBidderSort.key] ?? -Infinity;
      const bv = y[auctionBidderSort.key] ?? -Infinity;
      return av < bv ? -1 * auctionBidderSort.dir : av > bv ? 1 * auctionBidderSort.dir : 0;
    });

    const winners = (a.winningBids || [])
      .map((w) => `${w.adUnitCode || "?"} ← ${w.bidderCode} @ $${fmt(w.cpm)}`)
      .join(" · ");

    const bidderCols = [
      ["code", "Bidder Name"],
      ["requestsSent", "Requests Sent"],
      ["responsesReceived", "Responses Received"],
      ["noBids", "No Bid Count"],
      ["timeouts", "Timeout Count"],
      ["avgResp", "Avg Response Time"],
      ["avgCpm", "Average CPM"],
      ["highestCpm", "Highest CPM"],
      ["wins", "Total Wins"],
      ["winRate", "Win Rate"],
      ["rejected", "Rejected"],
      ["errors", "Errors"],
    ];

    root.innerHTML = `
      <div class="ov-section">
        <h2>Auction Summary</h2>
        <div class="summary-card">
          <div><div class="stat-label">Auction ID</div><div class="stat-value">${escapeHtml(String(aid))}</div></div>
          <div><div class="stat-label">Status</div><div class="stat-value">${escapeHtml(status)}</div></div>
          <div><div class="stat-label">Start</div><div class="stat-value">${fmtTs(a.startTs)}</div></div>
          <div><div class="stat-label">End</div><div class="stat-value">${fmtTs(a.endTs)}</div></div>
          <div><div class="stat-label">Duration</div><div class="stat-value">${duration != null ? duration + "ms" : "—"}</div></div>
          <div><div class="stat-label">Timeout</div><div class="stat-value">${a.timeout != null ? a.timeout + "ms" : "—"}</div></div>
          <div><div class="stat-label">Slots</div><div class="stat-value">${slotList.length}</div></div>
          <div><div class="stat-label">Bidders</div><div class="stat-value">${bidderRows.length}</div></div>
          <div><div class="stat-label">Events</div><div class="stat-value">${auctionEvents.length}</div></div>
        </div>
        ${winners ? `<div class="hint" style="margin-top:8px">Winners: ${escapeHtml(winners)}</div>` : ""}
      </div>

      <div class="ov-section">
        <h2>Participating Slots (${slotList.length})</h2>
        <div class="info-banner">
          Click a slot to open <strong>Slot Inspector</strong> for lifecycle &amp; analytics on that slot
          (this auction is pre-selected in Analytics when applicable).
        </div>
        <div class="chip-cloud">
          ${
            slotList.length
              ? slotList
                  .map(
                    (code) =>
                      `<button type="button" class="chip chip-link" data-open-slot="${escapeHtml(code)}" title="Open Slot Inspector">${escapeHtml(
                        formatSlotLabel(code)
                      )}</button>`
                  )
                  .join("")
              : `<span class="hint">No slots recorded for this auction yet.</span>`
          }
        </div>
      </div>

      <div class="ov-section">
        <h2>Bidder Performance (this auction)</h2>
        <div class="hint" style="margin-bottom:8px">Same metrics as Overall Bidder Intelligence, scoped to this auction only. Click a header to sort.</div>
        ${
          bidderRows.length
            ? `<div class="table-scroll"><table class="bidders" id="auction-bidders-table">
                <thead><tr>${bidderCols
                  .map(
                    ([key, label]) =>
                      `<th data-key="${key}">${label}${
                        auctionBidderSort.key === key ? (auctionBidderSort.dir === 1 ? " ▲" : " ▼") : ""
                      }</th>`
                  )
                  .join("")}</tr></thead>
                <tbody>${bidderRows
                  .map(
                    (b) => `<tr>
                    <td class="bidder-name">${escapeHtml(b.code)}</td>
                    <td>${fmtInt(b.requestsSent)}</td>
                    <td>${fmtInt(b.responsesReceived)}</td>
                    <td class="${b.noBids ? "metric-bad" : ""}">${fmtInt(b.noBids)}</td>
                    <td class="${b.timeouts ? "metric-bad" : ""}">${fmtInt(b.timeouts)}</td>
                    <td>${b.avgResp != null ? fmtInt(b.avgResp) + "ms" : "—"}</td>
                    <td>${b.avgCpm != null ? "$" + fmt(b.avgCpm) : "—"}</td>
                    <td>${b.highestCpm != null ? "$" + fmt(b.highestCpm) : "—"}</td>
                    <td class="${b.wins ? "metric-good" : ""}">${fmtInt(b.wins)}</td>
                    <td>${b.winRate != null ? fmt(b.winRate) + "%" : "—"}</td>
                    <td class="${b.rejected ? "metric-bad" : ""}">${fmtInt(b.rejected)}</td>
                    <td class="${b.errors ? "metric-bad" : ""}">${fmtInt(b.errors)}</td>
                  </tr>`
                  )
                  .join("")}</tbody>
              </table></div>`
            : `<div class="hint">No bidder activity recorded for this auction yet.</div>`
        }
      </div>

      <div class="ov-section auction-events-section">
        <h2>Auction Event Console (${auctionEvents.length})</h2>
        <div class="hint" style="margin-bottom:8px">Live Event Console rows for this auction only.</div>
        <div class="live-header auction-live-header">
          <span>Time</span><span></span><span>Event</span><span>Slot</span><span>Auction ID</span><span>SSP</span><span>Description</span>
        </div>
        <div id="auction-event-list" class="event-list auction-event-list"></div>
      </div>
    `;

    const list = document.getElementById("auction-event-list");
    const frag = document.createDocumentFragment();
    auctionEvents.forEach(({ rec, idx }) => {
      frag.appendChild(buildEventRow(rec, idx));
    });
    list.appendChild(frag);

    root.querySelectorAll("[data-open-slot]").forEach((btn) => {
      btn.addEventListener("click", () => {
        openSlotInspector(btn.getAttribute("data-open-slot"), "lifecycle");
      });
    });

    const table = document.getElementById("auction-bidders-table");
    if (table) {
      table.querySelectorAll("th").forEach((th) => {
        th.addEventListener("click", () => {
          const key = th.dataset.key;
          if (auctionBidderSort.key === key) auctionBidderSort.dir *= -1;
          else auctionBidderSort = { key, dir: -1 };
          renderAuctionInspector();
        });
      });
    }
  }

  // =====================================================================
  // 10. UI wiring
  // =====================================================================
  document.querySelectorAll(".tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".tab-btn").forEach((b) => b.classList.remove("active"));
      document.querySelectorAll(".tab-panel").forEach((p) => p.classList.remove("active"));
      btn.classList.add("active");
      document.getElementById("tab-" + btn.dataset.tab).classList.add("active");
      scheduleRender(true);
    });
  });

  document.querySelectorAll(".subtab-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".subtab-btn").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      slotSubtab = btn.dataset.subtab;
      document.getElementById("slot-lifecycle").classList.toggle("active", slotSubtab === "lifecycle");
      document.getElementById("slot-analytics").classList.toggle("active", slotSubtab === "analytics");
      scheduleRender(true);
    });
  });

  ["live-filter", "live-event-filter", "live-slot-filter", "live-bidder-filter"].forEach((id) => {
    const el = document.getElementById(id);
    el.addEventListener(id === "live-filter" ? "input" : "change", () => scheduleRender(true));
  });

  document.getElementById("live-autoscroll").addEventListener("change", (e) => {
    autoScroll = e.target.checked;
  });

  document.getElementById("slot-select").addEventListener("change", (e) => {
    selectedSlot = e.target.value;
    selectedAuction = null;
    syncViewSlotButton();
    scheduleRender(true);
  });

  document.getElementById("view-slot-btn").addEventListener("click", () => {
    viewSelectedSlotOnPage();
  });

  document.getElementById("auction-select").addEventListener("change", (e) => {
    selectedAuction = e.target.value;
    renderSlotAnalytics();
  });

  document.getElementById("inspect-auction-select").addEventListener("change", (e) => {
    selectedInspectAuction = e.target.value || OVERALL_AUCTION_VIEW;
    renderAuctionInspector();
  });

  document.getElementById("pause-btn").addEventListener("click", (e) => {
    paused = !paused;
    e.target.textContent = paused ? "Resume" : "Pause";
    e.target.classList.toggle("active-pause", paused);
    setStatus(paused ? "paused" : "live");
  });

  document.getElementById("clear-btn").addEventListener("click", () => resetStore());

  setStatus("paused", "Waiting for a Prebid/GPT page…");
  if (portConnectFailed && !port) {
    setStatus("paused", "Extension connection lost — reconnecting…");
  }
  renderOverview();
})();
