// The same as `unload-tab`, in a Chromium that keeps a tab's ID when it unloads it, as Chrome does with the feature
// WebContentsDiscard, which it tries out on desktop.
import {launchOptions as options, unloadedTabs} from "../unloaded-tabs.mjs";

export const launchOptions = options(false);

export default ctx => unloadedTabs(ctx, {replaces: false});
