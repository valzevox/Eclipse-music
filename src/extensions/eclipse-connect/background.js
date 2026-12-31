// background.js — Eclipse Connect Service Worker
// Least-privilege popup-driven connector; no background cookie reads or network traffic.
chrome.runtime.onInstalled.addListener(() => {
  console.log('[Eclipse Connect] Extension installed');
});
