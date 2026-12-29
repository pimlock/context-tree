"use strict";

// How the sidebar and the palette name the other tabs with the page of a new tab (see tab-copies.js). Needs i18n.js and
// context-order.js.

// Where the page is, for one copy or for how many.
function copiesText(copies, windowId) {
  const [copy] = copies;
  if (copies.length > 1) return tp("tabCopySeveral", copies.length);
  if (copy.windowId === null) return t("tabCopySaved", copy.contextName);
  if (copy.windowId === windowId) return t("tabCopyHere");
  return copy.contextName ? t("tabCopyOpen", copy.contextName) : t("tabCopyUnnamed");
}

// The copies of a page have the same address and mostly the same title, so a choice between them tells them apart by their
// place, and by when they were last viewed.
function copyName(copy, windowId) {
  if (copy.windowId === windowId) return t("tabCopyThisWindow");
  return copy.contextName ? plainText(copy.contextName) : t("sidebarUnnamedWindow");
}

function copyDetail({windowId, parentTitle, lastUsedAt}) {
  return [
    windowId === null && t("paletteBadgeSavedContext"),
    parentTitle && t("tabCopyUnder", plainText(parentTitle)),
    lastUsedAt > 0 && !isAhead(lastUsedAt) && t("tabCopyViewed", formatRelativeTime(lastUsedAt)),
  ]
    .filter(Boolean)
    .join(" · ");
}
