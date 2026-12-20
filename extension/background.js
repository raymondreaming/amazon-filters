// Toolbar button: toggle the panel on a Prime Video tab, or open Prime Video with the panel.
chrome.action.onClicked.addListener(async (tab) => {
	if (tab.url && tab.url.startsWith("https://www.primevideo.com/")) {
		try {
			await chrome.tabs.sendMessage(tab.id, "toggle-star-filter");
			return;
		} catch {
			// Tab was open before the extension loaded, so it has no content script yet.
			await chrome.tabs.update(tab.id, { url: `${tab.url.split("#")[0]}#star-filter` });
			await chrome.tabs.reload(tab.id);
			return;
		}
	}
	chrome.tabs.create({ url: "https://www.primevideo.com/storefront/movie#star-filter" });
});
