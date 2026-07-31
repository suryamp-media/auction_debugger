# Prebid + GPT DevTools

A Chrome DevTools panel that correlates Prebid.js + Google Publisher Tag into a
debugging experience — not just another event logger.

## Load it

1. Go to `chrome://extensions`, enable **Developer mode**.
2. Click **Load unpacked**, select this folder.
3. Open DevTools (F12) on a page that runs Prebid.js + GPT.
4. **Reload the page** so capture starts at `document_start`.
5. Open the **"Prebid + GPT"** tab (or use the toolbar popup to activate / reload).

## Sections

| Section | Purpose |
|---|---|
| **Page Overview** | Library detection, page summary, adapters, exact slot mapping |
| **Live Event Console** | Raw chronological Prebid/GPT stream with search & filters |
| **Slot Inspector** | Per-slot **Lifecycle** (human + technical) and **Analytics** |
| **Auction Inspector** | **Overall** page-wide bidder stats, or a specific auction (slots, bidder metrics, event console) |

### Slot Inspector

- Pick a slot (`div-gpt-…` / adUnitCode).
- Slot names are labeled **(GPT)**, **(Prebid)**, or **(GPT + Prebid)** wherever they appear.
- **View slot on page** scrolls to that div, outlines it, and shows a closable
  GAM banner (Element-ID, AdUnit Path, LineItem-ID, Creative-ID, Query-ID from
  GPT `responseIdentifier`).
- **Lifecycle** narrates meaningful steps from page load → viewable.
- **Analytics** shows auction summary, bidder participation, winning bid, GPT
  rendering timestamps, and computed timing. If a slot has multiple auctions,
  choose which one to inspect from the Auction dropdown.

### Auction Inspector

- **Overall** (default): same page-wide bidder intelligence table as before.
- Or pick a specific auction id:
  - Participating slots (click → **Slot Inspector**)
  - Bidder metrics for that auction only
  - Event console for that auction id

## Architecture

```
injected.js         page MAIN world — hooks Prebid/GPT + pageSnapshot
content-script.js   injects + relays postMessage → runtime port
background.js       routes records to the open DevTools panel
devtools.js         registers the "Prebid + GPT" panel
panel.js / .html    correlation store + UI
```

## Notes

- Live Event Console stays raw (payload expand only). Education lives in Slot Lifecycle.
- Existing capture, reconnect, toolbar popup, and dark DevTools styling are preserved.
- Module detection is hybrid: config probes + adapters inferred from ad units / events.
- Late/lazy inventory: panel reconnects if the MV3 worker idles; GPT `defineSlot` /
  Prebid `addAdUnits` trigger inventory refresh so scroll-loaded slots still appear.
