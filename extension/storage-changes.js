"use strict";

// One listener for the storage in each page, and in the background. Firefox gives every listener a copy of its own of all
// that changed, before and after: with 25,000 tabs, the listeners of Settings took hundreds of megabytes for each save.

const storageWatchers = [];

function watchStorage(watcher) {
  storageWatchers.push(watcher);
  if (storageWatchers.length > 1) return;
  browser.storage.onChanged.addListener((changes, area) => {
    for (const watch of storageWatchers) {
      try {
        watch(changes, area);
      } catch (error) {
        console.error(error);
      }
    }
  });
}
