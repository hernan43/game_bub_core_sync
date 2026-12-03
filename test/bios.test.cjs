const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { BIOS_DB_URL, biosPlan, createBiosDownloader, fetchMissingBios } = require('../src/bios.cjs');
const { openCard, inspectCard, installCore, installBios } = require('../src/install.cjs');

async function tempFolder(context) {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'gamebub-bios-test-'));
  context.after(() => fs.rm(folder, { recursive: true, force: true }));
  return folder;
}

test('matches only the regional BIOS paths declared by the Game Bub core', async context => {
  const folder = await tempFolder(context);
  await fs.writeFile(path.join(folder, 'files.json'), JSON.stringify({
    files: [
      { label: 'US BIOS', filename: 'bios_us.bin', read_only: true },
      { label: 'JP BIOS', filename: 'bios_jp.bin', read_only: true },
      { label: 'EU BIOS', filename: 'bios_eu.bin', read_only: true },
      { label: 'Memory Card', filename: 'card2.mcd' },
    ],
  }));
  await fs.writeFile(path.join(folder, 'BIOS_US.BIN'), 'user BIOS');
  const plan = await biosPlan(folder, 'jeremy.PSX');
  assert.deepEqual(plan.missing.map(({ name, source }) => [name, source]), [
    ['bios_jp.bin', 'games/PSX/boot1.rom'], ['bios_eu.bin', 'games/PSX/boot2.rom'],
  ]);
  assert.deepEqual(plan.manual, []);
  const unknown = await biosPlan(folder, 'Other.PSX');
  assert.deepEqual(unknown.missing, []);
  assert.equal(unknown.manual.length, 2);
});

test('reports PC Engine CD manual setup and keeps an existing preferred Neo Geo BIOS', async context => {
  const folder = await tempFolder(context);
  assert.match((await biosPlan(folder, 'ToadyM.PcEngineCD')).manual[0], /Version 3.0.*cd_bios.rom/);
  await fs.writeFile(path.join(folder, 'files.json'), JSON.stringify({ files: [
    { label: 'System BIOS', extensions: ['sp1', 'rom'], user_selected: true, read_only: true },
    { label: 'System SFIX', extensions: ['sfix'], user_selected: true, read_only: true },
    { label: 'Zoom Table', extensions: ['lo'], user_selected: true, read_only: true },
  ] }));
  await fs.writeFile(path.join(folder, 'uni-bios.rom'), 'user BIOS');
  assert.deepEqual((await biosPlan(folder, 'yank.NeoGeo')).missing.map(item => item.name), ['sfix.sfix', '000-lo.lo']);
});

test('uses the database once, follows Archive.org redirects and verifies size and MD5', async () => {
  const data = Buffer.from('test BIOS payload');
  const md5 = createHash('md5').update(data).digest('hex');
  const url = 'https://archive.org/download/example/file';
  const redirected = 'https://example.us.archive.org/example/file';
  const item = { name: 'bios.bin', source: 'games/Test/boot.rom', md5 };
  let requests = 0;
  const signal = new AbortController().signal;
  const makeFetcher = payload => async request => {
    requests++;
    if (request.href === BIOS_DB_URL) {
      return Response.json({ db_id: 'bios_db', files: { [item.source]: { size: data.length, hash: md5, url } } });
    }
    if (request.href === url) return Response.redirect(redirected);
    assert.equal(request.href, redirected);
    return new Response(payload);
  };
  const getFile = createBiosDownloader(signal, makeFetcher(data));
  assert.deepEqual(await getFile(item), data);
  assert.deepEqual(await getFile(item), data);
  assert.equal(requests, 3);
  await assert.rejects(getFile({ ...item, md5: '0'.repeat(32) }), /no matching verified/);
  const corrupt = Buffer.from(data);
  corrupt[0] ^= 1;
  const result = await fetchMissingBios({ missing: [item], manual: [] },
    createBiosDownloader(signal, makeFetcher(corrupt)), signal, () => {});
  assert.equal(result.files.size, 0);
  assert.match(result.issues[0], /MD5 verification/);
});

test('stages BIOS at install time and adds missing files later without replacing a local BIOS', async context => {
  const root = await tempFolder(context);
  const card = await openCard(root);
  const core = { id: 'Test.NES', version: '1.0.0', corePath: 'Test.NES' };
  const signal = new AbortController().signal;
  const directory = path.join(root, 'cores', core.id);
  const fixture = path.join(__dirname, 'fixtures/initial.zip');
  const result = await installCore(card, core, fixture, 'gamebub_rev4', signal, () => {},
    { addBios: async () => ({ files: new Map([['bios.bin', Buffer.from('first')]]), issues: [] }) });
  assert.equal(result.files.size, 1);
  await fs.writeFile(path.join(directory, 'bios.bin'), 'local');
  const [installed] = (await inspectCard(card)).installed;
  const biosOnly = await installBios(card, installed, signal, () => {}, async () => ({
    files: new Map([['BIOS.BIN', Buffer.from('replacement')], ['region.bin', Buffer.from('second')]]), issues: [],
  }));
  assert.equal(biosOnly.files.size, 1);
  assert.equal(await fs.readFile(path.join(directory, 'bios.bin'), 'utf8'), 'local');
  assert.equal(await fs.readFile(path.join(directory, 'region.bin'), 'utf8'), 'second');
  assert.equal(await fs.readFile(path.join(directory, 'fpga/core.bit'), 'utf8'), 'initial');
});
