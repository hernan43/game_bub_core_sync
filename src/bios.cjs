const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { request, readResponse, fold, segment, httpsUrl } = require('./catalog.cjs');

// Same bios_db as Update All, using the maintainer's uncompressed index.
// Each entry binds a Game Bub destination to a verified MiSTer source and revision.
const BIOS_DB_URL = 'https://raw.githubusercontent.com/ajgowans/BiosDB_MiSTer/db/bios_db.json';
const MAX_BYTES = 8 * 1024 * 1024;
const recipes = {
  'apolkosnik.3do': [
    ['bios.bin', '3DO/boot.rom', 'f47264dd47fe30f73ab3c010015c155b'],
    ['kanji.rom', '3DO/kanji.rom', 'c23fb5d5e6bb1c240d02cf968972be37'],
  ],
  'alanswx.appleiigs': [
    ['rom3.rom', 'Apple-IIgs/boot.rom', 'ba89edf2729a28a17cd9e0f7a0ac9a39'],
    ['rom01.rom', 'Apple-IIgs/boot1.rom', '20a0334c447cb069a040ae5be1d938df'],
  ],
  'retro-bub.lynx': [
    ['lynxboot.img', 'AtariLynx/boot.rom', 'fcd403db69f54290b51035d82f835e7b'],
  ],
  'danifunker.maclc': [
    ['MacLC.rom', 'MacLC/boot0.rom', 'd873ea4ccdede773660787d9261ff267'],
  ],
  'jeremy.nes': [
    ['fds_bios.bin', 'NES/boot0.rom', 'ca30b50f880eb660a320674ed365ef7a'],
  ],
  'jeremy.psx': [
    ['bios_us.bin', 'PSX/boot.rom', '1e68c231d0896b7eadcad1d7d8e76129'],
    ['bios_jp.bin', 'PSX/boot1.rom', '8e4c14f567745eff2f0408c8129f72a6'],
    ['bios_eu.bin', 'PSX/boot2.rom', 'b9d9a0286c33dc6b7237bb13cd46fdee'],
  ],
  'retro-bub.saturn': [
    ['bios.bin', 'Saturn/boot.rom', '0306c0e408d6682dd2d86324bd4ac661'],
  ],
  'toadym.wonderswan': [
    ['boot.rom', 'WonderSwan/boot.rom', '54b915694731cc22e07d3fb8a00ee2db'],
    ['boot1.rom', 'WonderSwan/boot1.rom', '880893bd5a7d53fff826bd76a83d566e'],
  ],
  // The Game Bub core prompts for these three files at launch.
  'yank.neogeo': [
    ['sp-s2.sp1', 'NEOGEO/sp-s2.sp1', '2968f59f44bf328639aa79391aeeeab4', 'System BIOS'],
    ['sfix.sfix', 'NEOGEO/sfix.sfix', 'aa2b5d0eae4158ffc0d7d63481c7830b', 'System SFIX'],
    ['000-lo.lo', 'NEOGEO/000-lo.lo', 'fc7599f3f871578fe9a0453662d1c966', 'Zoom Table'],
  ],
};

const manualSetup = {
  'apolkosnik.minimig': 'Provide a Kickstart ROM and select it when the core starts.',
  'apolkosnik.minimig040': 'Provide a compatible Kickstart ROM and select it when the core starts.',
  'toadym.pcenginecd': 'Place your Japanese Super CD-ROM System Version 3.0 BIOS in the core folder as cd_bios.rom.',
  'alanswx.colecovision': 'Place an 8 KiB ColecoVision OS-7 BIOS in the core folder as coleco.rom.',
};

async function biosPlan(folder, id) {
  const key = fold(id);
  const entries = await fs.readdir(folder, { withFileTypes: true });
  const present = new Map(entries.map(entry => [fold(entry.name), entry]));
  const missing = [];
  const manual = [];
  let files = [];
  const metadata = present.get('files.json');
  if (metadata?.isFile()) {
    const filename = path.join(folder, metadata.name);
    const stat = await fs.lstat(filename);
    if (stat.isFile() && stat.size <= 256 * 1024) {
      try {
        const contents = JSON.parse(await fs.readFile(filename, 'utf8'));
        if (Array.isArray(contents?.files)) files = contents.files;
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
      }
    }
  }

  const matched = new Set();
  const mappings = Object.hasOwn(recipes, key) ? recipes[key] : [];
  for (const [name, source, md5, label] of mappings) {
    const file = files.find(entry => entry?.read_only === true && (label ?
      entry.user_selected === true && !entry.filename && entry.label === label &&
        Array.isArray(entry.extensions) && entry.extensions.some(ext =>
          typeof ext === 'string' && fold(ext) === name.split('.').pop()) :
      !entry.user_selected && typeof entry.filename === 'string' && fold(entry.filename) === fold(name)));
    if (!file) continue;
    matched.add(file);
    if (key === 'yank.neogeo' && label === 'System BIOS' && present.get('uni-bios.rom')?.isFile()) continue;
    const destination = file.filename || name;
    if (!present.has(fold(destination))) missing.push({ name: destination, source: `games/${source}`, md5 });
    else if (!present.get(fold(destination)).isFile()) manual.push(`Check ${destination} on the card.`);
  }

  const knownManual = Object.hasOwn(manualSetup, key) ? manualSetup[key] : null;
  const knownFile = key === 'toadym.pcenginecd' ? 'cd_bios.rom' :
    key === 'alanswx.colecovision' ? 'coleco.rom' : null;
  if (knownManual && (!knownFile || !present.get(knownFile)?.isFile())) {
    manual.push(knownManual);
  } else if (!knownManual) {
    for (const file of files) {
      if (!file || matched.has(file) || typeof file.label !== 'string' ||
          !/\bbios\b|\bboot rom\b|\bkickstart\b/i.test(file.label)) continue;
      if (segment(file.filename) && present.get(fold(file.filename))?.isFile()) continue;
      manual.push(`See the release notes for ${file.label}${segment(file.filename) ? ` (${file.filename})` : ''}.`);
    }
  }
  if (mappings.length && !files.length) manual.push('Check the release notes for BIOS setup.');
  return { missing, manual: [...new Set(manual)] };
}

function isBiosHost(url) {
  return url.hostname === 'archive.org' || url.hostname.endsWith('.archive.org');
}

function createBiosDownloader(signal, fetcher = fetch) {
  let index;
  const pending = new Map();

  async function loadIndex() {
    const response = await request(BIOS_DB_URL, {
      allowed: url => url.href === BIOS_DB_URL,
      signal: AbortSignal.any([signal, AbortSignal.timeout(20000)]),
      fetcher,
    });
    const database = JSON.parse((await readResponse(response, MAX_BYTES)).toString('utf8'));
    if (database.db_id !== 'bios_db' || !database.files || typeof database.files !== 'object' ||
        Array.isArray(database.files)) throw new Error('MiSTer returned an invalid BIOS database.');
    return database.files;
  }

  async function getFile(item) {
    index ??= loadIndex();
    const entries = await index;
    const entry = Object.hasOwn(entries, item.source) ? entries[item.source] : null;
    if (!entry || typeof entry.hash !== 'string' || entry.hash.toLowerCase() !== item.md5 ||
        !Number.isSafeInteger(entry.size) || entry.size < 1 || entry.size > MAX_BYTES ||
        typeof entry.url !== 'string' || !isBiosHost(httpsUrl(entry.url))) {
      throw new Error('The database has no matching verified BIOS revision.');
    }
    const response = await request(entry.url, {
      allowed: isBiosHost,
      signal: AbortSignal.any([signal, AbortSignal.timeout(90000)]),
      fetcher,
    });
    const bytes = await readResponse(response, entry.size);
    if (bytes.length !== entry.size || createHash('md5').update(bytes).digest('hex') !== item.md5) {
      throw new Error('The download failed BIOS size or MD5 verification.');
    }
    return bytes;
  }

  return async item => {
    const key = `${item.source}|${item.md5}`;
    if (!pending.has(key)) pending.set(key, getFile(item));
    return pending.get(key);
  };
}

async function fetchMissingBios(plan, getFile, signal, report) {
  const files = new Map();
  const issues = [...plan.manual];
  for (const item of plan.missing) {
    signal.throwIfAborted();
    report(`Downloading BIOS · ${item.name}`);
    try {
      files.set(item.name, await getFile(item));
    } catch (error) {
      signal.throwIfAborted();
      issues.push(`${item.name}: ${error.message}`);
    }
  }
  return { files, issues };
}

module.exports = { BIOS_DB_URL, biosPlan, createBiosDownloader, fetchMissingBios };
