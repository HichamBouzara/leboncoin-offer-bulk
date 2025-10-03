// background.js
chrome.action.onClicked.addListener(async (tab) => {
  if (!/^https?:\/\/(www\.)?leboncoin\.fr\//.test(tab.url || "")) return;

  // mark run active in storage.local so it survives SPA reloads
  await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    func: () => {
      chrome.storage.local.set({ lbc_active: "1" });
      document.dispatchEvent(new CustomEvent("lbc-kick"));
      console.log("[LBC BG→PAGE] active=1 & kick");
    }
  });

  // optional nudge (content script is already auto-loaded via manifest)
  await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ["content.js"] });
});
