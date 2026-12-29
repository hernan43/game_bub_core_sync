const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { crc32 } = require('node:zlib');
const yauzl = require('yauzl');
const { coreId, fold, segment, request, readResponse } = require('./catalog.cjs');
const { assertCard } = require('./install.cjs');
const recipes = require('./data/arcade-recipes.json');

const ARCADE_DB_URL = 'https://raw.githubusercontent.com/zakk4223/ArcadeROMsDB_MiSTer/db/arcade_roms_db.json.zip';
const MAX_ARCHIVE = 160 * 1024 * 1024;
const NEO_SDRAM_LIMIT = 62 * 1024 * 1024;
const NEO_FILE_LIMIT = 64 * 1024 * 1024;
const MAX_ENTRIES = 20000;
const MCR_PROM = { name: 'ssio.prom', crc: 'e1281ee9', size: 32 };
const MCR_PROM_ARCHIVES = ['tron.zip', 'shollow.zip', 'dotron.zip', 'journey.zip', 'tapper.zip'];

function checksum(bytes) {
  return crc32(bytes).toString(16).padStart(8, '0');
}

async function withZip(zip, use) {
  try {
    if (zip.entryCount > MAX_ENTRIES) throw new Error('The ZIP contains too many entries.');
    return await use(zip);
  } finally {
    zip.close();
  }
}

async function readEntry(zip, entry, limit, signal) {
  signal.throwIfAborted();
  if (entry.uncompressedSize > limit) throw new Error('The ZIP entry exceeds its size limit.');
  const stream = await zip.openReadStreamPromise(entry);
  const abort = () => stream.destroy(signal.reason);
  signal.addEventListener('abort', abort, { once: true });
  try {
    signal.throwIfAborted();
    const bytes = await readResponse({ body: stream }, limit);
    if (crc32(bytes) !== entry.crc32) throw new Error('A ZIP entry failed CRC verification.');
    return bytes;
  } finally {
    signal.removeEventListener('abort', abort);
    stream.destroy();
  }
}

async function parseArcadeDatabase(bytes, signal) {
  const zip = await yauzl.fromBufferPromise(bytes, { lazyEntries: true, autoClose: false });
  return withZip(zip, async archive => {
    for await (const entry of archive.eachEntry()) {
      signal.throwIfAborted();
      if (entry.fileName !== 'arcade_roms_db.json') continue;
      const json = await readEntry(archive, entry, 8 * 1024 * 1024, signal);
      const db = JSON.parse(json.toString('utf8'));
      if (db?.db_id !== 'arcade_roms_db' || !db.files || typeof db.files !== 'object' ||
          Array.isArray(db.files)) throw new Error('MiSTer returned an invalid arcade ROM database.');
      return db.files;
    }
    throw new Error('MiSTer’s arcade index ZIP is missing its JSON file.');
  });
}

function createArcadeDownloader(temp, signal, fetcher = fetch) {
  let index;
  const archives = new Map();
  const archiveHost = url => url.hostname === 'archive.org' || url.hostname.endsWith('.archive.org');

  async function loadIndex() {
    const response = await request(ARCADE_DB_URL, {
      allowed: url => url.href === ARCADE_DB_URL,
      signal: AbortSignal.any([signal, AbortSignal.timeout(25000)]), fetcher,
    });
    return parseArcadeDatabase(await readResponse(response, 4 * 1024 * 1024), signal);
  }

  async function loadArchive(name, report) {
    const match = /^(?:(hbmame)\/)?([a-z0-9_+.-]+\.zip)$/i.exec(name);
    if (!match || !segment(match[2])) throw new Error('Invalid arcade archive name.');
    index ??= loadIndex();
    const entries = await index;
    const key = `|games/${match[1] || 'mame'}/${match[2]}`;
    const entry = Object.hasOwn(entries, key) ? entries[key] : null;
    if (!entry) throw new Error(`${name} is absent from the MiSTer database.`);
    return downloadZip(name, entry, report);
  }

  async function downloadZip(name, entry, report) {
    if (typeof entry.url !== 'string' || typeof entry.hash !== 'string' ||
        !/^[a-f0-9]{32}$/i.test(entry.hash) || !Number.isSafeInteger(entry.size) ||
        entry.size < 1 || entry.size > MAX_ARCHIVE) {
      throw new Error(`Invalid arcade database entry for ${name}.`);
    }
    report(`Downloading ${name}`);
    const response = await request(entry.url, {
      allowed: archiveHost, signal: AbortSignal.any([signal, AbortSignal.timeout(300000)]), fetcher,
    });
    const bytes = await readResponse(response, entry.size);
    if (bytes.length !== entry.size || createHash('md5').update(bytes).digest('hex') !== entry.hash.toLowerCase()) {
      throw new Error(`${name} failed MiSTer’s size or MD5 verification.`);
    }
    const filename = path.join(temp, `arcade-${randomUUID()}.zip`);
    await fs.writeFile(filename, bytes, { flag: 'wx', signal });
    return filename;
  }

  return {
    ready() {
      index ??= loadIndex();
      return index;
    },
    archive(name, report) {
      if (!archives.has(name)) archives.set(name, loadArchive(name, report));
      return archives.get(name);
    },
  };
}

async function openRomPool(names, getArchive, signal, report) {
  const opened = [];
  const chips = new Map();
  const failures = [];
  for (const name of names) {
    try {
      signal.throwIfAborted();
      const file = await getArchive(name, report);
      const zip = await yauzl.openPromise(file, { lazyEntries: true, autoClose: false });
      opened.push(zip);
      if (zip.entryCount > MAX_ENTRIES) throw new Error('The ZIP contains too many entries.');
      const entries = [];
      for await (const entry of zip.eachEntry()) {
        signal.throwIfAborted();
        if (entry.fileName.endsWith('/')) continue;
        const crc = entry.crc32.toString(16).padStart(8, '0');
        entries.push({ crc, zip, entry });
      }
      for (const candidate of entries) {
        if (!chips.has(candidate.crc)) chips.set(candidate.crc, []);
        chips.get(candidate.crc).push(candidate);
      }
    } catch (error) {
      if (signal.aborted) {
        for (const zip of opened) zip.close();
        signal.throwIfAborted();
      }
      failures.push(error.message);
    }
  }
  const cache = new Map();
  return {
    async read(part, limit) {
      const available = (chips.get(part.crc) ?? []).filter(candidate =>
        part.size === undefined || candidate.entry.uncompressedSize === part.size);
      const preferred = available.find(({ entry }) =>
        fold(path.posix.basename(entry.fileName)) === fold(part.name));
      const candidate = preferred ?? available[0];
      if (!candidate) {
        throw new Error(`Missing ${part.name} (CRC ${part.crc}).${failures.length ? ` ${failures.join(' ')}` : ''}`);
      }
      if (!cache.has(candidate)) cache.set(candidate, await readEntry(candidate.zip, candidate.entry, limit, signal));
      return cache.get(candidate);
    },
    close() {
      for (const zip of opened) zip.close();
    },
  };
}

async function assembleArcadeRom(recipe, readChip, limit, signal) {
  async function materialize(part) {
    const bytes = part.name ? await readChip(part, limit) : Buffer.from(part.fill, 'hex');
    const start = part.offset ?? 0;
    const length = part.length ?? bytes.length - start;
    const repeat = part.repeat ?? 1;
    if (start < 0 || length < 1 || start + length > bytes.length ||
        repeat < 1 || length * repeat > limit) throw new Error('Invalid arcade ROM part size.');
    const slice = bytes.subarray(start, start + length);
    return repeat === 1 ? slice : Buffer.alloc(length * repeat, slice);
  }

  const chunks = [];
  let size = 0;
  for (const part of recipe.parts) {
    signal.throwIfAborted();
    let bytes;
    if (part.width) {
      const lanes = [];
      let words = 0;
      for (const child of part.parts) {
        const input = await materialize(child);
        const map = [...child.lanes].reverse().map(digit => Number.parseInt(digit, 16));
        const step = Math.max(1, ...map);
        if (map.length > part.width || input.length % step) throw new Error('Invalid ROM interleave layout.');
        words = Math.max(words, input.length / step);
        lanes.push({ input, map, step });
      }
      if (words * part.width > limit - size) throw new Error('Interleaved arcade ROM exceeds the core size limit.');
      bytes = Buffer.alloc(words * part.width);
      for (const { input, map, step } of lanes) {
        for (const [lane, index] of map.entries()) {
          if (index === 0) continue;
          for (let src = index - 1, dst = lane; src < input.length; src += step, dst += part.width) {
            bytes[dst] = input[src];
          }
        }
      }
    } else {
      bytes = await materialize(part);
    }
    size += bytes.length;
    if (size > limit) throw new Error('Assembled arcade ROM exceeds the core size limit.');
    chunks.push(bytes);
  }
  const output = Buffer.concat(chunks, size);
  for (const patch of recipe.xorPatches ?? []) {
    signal.throwIfAborted();
    const mask = Buffer.from(patch.bytes, 'hex');
    if (patch.offset < 0 || patch.offset + mask.length > size) {
      throw new Error('Arcade ROM patch exceeds the assembled ROM size.');
    }
    for (let i = 0; i < mask.length; i++) output[patch.offset + i] ^= mask[i];
  }
  if (!size || (recipe.size && recipe.size !== size) ||
      (recipe.crc32 && recipe.crc32 !== checksum(output)) ||
      (recipe.md5 && recipe.md5 !== createHash('md5').update(output).digest('hex')) ||
      (recipe.sha256 && recipe.sha256 !== createHash('sha256').update(output).digest('hex'))) {
    throw new Error('Assembled arcade ROM failed its recipe size or checksum.');
  }
  return output;
}

async function assembleNeoGeo(game, archive, signal) {
  const zip = await yauzl.openPromise(archive, { lazyEntries: true, autoClose: false });
  return withZip(zip, async source => {
    const names = ['prom', 'srom', 'm1rom', 'vroma0', 'vromb0', 'crom0'];
    const found = new Map();
    for await (const entry of source.eachEntry()) {
      signal.throwIfAborted();
      if (entry.fileName.endsWith('/')) continue;
      const name = fold(path.posix.basename(entry.fileName));
      if (!names.includes(name)) {
        if (/^(?:crom|vroma|vromb)[1-9][0-9]*$/.test(name)) {
          throw new Error('This Darksoft set uses additional ROM segments.');
        }
        continue;
      }
      if (found.has(name)) throw new Error(`Darksoft ZIP contains multiple ${name} files.`);
      found.set(name, entry);
    }

    if (!found.get('prom')?.uncompressedSize || !found.get('crom0')?.uncompressedSize) {
      throw new Error('Darksoft ZIP is missing its program or sprite ROM.');
    }
    const sizes = names.map(name => found.get(name)?.uncompressedSize ?? 0);
    if (Math.max(sizes[0], 0x100000) + sizes[3] + sizes[4] + sizes[5] > NEO_SDRAM_LIMIT ||
        sizes.reduce((total, size) => total + size, 0x1000) > NEO_FILE_LIMIT) {
      throw new Error('This Neo Geo set exceeds the Game Bub memory limit.');
    }

    const parts = [];
    for (const name of names) {
      const entry = found.get(name);
      parts.push(entry ? await readEntry(source, entry, NEO_FILE_LIMIT, signal) : Buffer.alloc(0));
    }
    const offset = game.vrombOffset;
    if (offset > 0 && !parts[4].length && parts[3].length > offset) {
      parts[4] = parts[3].subarray(offset);
      parts[3] = parts[3].subarray(0, offset);
    }

    const header = Buffer.alloc(0x1000);
    header.write('NEO', 0, 'ascii');
    header[3] = 1;
    for (const [index, part] of parts.entries()) header.writeUInt32LE(part.length, 4 + index * 4);
    header.write(game.title.replace(/[^\x00-\x7f]/g, '').slice(0, 32), 0x2c, 'ascii');
    header.write('MVSC', 0x7c, 'ascii');
    header.writeUInt32LE(game.config, 0x80);
    return Buffer.concat([header, ...parts]);
  });
}

async function inspectFolder(folder) {
  try {
    const info = await fs.lstat(folder);
    if (!info.isDirectory()) throw new Error(`Expected a real directory at ${folder}.`);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

async function createFolder(folder) {
  if (!await inspectFolder(folder)) await fs.mkdir(folder);
}

async function namesIn(folder) {
  if (!await inspectFolder(folder)) return new Set();
  return new Set((await fs.readdir(folder)).map(fold));
}

function arcadeRecipe(core) {
  const key = fold(core.id);
  return Object.hasOwn(recipes, key) ? recipes[key] : null;
}

async function arcadePlan(card, core, folder) {
  const data = arcadeRecipe(core);
  if (!data) return null;
  const mode = data.mode ?? 'rom';
  const output = path.join(card.root, mode === 'inputs' ? 'arcade-inputs' : 'roms');
  const destination = path.join(output, data.folder);
  const installed = await inspectFolder(output) ? await namesIn(destination) : new Set();
  let missing = data.games.filter(game => !installed.has(fold(game.file)) ||
    (mode === 'inputs' && game.zips.some(zip => !installed.has(fold(zip)))));
  let needsSets = false;
  if (mode === 'darksoft') {
    // Neo Geo sets have no download source. Only sets the user put on the card can be converted.
    const inputs = path.join(card.root, 'arcade-inputs');
    const staged = await inspectFolder(inputs) ? await namesIn(path.join(inputs, data.folder)) : new Set();
    missing = missing.filter(game => staged.has(fold(game.archive)));
    needsSets = !missing.length && ![...installed].some(name => name.endsWith('.neo'));
  }
  const prom = fold(core.id) === 'alanswx.mcr' && folder && coreId(folder) &&
    await inspectFolder(path.join(card.root, 'cores')) &&
    !(await namesIn(path.join(card.root, 'cores', folder))).has(MCR_PROM.name);
  return {
    destination, limit: data.limit, mode, missing, stagedFolder: data.stagedFolder,
    prom: Boolean(prom), total: data.games.length, needsSets,
  };
}

async function writeArcadeFile(card, folder, file, bytes, signal) {
  if (!segment(file)) throw new Error('Invalid arcade ROM filename.');
  signal.throwIfAborted();
  await assertCard(card);
  await createFolder(path.dirname(folder));
  await createFolder(folder);
  if ((await namesIn(folder)).has(fold(file))) return false;
  const staging = path.join(card.root, '.gamebub-core-sync');
  await createFolder(staging);
  const temporary = path.join(staging, `arcade-${randomUUID()}.tmp`);
  try {
    await fs.writeFile(temporary, bytes, { flag: 'wx', flush: true, signal });
    signal.throwIfAborted();
    await assertCard(card);
    if ((await namesIn(folder)).has(fold(file))) return false;
    await fs.rename(temporary, path.join(folder, file));
    return true;
  } finally {
    // The card may have been unplugged while writing the temporary file.
    await fs.rm(temporary, { force: true }).catch(() => {});
  }
}

async function stageArcadeInputs(card, plan, game, downloader, signal, report) {
  const existing = await namesIn(plan.destination);
  for (const name of game.zips) {
    if (existing.has(fold(name))) continue;
    const archive = await downloader.archive(name, report);
    await writeArcadeFile(card, plan.destination, name, await fs.readFile(archive, { signal }), signal);
  }
  await writeArcadeFile(card, plan.destination, game.file, Buffer.from(game.mra, 'utf8'), signal);
}

async function findStagedArchive(card, stagedFolder, name) {
  if (!segment(name)) return null;
  const inputs = path.join(card.root, 'arcade-inputs');
  const folder = path.join(inputs, stagedFolder);
  if (!await inspectFolder(inputs) || !await inspectFolder(folder)) return null;
  const entry = (await fs.readdir(folder, { withFileTypes: true })).find(candidate =>
    candidate.isFile() && fold(candidate.name) === fold(name));
  return entry ? path.join(folder, entry.name) : null;
}

async function syncArcade(card, core, folder, downloader, signal, report) {
  const result = { count: 0, issues: [] };
  const plan = await arcadePlan(card, core, folder);
  if (plan?.needsSets) {
    result.issues.push('No game sets found. Copy your own Darksoft-format ZIPs to /arcade-inputs/NeoGeo, ' +
      'or finished .neo files to /roms/NeoGeo.');
  }
  if (!plan || (!plan.missing.length && !plan.prom)) return result;
  if (plan.mode !== 'darksoft' && !plan.stagedFolder) {
    try {
      report('Loading MiSTer arcade ROM index');
      await downloader.ready();
    } catch (error) {
      if (signal.aborted) return result;
      return { ...result, issues: [`MiSTer arcade ROM database: ${error.message}`] };
    }
  }
  const getArchive = plan.stagedFolder ? async (name, report) =>
    await findStagedArchive(card, plan.stagedFolder, name) ?? downloader.archive(name, report) :
    downloader.archive;
  let prom = plan.prom;
  for (const [index, game] of plan.missing.entries()) {
    if (signal.aborted) return result;
    const gameProgress = phase => report(`Arcade ${index + 1}/${plan.missing.length} · ${phase}`);
    try {
      if (plan.mode === 'inputs') {
        await stageArcadeInputs(card, plan, game, downloader, signal, gameProgress);
        result.inputs = (result.inputs ?? 0) + 1;
        continue;
      }
      if (plan.mode === 'darksoft') {
        gameProgress(`Preparing ${game.file}`);
        const archive = await findStagedArchive(card, path.basename(plan.destination), game.archive);
        if (!archive) throw new Error(`${game.archive} is no longer a readable file in /arcade-inputs.`);
        const bytes = await assembleNeoGeo(game, archive, signal);
        if (await writeArcadeFile(card, plan.destination, game.file, bytes, signal)) result.count++;
        continue;
      }

      const pool = await openRomPool(game.zips, getArchive, signal, gameProgress);
      try {
        gameProgress(`Preparing ${game.file}`);
        const data = await assembleArcadeRom(game, pool.read, plan.limit, signal);
        if (await writeArcadeFile(card, plan.destination, game.file, data, signal)) result.count++;
        if (prom) {
          const bytes = await pool.read(MCR_PROM, MCR_PROM.size).catch(() => null);
          if (bytes) {
            result.promInstalled = await writeArcadeFile(card, path.join(card.root, 'cores', folder),
              MCR_PROM.name, bytes, signal);
            prom = false;
          }
        }
      } finally {
        pool.close();
      }
    } catch (error) {
      if (signal.aborted) return result;
      await assertCard(card);
      result.issues.push(`${game.file}: ${error.message}`);
    }
  }
  if (prom && !signal.aborted) {
    try {
      const pool = await openRomPool(MCR_PROM_ARCHIVES, downloader.archive, signal, report);
      try {
        const bytes = await pool.read(MCR_PROM, MCR_PROM.size);
        result.promInstalled = await writeArcadeFile(card, path.join(card.root, 'cores', folder),
          MCR_PROM.name, bytes, signal);
      } finally {
        pool.close();
      }
    } catch (error) {
      if (signal.aborted) return result;
      await assertCard(card);
      result.issues.push('MCR needs the 32-byte SSIO timing PROM at /cores/alanswx.MCR/ssio.prom.');
    }
  }
  return result;
}

module.exports = { ARCADE_DB_URL, arcadePlan, arcadeRecipe, assembleArcadeRom, createArcadeDownloader, syncArcade };
