"use strict";

// Replaces extension/site-icons.js. Chrome gives a tab's icon as its web address, and showing that would ask the site for
// it. So this shows the copy that Chrome keeps of the page's icon, which needs the "favicon" permission and no request.
// https://developer.chrome.com/docs/extensions/how-to/ui/favicons
const SHOWN_ICON = /^(data:image\/|chrome-extension:)/i;
const ICON_SIZE = 32;

function siteIconUrl({url, favIconUrl}) {
  if (typeof favIconUrl !== "string") return null;
  if (SHOWN_ICON.test(favIconUrl)) return favIconUrl;
  if (!url || !/^https?:/i.test(favIconUrl)) return null;
  // Chrome ignores `icon`. It makes the address a new one when the page changes its icon.
  return `/_favicon/?${new URLSearchParams({pageUrl: url, size: String(ICON_SIZE), icon: favIconUrl})}`;
}
