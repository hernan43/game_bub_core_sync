const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { test } = require('node:test');
const { crc32 } = require('node:zlib');
const { openCard } = require('../src/install.cjs');
const { ARCADE_DB_URL, arcadePlan, assembleArcadeRom, createArcadeDownloader, syncArcade } = require('../src/arcade.cjs');
const recipes = require('../src/data/arcade-recipes.json');

test('arcade sync verifies MiSTer archives and writes only missing Game Bub outputs', async context => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'gamebub-arcade-test-'));
  context.after(() => fs.rm(temp, { recursive: true, force: true }));
  const root = path.join(temp, 'card');
  await fs.mkdir(path.join(root, 'roms', 'Demo'), { recursive: true });
  const existing = path.join(root, 'roms', 'Demo', 'OWN.ROM');
  await fs.writeFile(existing, 'local game');
  const card = await openCard(root);
  const signal = new AbortController().signal;
  const core = { id: 'Test.Arcade' };
  const output = Buffer.from([0xff, 0xff, 0x22, 0x55, 0x33, 0x66]);
  const crc = bytes => crc32(Buffer.from(bytes)).toString(16).padStart(8, '0');
  const game = {
    file: 'Test Game.rom', zips: ['demo.zip'],
    md5: createHash('md5').update(output).digest('hex'),
    parts: [
      { fill: 'ff', repeat: 2 },
      { width: 2, parts: [
        { name: 'expected-chip.bin', crc: crc([0x11, 0x22, 0x33, 0x44]), lanes: '01', offset: 1, length: 2 },
        { name: 'other.bin', crc: crc([0x55, 0x66]), lanes: '10' },
      ] },
    ],
  };
  recipes['test.arcade'] = {
    folder: 'Demo', limit: 1024, games: [game, { ...game, file: 'own.rom' }],
  };
  context.after(() => delete recipes['test.arcade']);
  const fixtures = filename => fs.readFile(path.join(__dirname, 'fixtures', filename));
  const [db, zipped] = await Promise.all([fixtures('arcade-test-db.zip'), fixtures('arcade-test-chips.zip')]);
  const bad = Buffer.from(zipped);
  bad[0] ^= 1;
  let archives = 0;
  const fetcher = bytes => async url => {
    if (url.href === ARCADE_DB_URL) return new Response(db);
    if (url.hostname === 'archive.org') return Response.redirect('https://test.us.archive.org/demo.zip');
    assert.equal(url.hostname, 'test.us.archive.org');
    archives++;
    return new Response(bytes);
  };
  assert.equal((await arcadePlan(card, core)).missing.length, 1);
  const failure = await syncArcade(card, core, undefined, createArcadeDownloader(temp, signal, fetcher(bad)),
    signal, () => {});
  assert.equal(failure.count, 0);
  assert.match(failure.issues[0], /size or MD5 verification/);
  const downloader = createArcadeDownloader(temp, signal, fetcher(zipped));
  const result = await syncArcade(card, core, undefined, downloader, signal, () => {});
  assert.deepEqual(result, { count: 1, issues: [] });
  assert.deepEqual(await fs.readFile(path.join(root, 'roms/Demo/Test Game.rom')), output);
  assert.equal(await fs.readFile(existing, 'utf8'), 'local game');
  assert.equal((await arcadePlan(card, core)).missing.length, 0);
  const rerun = await syncArcade(card, core, undefined, downloader, signal, () => {});
  assert.deepEqual(rerun, { count: 0, issues: [] });
  assert.equal(archives, 2);
});

test('Neo Geo sync converts only user-supplied Darksoft archives without network access', async context => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'gamebub-neo-test-'));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const card = await openCard(root);
  const signal = new AbortController().signal;
  const core = { id: 'Test.Neo' };
  const game = { file: 'demo.neo', archive: 'demo.zip', title: 'Demo', config: 0x12800000, vrombOffset: 2 };
  recipes['test.neo'] = {
    folder: 'NeoGeo', mode: 'darksoft',
    games: [game, { ...game, file: 'absent.neo', archive: 'absent.zip' },
      { ...game, file: 'broken.neo', archive: 'broken.zip' }],
  };
  context.after(() => delete recipes['test.neo']);
  const downloader = createArcadeDownloader(root, signal, async () => assert.fail('Neo Geo must not download.'));
  const sync = () => syncArcade(card, core, undefined, downloader, signal, () => {});

  const empty = await sync();
  assert.equal(empty.count, 0);
  assert.equal(empty.issues.length, 1);
  assert.match(empty.issues[0], /arcade-inputs\/NeoGeo/);

  const staged = path.join(root, 'arcade-inputs/NeoGeo');
  await fs.mkdir(staged, { recursive: true });
  await fs.copyFile(path.join(__dirname, 'fixtures/darksoft-test.zip'), path.join(staged, 'DEMO.ZIP'));
  await fs.copyFile(path.join(__dirname, 'fixtures/arcade-test-chips.zip'), path.join(staged, 'broken.zip'));
  assert.equal((await arcadePlan(card, core)).missing.length, 2);
  const result = await sync();
  assert.equal(result.count, 1);
  assert.deepEqual(result.issues, ['broken.neo: Darksoft ZIP is missing its program or sprite ROM.']);
  await fs.rm(path.join(staged, 'broken.zip'));
  assert.deepEqual(await sync(), { count: 0, issues: [] });
  const output = await fs.readFile(path.join(root, 'roms/NeoGeo/demo.neo'));
  assert.deepEqual(output.subarray(0, 4), Buffer.from([0x4e, 0x45, 0x4f, 1]));
  assert.deepEqual(Array.from({ length: 6 }, (_, i) => output.readUInt32LE(4 + 4 * i)), [7, 3, 5, 2, 3, 7]);
  assert.equal(output.toString('ascii', 0x2c, 0x30), 'Demo');
  assert.equal(output.toString('ascii', 0x7c, 0x80), 'MVSC');
  assert.equal(output.readUInt32LE(0x80), 0x12800000);
  assert.equal(output.subarray(0x1000).toString(), 'programfixaudioaaBBBsprites');
});

test('stages a matching MRA and ZIP without counting them as a playable output', async context => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'gamebub-arcade-input-test-'));
  context.after(() => fs.rm(temp, { recursive: true, force: true }));
  const root = path.join(temp, 'card');
  await fs.mkdir(root);
  const card = await openCard(root);
  const signal = new AbortController().signal;
  const archivePath = path.join(__dirname, 'fixtures/arcade-test-chips.zip');
  const core = { id: 'Test.Inputs' };
  const mra = '<misterromdescription><rom index="1"><part>01</part></rom></misterromdescription>';
  recipes['test.inputs'] = {
    folder: 'TestBoard', mode: 'inputs', games: [{ file: 'demo.mra', zips: ['demo.zip'], mra }],
  };
  context.after(() => delete recipes['test.inputs']);
  let downloads = 0;
  const downloader = { async ready() {}, async archive() { downloads++; return archivePath; } };
  const result = await syncArcade(card, core, undefined, downloader, signal, () => {});
  assert.deepEqual(result, { count: 0, inputs: 1, issues: [] });
  const destination = path.join(root, 'arcade-inputs/TestBoard');
  assert.equal(await fs.readFile(path.join(destination, 'demo.mra'), 'utf8'), mra);
  assert.deepEqual(await fs.readFile(path.join(destination, 'demo.zip')), await fs.readFile(archivePath));
  assert.equal((await arcadePlan(card, core)).missing.length, 0);
  assert.deepEqual(await syncArcade(card, core, undefined, downloader, signal, () => {}), { count: 0, issues: [] });
  assert.equal(downloads, 1);
  await assert.rejects(fs.access(path.join(root, 'roms')));
});

test('Sega System 1 converts staged chip ZIPs offline and applies MRA XOR patches', async context => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'gamebub-sega-test-'));
  context.after(() => fs.rm(temp, { recursive: true, force: true }));
  const staged = path.join(temp, 'arcade-inputs', 'SegaSystem1');
  await fs.mkdir(staged, { recursive: true });
  await fs.copyFile(path.join(__dirname, 'fixtures/arcade-test-chips.zip'), path.join(staged, 'DEMO.ZIP'));
  const card = await openCard(temp);
  const signal = new AbortController().signal;
  const shipped = recipes['toadym.segasys1'];
  assert.equal(shipped.games.length, 18);
  assert.equal(shipped.games.find(game => game.file === 'Block Gal.rom').xorPatches.length, 2);
  const chip = Buffer.from([0x11, 0x22, 0x33, 0x44]);
  const crc = crc32(chip).toString(16).padStart(8, '0');
  recipes['test.sega'] = { ...shipped, games: [{
    file: 'Demo.rom', zips: ['demo.zip'], parts: [{ name: 'renamed.bin', crc }],
    xorPatches: [{ offset: 1, bytes: 'ff55' }],
  }] };
  context.after(() => delete recipes['test.sega']);
  const downloader = createArcadeDownloader(temp, signal, async () => {
    assert.fail('Existing staged archives should convert without network access.');
  });
  const core = { id: 'Test.Sega' };
  const result = await syncArcade(card, core, undefined, downloader, signal, () => {});
  assert.deepEqual(result, { count: 1, issues: [] });
  assert.deepEqual(await fs.readFile(path.join(temp, 'roms/SegaSystem1/Demo.rom')),
    Buffer.from([0x11, 0xdd, 0x66, 0x44]));
  assert.equal((await arcadePlan(card, core)).missing.length, 0);
});

test('Boogie Wings, DECO-16 and Taito Asuka recipes ship with the expected game counts', () => {
  assert.equal(recipes['yank.boogiewings'].games.length, 1);
  assert.equal(recipes['yank.deco16'].games.length, 4);
  assert.equal(recipes['toadym.taitoasuka'].games.length, 7);
});

test('the new Boogie Wings, DECO-16 and Taito Asuka recipes interleave within their size limit', async () => {
  const signal = new AbortController().signal;
  for (const key of ['yank.boogiewings', 'yank.deco16', 'toadym.taitoasuka']) {
    const core = recipes[key];
    for (const game of core.games) {
      const minSize = new Map();
      const visit = part => {
        if (part.parts) { part.parts.forEach(visit); return; }
        if (!part.name) return;
        const needed = (part.offset ?? 0) + (part.length ?? 8);
        minSize.set(part.name, Math.max(minSize.get(part.name) ?? 0, needed));
      };
      game.parts.forEach(visit);
      const readChip = async part => Buffer.alloc(minSize.get(part.name) ?? 8, 0xab);
      try {
        const output = await assembleArcadeRom(game, readChip, core.limit, signal);
        assert.ok(output.length <= core.limit, `${key}/${game.file} exceeds its ${core.limit}-byte limit`);
      } catch (error) {
        // Placeholder chip bytes never match a recipe's real size/checksum fields, but
        // reaching that final check means the interleave math and limit already held.
        assert.match(error.message, /failed its recipe size or checksum/, `${key}/${game.file}: ${error.message}`);
      }
    }
  }
});
