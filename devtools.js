chrome.devtools.panels.create("Prebid + GPT", "", "panel.html", function (panel) {
  if (chrome.runtime.lastError) return;
  // panel.js does all the work once panel.html loads
});
