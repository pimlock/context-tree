// Chrome gives a tab a new ID when it unloads it. The tab stays the one that it was for Context Tree: Unload tab from the
// sidebar and the palette, and Chrome's own unloading, leave its name, note, branch, folding, group and pin as they
// were, the status line counts it, and its context has it saved once (chrome/replaced-tabs.js).
import {launchOptions as options, unloadedTabs} from "../unloaded-tabs.mjs";

export const launchOptions = options(true);

export default ctx => unloadedTabs(ctx, {replaces: true});
