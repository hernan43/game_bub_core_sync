const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { parseCatalog, fetchCatalog, download } = require('../src/catalog.cjs');
const { openCard, inspectCard, recoverCard, installCore, statusFor } = require('../src/install.cjs');

const target = 'gamebub_rev4';
const signal = new AbortController().signal;
const core = { id: 'Test.NES', version: '1.0.0', corePath: 'Test.NES' };
const update = { ...core, version: '1.1.0', corePath: 'cores/Test.NES' };
const fixture = name => path.join(__dirname, 'fixtures', name);
const assetUrl = 'https://github.com/test/nes/releases/download/v1.0.0/core.zip';
const releaseUrl = 'https://github.com/test/nes/releases/tag/v1.0.0';
const feedUrl = 'https://cores.gamebub.net/cores.json';

async function cardFixture(context) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'core-sync-test-'));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  return { root, card: await openCard(root), bitstream: path.join(root, 'cores', core.id, 'fpga/core.bit') };
}

test('processes the directory schema and verifies redirected GitHub release downloads', async context => {
  const { root } = await cardFixture(context);
  const archive = await fs.readFile(fixture('initial.zip'));
  const item = {
    id: core.id, repo_id: 10, name: 'Test NES', author: 'Test', targets: [target],
    latest: {
      tag: 'v1.0.0', version: core.version, core_path: core.corePath,
      download_url: assetUrl, release_url: releaseUrl, asset_size: archive.length,
      asset_sha256: createHash('sha256').update(archive).digest('hex'),
    },
  };
  const upstream = {
    schema_version: 1, targets: { [target]: 'Game Bub (Rev 4)' }, default_target: target,
    cores: [item, { ...item, id: '../unsafe' }],
  };
  const { catalog } = await fetchCatalog(async url => {
    assert.equal(url.href, feedUrl);
    return Response.json(upstream);
  });
  assert.equal(catalog.defaultTarget, target);
  assert.equal(catalog.skipped, 1);
  assert.equal(catalog.cores[0].releaseUrl, releaseUrl);
  assert.throws(() => parseCatalog({ ...upstream, schema_version: 2 }), /unsupported catalog/);

  const assetHost = 'https://release-assets.githubusercontent.com/example';
  const fakeFetch = async (url, options) => {
    assert.equal(options.redirect, 'manual');
    if (url.href === assetUrl) return Response.redirect(assetHost);
    assert.equal(url.href, assetHost);
    return new Response(archive);
  };
  const destination = path.join(root, 'test.zip');
  await download(catalog.cores[0], destination, () => {}, signal, fakeFetch);
  assert.deepEqual(await fs.readFile(destination), archive);
  await assert.rejects(download({ ...catalog.cores[0], digest: '0'.repeat(64) },
    path.join(root, 'bad.zip'), () => {}, signal, fakeFetch), /SHA-256/);
  await assert.rejects(download(catalog.cores[0], path.join(root, 'redirect.zip'), () => {}, signal,
    async () => Response.redirect('https://example.com/file.zip')), /unexpected host/);
});

test('installs a root-layout package and updates it from a multi-core package', async context => {
  const { root, card, bitstream } = await cardFixture(context);
  assert.equal(statusFor(core, await inspectCard(card)), 'available');
  await installCore(card, core, fixture('initial.zip'), target, signal);
  assert.equal(await fs.readFile(bitstream, 'utf8'), 'initial');
  assert.equal(statusFor(core, await inspectCard(card)), 'current');
  assert.equal(statusFor(update, await inspectCard(card)), 'update');
  const bios = path.join(root, 'cores', core.id, 'fpga', 'local-bios.bin');
  await fs.writeFile(bios, 'keep me');
  await fs.writeFile(path.join(root, 'outside.sav'), 'keep this too');
  await installCore(card, update, fixture('update.zip'), target, signal);
  assert.equal(await fs.readFile(bitstream, 'utf8'), 'replacement');
  assert.equal(await fs.readFile(bios, 'utf8'), 'keep me');
  assert.equal(await fs.readFile(path.join(root, 'outside.sav'), 'utf8'), 'keep this too');
  assert.deepEqual(await fs.readdir(path.join(root, 'cores')), [core.id]);
  assert.equal(statusFor(update, await inspectCard(card)), 'current');
  assert.equal(statusFor(core, await inspectCard(card)), 'newer');
});

test('rejects traversal, FAT filename collisions, and wrong hardware without replacing a core', async context => {
  const { root, card, bitstream } = await cardFixture(context);
  await installCore(card, core, fixture('initial.zip'), target, signal);
  const bad = { ...update, corePath: core.id };
  await assert.rejects(installCore(card, bad, fixture('unsafe.zip'), target, signal), /relative path/);
  await assert.rejects(installCore(card, bad, fixture('duplicate.zip'), target, signal), /conflicting paths/);
  await assert.rejects(installCore(card, update, fixture('update.zip'), 'gamebub_rev2', signal), /hardware/);
  assert.equal(await fs.readFile(bitstream, 'utf8'), 'initial');
  assert.equal((await inspectCard(card)).interrupted, false);
  await assert.rejects(fs.access(path.join(root, 'outside.txt')));
});

test('recovers a previous core after interruption between directory moves', async context => {
  const { root, card, bitstream } = await cardFixture(context);
  await installCore(card, core, fixture('initial.zip'), target, signal);
  const transaction = path.join(root, '.gamebub-core-sync', 'txn-Test.NES');
  await fs.mkdir(path.join(transaction, 'new'), { recursive: true });
  await fs.rename(path.join(root, 'cores', core.id), path.join(transaction, 'old'));
  assert.equal((await inspectCard(card)).interrupted, true);
  await assert.rejects(installCore(card, update, fixture('update.zip'), target, signal), /recover/);
  await recoverCard(card);
  assert.equal(await fs.readFile(bitstream, 'utf8'), 'initial');
  assert.equal((await inspectCard(card)).interrupted, false);
});

test('cancellation during staging leaves the installed core in place', async context => {
  const { card, bitstream } = await cardFixture(context);
  await installCore(card, core, fixture('initial.zip'), target, signal);
  const abort = new AbortController();
  await assert.rejects(installCore(card, update, fixture('update.zip'), target, abort.signal,
    () => abort.abort()), { name: 'AbortError' });
  assert.equal(await fs.readFile(bitstream, 'utf8'), 'initial');
  assert.equal((await inspectCard(card)).interrupted, false);
});

test('detects and repairs a missing bitstream even when the version matches', async context => {
  const { card, bitstream } = await cardFixture(context);
  await installCore(card, core, fixture('initial.zip'), target, signal);
  await fs.unlink(bitstream);
  assert.equal(statusFor(core, await inspectCard(card)), 'repair');
  await installCore(card, core, fixture('initial.zip'), target, signal);
  assert.equal(statusFor(core, await inspectCard(card)), 'current');
});

test('an opted-in sync updates unknown versions but preserves verifiably newer releases', async context => {
  const { root, card, bitstream } = await cardFixture(context);
  await installCore(card, core, fixture('initial.zip'), target, signal);
  const metadataPath = path.join(root, 'cores', core.id, 'core.json');
  const metadata = JSON.parse(await fs.readFile(metadataPath, 'utf8'));
  delete metadata.metadata.version;
  await fs.writeFile(metadataPath, JSON.stringify(metadata));
  const save = path.join(path.dirname(metadataPath), 'game.sav');
  await fs.writeFile(save, 'original save');
  assert.equal(statusFor(update, await inspectCard(card)), 'unknown');
  await assert.rejects(installCore(card, update, fixture('update.zip'), target, signal), /card state changed/);
  assert.equal(await fs.readFile(bitstream, 'utf8'), 'initial');

  const options = { updateUnknownVersions: true };
  await installCore(card, update, fixture('update.zip'), target, signal, undefined, options);
  assert.equal(await fs.readFile(bitstream, 'utf8'), 'replacement');
  assert.equal(await fs.readFile(save, 'utf8'), 'original save');
  assert.equal(statusFor(update, await inspectCard(card)), 'current');
  await assert.rejects(installCore(card, core, fixture('initial.zip'), target, signal, undefined, options),
    /card state changed/);
  assert.equal(await fs.readFile(bitstream, 'utf8'), 'replacement');
});

test('reads back the three reported core versions and marks them current on rescan', async context => {
  const { card, root } = await cardFixture(context);
  const archive = fixture('version-readback.zip');
  const releases = [
    ['ToadyM.PcEngine', '1.0.1-sgx', '1.0.2-sgx', 'cores/'],
    ['ToadyM.PcEngineCD', '1.0.1', '1.0.2', 'cores/'],
    ['jeremy.PSX', undefined, '0.2.3', ''],
  ];
  for (const [id, oldVersion, version, prefix] of releases) {
    const folder = path.join(root, 'cores', id);
    await fs.mkdir(folder, { recursive: true });
    await fs.writeFile(path.join(folder, 'core.json'), JSON.stringify({
      metadata: { id, version: oldVersion }, bitstreams: [{ target, filename: 'core.bit' }],
    }));
    await fs.writeFile(path.join(folder, 'core.bit'), 'previous');
    await fs.writeFile(path.join(folder, 'personal.save'), 'preserved data');
    const release = { id, version, corePath: prefix + id };
    assert.equal(statusFor(release, await inspectCard(card)), oldVersion ? 'update' : 'unknown');
    const installed = await installCore(card, release, archive, target, signal, undefined, {
      updateUnknownVersions: !oldVersion,
    });
    assert.equal(installed.version, version);
    assert.equal(statusFor(release, await inspectCard(card)), 'current');
    assert.equal(await fs.readFile(path.join(folder, 'core.bit'), 'utf8'), 'updated ' + id);
    assert.equal(await fs.readFile(path.join(folder, 'personal.save'), 'utf8'), 'preserved data');
  }
});

test('offers a new release that kept its old internal version', async context => {
  const { root, card, bitstream } = await cardFixture(context);
  const first = { ...core, key: '1:Test.NES', tag: 'v1.0.0', url: 'https://example.com/a.zip',
    digest: 'a'.repeat(64), publishedAt: '2026-01-01T00:00:00Z' };
  const second = { ...first, tag: 'v1.0.1', url: 'https://example.com/b.zip',
    digest: 'b'.repeat(64), publishedAt: '2026-02-01T00:00:00Z' };
  const status = async release => statusFor(release, await inspectCard(card));

  await installCore(card, first, fixture('initial.zip'), target, signal);
  assert.equal(await status(first), 'current');
  assert.equal(await status(second), 'update');
  assert.equal(await status({ ...second, key: '2:Test.NES' }), 'current');
  await fs.writeFile(bitstream, 'stale');
  await installCore(card, second, fixture('initial.zip'), target, signal);
  assert.equal(await fs.readFile(bitstream, 'utf8'), 'initial');
  assert.equal(await status(second), 'current');
  assert.equal(await status(first), 'newer');

  const record = path.join(root, 'cores', core.id, '.core-sync-release.json');
  await fs.writeFile(record, 'damaged');
  assert.equal(await status(first), 'current');
  assert.equal(await status(second), 'verify');
  await fs.unlink(record);
  assert.equal(await status({ ...first, tag: 'v1.0' }), 'current');
  assert.equal(await status(second), 'verify');
  await installCore(card, second, fixture('initial.zip'), target, signal);
  assert.equal(await status(second), 'current');
});

test('a recorded release settles a core that has no comparable version', async context => {
  const { root, card } = await cardFixture(context);
  const release = { ...core, key: '1:Test.NES', tag: 'nightly', digest: 'a'.repeat(64) };
  await installCore(card, release, fixture('initial.zip'), target, signal);
  const folder = path.join(root, 'cores', core.id);
  for (const [name, edit] of [['core.json', file => { delete file.metadata.version; }],
    ['.core-sync-release.json', file => { file.version = ''; }]]) {
    const file = JSON.parse(await fs.readFile(path.join(folder, name), 'utf8'));
    edit(file);
    await fs.writeFile(path.join(folder, name), JSON.stringify(file));
  }
  const unversioned = { ...release, version: '' };
  assert.equal(statusFor(unversioned, await inspectCard(card)), 'current');
  assert.equal(statusFor({ ...unversioned, digest: 'b'.repeat(64) }, await inspectCard(card)), 'update');
});

test('restores the original install if the card reports the wrong version after a write', async context => {
  const { card, bitstream } = await cardFixture(context);
  await installCore(card, core, fixture('initial.zip'), target, signal);
  const addBios = async stage => {
    const metadataPath = path.join(stage, 'core.json');
    const metadata = JSON.parse(await fs.readFile(metadataPath, 'utf8'));
    metadata.metadata.version = core.version;
    await fs.writeFile(metadataPath, JSON.stringify(metadata));
    return { files: new Map(), issues: [] };
  };
  await assert.rejects(installCore(card, update, fixture('update.zip'), target, signal, undefined, { addBios }),
    /Card reports 1\.0\.0 after installing 1\.1\.0/);
  assert.equal(await fs.readFile(bitstream, 'utf8'), 'initial');
  const state = await inspectCard(card);
  assert.equal(statusFor(core, state), 'current');
  assert.equal(state.interrupted, false);
});
