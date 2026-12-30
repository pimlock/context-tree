/// <reference types="firefox-webext-browser" />

// What Firefox has and @types/firefox-webext-browser does not have yet. Declare a missing API here, in the namespace
// or interface that Firefox documents it in, and take it out when an update of the package brings it.

declare namespace browser.tabs {
  interface Tab {
    /** The split view that the tab is in, or `tabs.SPLIT_VIEW_ID_NONE`. Firefox 149. */
    splitViewId?: number;
  }
  interface _OnUpdatedChangeInfo {
    /** The tab's new group, or -1. `UpdatePropertyName` has "groupId", and this lacks it. */
    groupId?: number;
  }
}
