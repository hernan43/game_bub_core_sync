const fs = require('node:fs/promises');
const { createReadStream, createWriteStream } = require('node:fs');
const path = require('node:path');
const { Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { crc32 } = require('node:zlib');
const yauzl = require('yauzl');
const { coreId, segment, fold } = require('./catalog.cjs');

const MAX_UNPACKED = 512 * 1024 * 1024;
const MAX_ENTRIES = 10000;
const MAX_METADATA = 256 * 1024;
const STATE_FOLDER = '.gamebub-core-sync';
// Kept inside each core folder so it moves, and is replaced, together with the core.
const RELEASE_FILE = '.core-sync-release.json';

async function statIfPresent(file) {
  try {
    return await fs.lstat(file);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function directoryIfPresent(file) {
  const stat = await statIfPresent(file);
  if (stat && !stat.isDirectory()) throw new Error(`Expected a real directory at ${file}.`);
  return stat;
}

async function ensureDirectory(file) {
  if (!await directoryIfPresent(file)) await fs.mkdir(file);
}

async function fileJson(file) {
  const stat = await statIfPresent(file);
  if (!stat?.isFile() || stat.size > MAX_METADATA) throw new Error('Missing or invalid core.json.');
  return JSON.parse(await fs.readFile(file, 'utf8'));
}

async function readInstalledCore(folder, id) {
  const config = await fileJson(path.join(folder, 'core.json'));
  if (typeof config?.metadata?.id !== 'string' || fold(config.metadata.id) !== fold(id) ||
      !Array.isArray(config.bitstreams) || !config.bitstreams.length) {
    throw new Error('Invalid installed core metadata.');
  }
  for (const bit of config.bitstreams) {
    if (typeof bit?.filename !== 'string' || bit.filename.split('/').some(part => !segment(part))) {
      throw new Error('Invalid installed bitstream path.');
    }
    const stat = await statIfPresent(path.join(folder, bit.filename));
    if (!stat?.isFile() || !stat.size) throw new Error('Missing installed bitstream.');
  }
  return config.metadata;
}

function metadataVersion(metadata) {
  return typeof metadata.version === 'string' ? metadata.version.trim() : '';
}

function releaseRecord(core, version) {
  return {
    schema: 1, version, listing: core.key ?? null, tag: core.tag ?? null, url: core.url ?? null,
    sha256: core.digest ?? null, publishedAt: core.publishedAt || null,
  };
}

async function readRelease(folder, version) {
  try {
    const record = await fileJson(path.join(folder, RELEASE_FILE));
    // A different version means the core was replaced outside the app.
    return record?.schema === 1 && record.version === version ? record : null;
  } catch {
    return null;
  }
}

function compareRelease(record, core) {
  const latest = releaseRecord(core, core.version);
  // Another repository's listing of the same core ID says nothing about this one.
  if (record.listing !== latest.listing) return null;
  if (record.sha256 && latest.sha256 ? record.sha256 === latest.sha256 :
    record.tag === latest.tag && record.url === latest.url) return 0;
  // An older cached catalog must not offer a downgrade.
  return Date.parse(record.publishedAt) > Date.parse(latest.publishedAt) ? 1 : -1;
}

function tagDisagrees(core) {
  const numbers = value => /^v?(\d+(?:\.\d+)*)/i.exec(value ?? '')?.[1];
  const tag = numbers(core.tag);
  const version = numbers(core.version);
  return Boolean(tag && version) && compareVersions(tag, version) !== 0;
}

async function openCard(folder) {
  const root = await fs.realpath(folder);
  if (fold(path.basename(root)) === 'cores') {
    throw new Error('Choose the SD card root, one level above the cores folder.');
  }
  const stat = await directoryIfPresent(root);
  if (!stat) throw new Error('The selected folder is unavailable.');
  const card = { root, dev: stat.dev, ino: stat.ino };
  return card;
}

async function assertCard(card) {
  const stat = await directoryIfPresent(card.root);
  if (!stat || stat.ino !== card.ino || stat.dev !== card.dev) {
    throw new Error('The SD card changed or disconnected. Select it again before syncing.');
  }
}

async function inspectCard(card) {
  await assertCard(card);
  const cores = path.join(card.root, 'cores');
  const installed = [];
  if (await directoryIfPresent(cores)) {
    for (const entry of await fs.readdir(cores, { withFileTypes: true })) {
      if (!coreId(entry.name)) continue;
      const core = { folder: entry.name, id: entry.name, name: entry.name, version: '', valid: false, release: null };
      if (entry.isDirectory()) {
        try {
          const metadata = await readInstalledCore(path.join(cores, entry.name), entry.name);
          core.name = typeof metadata.name === 'string' ? metadata.name : core.id;
          core.version = metadataVersion(metadata);
          core.release = await readRelease(path.join(cores, entry.name), core.version);
          core.valid = true;
        } catch {
          // An incomplete folder is shown as a repair candidate.
        }
      }
      installed.push(core);
    }
  }
  await assertCard(card);
  const state = path.join(card.root, STATE_FOLDER);
  const interrupted = Boolean(await directoryIfPresent(state)) &&
    (await fs.readdir(state)).some(name => name.startsWith('txn-') && coreId(name.slice(4)));
  return { root: card.root, installed, interrupted };
}

function compareVersions(a, b) {
  if (!a || !b) return null;
  const version = /^v?(\d+(?:\.\d+)*)(?:-([\w.-]+))?(?:\+[\w.-]+)?$/i;
  const left = a.match(version);
  const right = b.match(version);
  if (!left || !right) return a === b ? 0 : null;
  const numbersA = left[1].split('.').map(BigInt);
  const numbersB = right[1].split('.').map(BigInt);
  for (let i = 0; i < Math.max(numbersA.length, numbersB.length); i++) {
    const x = numbersA[i] ?? 0n;
    const y = numbersB[i] ?? 0n;
    if (x !== y) return x > y ? 1 : -1;
  }
  if (left[2] === right[2]) return 0;
  if (!left[2] || !right[2]) return left[2] ? -1 : 1;
  const partsA = left[2].split('.');
  const partsB = right[2].split('.');
  for (let i = 0; i < Math.max(partsA.length, partsB.length); i++) {
    const x = partsA[i];
    const y = partsB[i];
    if (x === y) continue;
    if (x === undefined || y === undefined) return x === undefined ? -1 : 1;
    const numericA = /^\d+$/.test(x);
    const numericB = /^\d+$/.test(y);
    if (numericA && numericB) {
      if (BigInt(x) === BigInt(y)) continue;
      return BigInt(x) > BigInt(y) ? 1 : -1;
    }
    if (numericA !== numericB) return numericA ? -1 : 1;
    return x > y ? 1 : -1;
  }
  return 0;
}

function statusFor(core, card) {
  if (!card) return 'no-card';
  const matches = card.installed.filter(item => fold(item.id) === fold(core.id));
  if (matches.length > 1) return 'conflict';
  const local = matches[0];
  if (!local) return 'available';
  if (!local.valid) return 'repair';
  const comparison = compareVersions(local.version, core.version);
  if (comparison === 1) return 'newer';
  if (comparison === -1) return 'update';
  // Publishers sometimes ship a new release without raising the version inside it.
  const release = local.release ? compareRelease(local.release, core) : null;
  if (release !== null) return { '-1': 'update', 0: 'current', 1: 'newer' }[release];
  if (comparison === null) return 'unknown';
  return !local.release && tagDisagrees(core) ? 'verify' : 'current';
}

async function extractCore(archive, stage, core, target, signal) {
  const zip = await yauzl.openPromise(archive, { lazyEntries: true, autoClose: false });
  const files = new Map();
  const paths = new Map();
  let total = 0;
  try {
    if (zip.entryCount > MAX_ENTRIES) throw new Error('The archive contains too many entries.');
    const prefix = `${core.corePath}/`;
    for await (const entry of zip.eachEntry()) {
      signal.throwIfAborted();
      if (!entry.fileName.startsWith(prefix)) continue;
      const relative = entry.fileName.slice(prefix.length);
      if (!relative) continue;
      const isDirectory = relative.endsWith('/');
      const parts = (isDirectory ? relative.slice(0, -1) : relative).split('/');
      if (parts.length > 24 || parts.some(part => !segment(part) || part.length > 255)) {
        throw new Error(`Archive contains an invalid SD-card path: ${entry.fileName}`);
      }
      const type = (entry.externalFileAttributes >>> 16) & 0o170000;
      if (type && type !== (isDirectory ? 0o040000 : 0o100000)) {
        throw new Error(`Archive contains a link or special file: ${entry.fileName}`);
      }
      for (let i = 1; i <= parts.length; i++) {
        const partial = parts.slice(0, i).join('/');
        const folder = i < parts.length || isDirectory;
        const key = fold(partial);
        const prior = paths.get(key);
        if (prior && (prior.relative !== partial || !prior.folder || !folder)) {
          throw new Error(`Archive contains conflicting paths: ${entry.fileName}`);
        }
        if (!prior) paths.set(key, { relative: partial, folder });
      }
      if (isDirectory) continue;
      total += entry.uncompressedSize;
      if (!Number.isSafeInteger(total) || total > MAX_UNPACKED) {
        throw new Error('The unpacked core exceeds the supported size.');
      }
      files.set(parts.join('/'), entry);
    }

    if (!files.has('core.json') || files.get('core.json').uncompressedSize > MAX_METADATA) {
      throw new Error('The selected core package is missing a valid core.json.');
    }
    for (const { relative, folder } of paths.values()) {
      if (folder) await fs.mkdir(path.join(stage, relative), { recursive: true });
    }
    for (const [relative, entry] of files) {
      signal.throwIfAborted();
      let crc = 0;
      const checksum = new Transform({
        transform(chunk, _encoding, callback) {
          crc = crc32(chunk, crc);
          callback(null, chunk);
        },
        flush(callback) {
          callback(crc === entry.crc32 ? null : new Error(`Corrupt ZIP entry: ${relative}`));
        },
      });
      const input = await zip.openReadStreamPromise(entry);
      await pipeline(input, checksum, createWriteStream(path.join(stage, relative), {
        flags: 'wx', flush: true,
      }), { signal });
    }

    const config = await fileJson(path.join(stage, 'core.json'));
    if (config?.metadata?.id !== core.id ||
        (core.version && metadataVersion(config.metadata) !== core.version)) {
      throw new Error('The package core ID or version differs from the catalog.');
    }
    if (!Array.isArray(config.bitstreams) || !config.bitstreams.some(bit => bit?.target === target) ||
        config.bitstreams.some(bit => !bit || !files.has(bit.filename) ||
          files.get(bit.filename).uncompressedSize < 1)) {
      throw new Error('The package is missing a declared bitstream or does not support this hardware.');
    }
    return paths;
  } finally {
    zip.close();
  }
}

async function copyLocalFiles(source, stage, packaged, signal, prefix = '') {
  const siblings = new Set();
  for (const entry of await fs.readdir(source, { withFileTypes: true })) {
    signal.throwIfAborted();
    const key = fold(entry.name);
    const from = path.join(source, entry.name);
    if (siblings.has(key) || !segment(entry.name) || (!entry.isDirectory() && !entry.isFile())) {
      throw new Error(`Cannot preserve the existing SD-card path: ${from}`);
    }
    siblings.add(key);
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    const match = packaged.get(fold(relative));
    if (match && match.folder !== entry.isDirectory()) {
      throw new Error(`A package path conflicts with an existing SD-card path: ${relative}`);
    }
    const output = match?.relative ?? relative;
    const to = path.join(stage, output);
    if (entry.isDirectory()) {
      if (!match) await fs.mkdir(to);
      await copyLocalFiles(from, stage, packaged, signal, output);
    } else if (!match) {
      await pipeline(createReadStream(from), createWriteStream(to, { flags: 'wx', flush: true }), { signal });
    }
  }
}

async function recoverCard(card) {
  await assertCard(card);
  const state = path.join(card.root, STATE_FOLDER);
  if (!await directoryIfPresent(state)) return;
  const cores = path.join(card.root, 'cores');
  await directoryIfPresent(cores);
  for (const entry of await fs.readdir(state, { withFileTypes: true })) {
    if (!entry.name.startsWith('txn-') || !coreId(entry.name.slice(4))) continue;
    const transaction = path.join(state, entry.name);
    await directoryIfPresent(transaction);
    const old = path.join(transaction, 'old');
    const staged = path.join(transaction, 'new');
    const destination = path.join(cores, entry.name.slice(4));
    if (await directoryIfPresent(old)) {
      if (!await directoryIfPresent(destination)) {
        await ensureDirectory(cores);
        await fs.rename(old, destination);
      } else {
        try {
          await readInstalledCore(destination, entry.name.slice(4));
        } catch {
          throw new Error(`The replacement core at ${destination} is incomplete. The previous core is available at ${old}.`);
        }
      }
    }
    await fs.rm(staged, { recursive: true, force: true });
    await fs.rm(old, { recursive: true, force: true });
    await fs.rmdir(transaction);
  }
}

const installableStatuses = new Set(['available', 'update', 'repair', 'verify']);

function canInstallCore(status, updateUnknownVersions) {
  return installableStatuses.has(status) || (status === 'unknown' && updateUnknownVersions);
}

async function installCore(card, core, archive, target, signal, progress = () => {}, {
  addBios, updateUnknownVersions = false,
} = {}) {
  signal.throwIfAborted();
  const snapshot = await inspectCard(card);
  if (snapshot.interrupted || !canInstallCore(statusFor(core, snapshot), updateUnknownVersions)) {
    throw new Error('The card state changed. Rescan or recover the card before retrying.');
  }
  const folder = snapshot.installed.find(item => fold(item.id) === fold(core.id))?.folder ?? core.id;
  let bios;
  let version;
  await replaceCoreFolder(card, folder, signal, async (stage, existing) => {
    progress('Verifying and writing core files');
    const packaged = await extractCore(archive, stage, core, target, signal);
    if (existing) {
      progress('Preserving existing card files');
      await copyLocalFiles(existing, stage, packaged, signal);
    }
    const { metadata } = await fileJson(path.join(stage, 'core.json'));
    await fs.writeFile(path.join(stage, RELEASE_FILE),
      JSON.stringify(releaseRecord(core, metadataVersion(metadata))), { flush: true, signal });
    if (addBios) {
      bios = await addBios(stage);
      await writeBiosFiles(stage, bios.files, signal);
    }
  }, async destination => {
    version = metadataVersion(await readInstalledCore(destination, core.id));
    if (core.version && version !== core.version) {
      throw new Error(`Card reports ${version || 'an unknown version'} after installing ${core.version}.`);
    }
  });
  return { ...(bios ?? {}), version };
}

async function installBios(card, installed, signal, progress, addBios) {
  await assertCard(card);
  const destination = path.join(card.root, 'cores', installed.folder);
  await directoryIfPresent(path.dirname(destination));
  await directoryIfPresent(destination);
  const bios = await addBios(destination);
  if (!bios.files.size) return bios;

  await replaceCoreFolder(card, installed.folder, signal, async (stage, existing) => {
    if (!existing) throw new Error('The installed core folder disappeared.');
    progress('Staging BIOS files');
    await copyLocalFiles(existing, stage, new Map(), signal);
    const present = new Set((await fs.readdir(stage)).map(fold));
    for (const name of bios.files.keys()) {
      if (present.has(fold(name))) bios.files.delete(name);
    }
    await writeBiosFiles(stage, bios.files, signal);
  });
  return bios;
}

async function writeBiosFiles(stage, files, signal) {
  for (const [name, bytes] of files) {
    signal.throwIfAborted();
    await fs.writeFile(path.join(stage, name), bytes, { flag: 'wx', flush: true, signal });
  }
}

async function replaceCoreFolder(card, folder, signal, prepare, verify) {
  signal.throwIfAborted();
  await assertCard(card);
  const cores = path.join(card.root, 'cores');
  const state = path.join(card.root, STATE_FOLDER);
  const destination = path.join(cores, folder);
  await ensureDirectory(cores);
  const existing = await directoryIfPresent(destination);
  await ensureDirectory(state);
  const transaction = path.join(state, `txn-${folder}`);
  const stage = path.join(transaction, 'new');
  const backup = path.join(transaction, 'old');
  await fs.mkdir(transaction);
  let backedUp = false;
  let placed = false;
  let committed = false;
  try {
    await fs.mkdir(stage);
    await prepare(stage, existing ? destination : null);
    signal.throwIfAborted();
    await assertCard(card);
    if (existing) {
      await fs.rename(destination, backup);
      backedUp = true;
    } else if (await statIfPresent(destination)) {
      throw new Error('A core folder appeared during the install. Rescan the card and retry.');
    }
    await fs.rename(stage, destination);
    placed = true;
    if (verify) await verify(destination);
    committed = true;
  } catch (error) {
    await assertCard(card);
    try {
      if (placed) await fs.rename(destination, stage);
      if (backedUp) await fs.rename(backup, destination);
    } catch {
      throw new Error(`The install could not be rolled back. Check ${transaction}. ${error.message}`);
    }
    try {
      await fs.rm(transaction, { force: true, recursive: true });
    } catch {
      throw new Error(`${error.message} Temporary files remain on the card. Run recovery before retrying.`);
    }
    throw error;
  } finally {
    if (committed) {
      // Leave the transaction for recovery if card removal interrupts cleanup.
      await fs.rm(transaction, { force: true, recursive: true }).catch(() => {});
    }
  }
}

module.exports = { openCard, assertCard, inspectCard, recoverCard, installCore, installBios, canInstallCore, statusFor, compareVersions };
