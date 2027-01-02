import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = new URL('../../', import.meta.url);
const read = path => readFileSync(new URL(path, root), 'utf8');
const sources = ['README.md', ...readdirSync(fileURLToPath(new URL('docs/src/', root)), { recursive: true })
  .filter(path => /\.(mdx?|astro|js)$/.test(path))
  .map(path => `docs/src/${path}`)];

// STORE_ID stands for the extension's ID until the listing is live, and STORE_TODO marks text to check before that.
test('nothing waits for the listing in the Chrome Web Store', () => {
  const waiting = sources.filter(path => /STORE_(ID|TODO)/.test(read(path)));
  assert.deepEqual(waiting, [], 'Put in the ID, and check what is marked STORE_TODO, once the listing is live');
});

test('every link to the store leads to the same listing', () => {
  const links = sources.flatMap(path => read(path).match(/https:\/\/chromewebstore\.google\.com\/detail\/[^\s)"'<]+/g) ?? []);
  assert.ok(links.length > 0);
  assert.equal(new Set(links).size, 1, links.join('\n'));
});
