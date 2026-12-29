const assert = require('node:assert/strict');
const { test } = require('node:test');
const { fetchFirmware } = require('../src/firmware.cjs');

const release = (repo, tag, file, extra = {}) => ({
  tag_name: tag, draft: false, prerelease: false, ...extra,
  assets: [{ name: file, browser_download_url: `https://github.com/${repo}/releases/download/${tag}/${file}` }],
});
const handheld = [
  release('elipsitz/gamebub', 'v1.2.0', 'gamebub-rev4_v1.2.0.uf2', { prerelease: true }),
  release('elipsitz/gamebub', 'v1.0.3', 'gamebub-rev4_v1.0.3.uf2'),
  release('elipsitz/gamebub', 'v1.1.0', 'gamebub-rev4_v1.1.0.uf2', { published_at: '2026-12-08T03:45:36Z' }),
  release('elsewhere/gamebub', 'v9.0.0', 'gamebub-rev4_v9.0.0.uf2'),
  release('elipsitz/gamebub', 'v2.0', 'boot.bit.gz'),
];
const dock = [release('gamebub/dock-firmware', 'v1.0.3', 'dock_v1.0.3.uf2')];

test('lists the newest stable handheld and Dock firmware downloads', async () => {
  const found = await fetchFirmware(async url =>
    Response.json(url.pathname.includes('/dock-firmware/') ? dock : handheld));
  assert.deepEqual(found.map(item => [item.id, item.version, item.url]), [
    ['handheld', '1.1.0', 'https://github.com/elipsitz/gamebub/releases/download/v1.1.0/gamebub-rev4_v1.1.0.uf2'],
    ['dock', '1.0.3', 'https://github.com/gamebub/dock-firmware/releases/download/v1.0.3/dock_v1.0.3.uf2'],
  ]);
  assert.deepEqual(found.map(item => item.publishedAt), ['2026-12-08T03:45:36Z', null]);
});

test('still lists one firmware when the other cannot be checked', async context => {
  context.mock.method(console, 'warn', () => {});
  const found = await fetchFirmware(async url => url.pathname.includes('/dock-firmware/') ?
    Response.json(dock) : new Response('limited', { status: 403 }));
  assert.deepEqual(found.map(item => item.id), ['dock']);
});
