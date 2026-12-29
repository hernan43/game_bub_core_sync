const { app, BrowserWindow, dialog, ipcMain, nativeTheme, shell } = require('electron');
const { mkdirSync } = require('node:fs');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { fetchCatalog, parseCatalog, fold, download } = require('./catalog.cjs');
const {
  openCard, inspectCard, recoverCard, statusFor, installCore, installBios, canInstallCore,
} = require('./install.cjs');
const { biosPlan, createBiosDownloader, fetchMissingBios } = require('./bios.cjs');
const { GUIDE_URL, fetchFirmware } = require('./firmware.cjs');
const { arcadePlan, arcadeRecipe, createArcadeDownloader, syncArcade } = require('./arcade.cjs');

const localPage = path.join(__dirname, 'index.html');
const themeBackgrounds = { light: '#f6f6fa', dark: '#13111c' };
let pageUrl;
let theme;
let themeWrite = Promise.resolve();
let window;
let card;
let catalog;
let refreshing = false;
let controller;
let closeAfterSync = false;
let firmware = [];

function createWindow() {
  const url = pathToFileURL(localPage);
  url.hash = theme;
  pageUrl = url.href;
  nativeTheme.themeSource = theme;
  window = new BrowserWindow({
    title: 'Game Bub Core Sync', width: 1100, height: 760,
    minWidth: 760, minHeight: 580, autoHideMenuBar: true,
    backgroundColor: themeBackgrounds[theme],
    webPreferences: { preload: path.join(__dirname, 'preload.cjs'), sandbox: true },
  });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', event => event.preventDefault());
  window.on('close', event => {
    if (!controller) return;
    event.preventDefault();
    closeAfterSync = true;
    controller.abort();
  });
  window.on('closed', () => { window = null; });
  window.loadFile(localPage, { hash: theme });
}

function handle(channel, action, { duringSync = false } = {}) {
  ipcMain.handle(channel, async (event, ...args) => {
    if (event.sender !== window?.webContents || event.senderFrame?.url !== pageUrl) {
      throw new Error('This action is only available from the app window.');
    }
    if (controller && !duringSync) throw new Error('Wait for the current sync to finish.');
    return action(...args);
  });
}

function emitProgress(update) {
  window?.webContents.send('sync:progress', update);
}

function themeFile() {
  return path.join(app.getPath('userData'), 'color-theme');
}

async function readTheme() {
  try {
    const saved = (await fs.readFile(themeFile(), 'utf8')).trim();
    if (Object.hasOwn(themeBackgrounds, saved)) return saved;
  } catch (error) {
    if (error.code !== 'ENOENT') console.warn('Unable to read color theme:', error.message);
  }
  return nativeTheme.shouldUseDarkColors ? 'dark' : 'light';
}

handle('preference:theme', async selected => {
  if (typeof selected !== 'string' || !Object.hasOwn(themeBackgrounds, selected)) {
    throw new Error('Invalid color theme.');
  }
  const save = themeWrite.then(async () => {
    const temporary = `${themeFile()}.tmp`;
    await fs.writeFile(temporary, selected);
    await fs.rename(temporary, themeFile());
    theme = selected;
    nativeTheme.themeSource = selected;
    window?.setBackgroundColor(themeBackgrounds[selected]);
  });
  themeWrite = save.catch(() => {});
  await save;
}, { duringSync: true });

function firstSelectionMarker() {
  return path.join(app.getPath('userData'), 'initial-selection');
}

async function firstSelectionPending() {
  try {
    await fs.access(firstSelectionMarker());
    return false;
  } catch (error) {
    if (error.code !== 'ENOENT') console.warn('Unable to read first-run preference:', error.message);
    return true;
  }
}

handle('selection:initialized', async () => {
  const marker = firstSelectionMarker();
  await fs.mkdir(path.dirname(marker), { recursive: true });
  await fs.writeFile(marker, '');
});

function unknownUpdatesMarker() {
  return path.join(app.getPath('userData'), 'update-unknown-versions');
}

async function updateUnknownVersionsEnabled() {
  try {
    await fs.access(unknownUpdatesMarker());
    return true;
  } catch (error) {
    if (error.code !== 'ENOENT') console.warn('Unable to read the unknown-version preference:', error.message);
    return false;
  }
}

handle('preference:update-unknown', async enabled => {
  if (typeof enabled !== 'boolean') throw new Error('Invalid unknown-version preference.');
  const marker = unknownUpdatesMarker();
  if (enabled) {
    await fs.mkdir(path.dirname(marker), { recursive: true });
    await fs.writeFile(marker, '');
  } else {
    await fs.rm(marker, { force: true });
  }
});

handle('catalog:refresh', async () => {
  if (refreshing) throw new Error('The catalog is already refreshing.');
  refreshing = true;
  const cache = path.join(app.getPath('userData'), 'catalog.json');
  try {
    const result = await fetchCatalog();
    catalog = result.catalog;
    try {
      await fs.mkdir(path.dirname(cache), { recursive: true });
      await fs.writeFile(`${cache}.tmp`, JSON.stringify(result.document));
      await fs.rename(`${cache}.tmp`, cache);
    } catch (error) {
      console.warn('Unable to save catalog for offline browsing:', error.message);
    }
    return {
      catalog, online: true, firstSelectionPending: await firstSelectionPending(),
      updateUnknownVersions: await updateUnknownVersionsEnabled(),
    };
  } catch (error) {
    if (!catalog) {
      try {
        catalog = parseCatalog(JSON.parse(await fs.readFile(cache, 'utf8')));
      } catch {
        throw new Error(`Could not load cores.gamebub.net. Check your connection and try Refresh. ${error.message}`);
      }
    }
    return {
      catalog, online: false, firstSelectionPending: await firstSelectionPending(),
      updateUnknownVersions: await updateUnknownVersionsEnabled(),
    };
  } finally {
    refreshing = false;
  }
});

async function cardSnapshot(selected) {
  const state = await inspectCard(selected);
  state.statuses = Object.fromEntries((catalog?.cores ?? []).map(core => [core.key, statusFor(core, state)]));
  state.bios = {};
  for (const item of state.installed) {
    if (!item.valid || !catalog?.cores.some(core => fold(core.id) === fold(item.id))) continue;
    try {
      const plan = await biosPlan(path.join(selected.root, 'cores', item.folder), item.id);
      state.bios[item.folder] = { missing: plan.missing.length, manual: plan.manual };
    } catch (error) {
      state.bios[item.folder] = { missing: 0, manual: [`Could not check BIOS files: ${error.message}`] };
    }
  }
  state.arcade = {};
  for (const core of catalog?.cores ?? []) {
    if (!arcadeRecipe(core)) continue;
    const installed = state.installed.find(item => item.valid && fold(item.id) === fold(core.id));
    try {
      const plan = await arcadePlan(selected, core, installed?.folder);
      state.arcade[core.key] = { missing: plan.missing.length, prom: plan.prom, mode: plan.mode, needsSets: plan.needsSets };
    } catch (error) {
      state.arcade[core.key] = { missing: 0, prom: false, error: error.message };
    }
  }
  return state;
}

handle('card:choose', async () => {
  const result = await dialog.showOpenDialog(window, {
    title: 'Choose the root of the Game Bub microSD card',
    properties: ['openDirectory'],
  });
  if (result.canceled) return null;
  const selected = await openCard(result.filePaths[0]);
  const snapshot = await cardSnapshot(selected);
  card = selected;
  return snapshot;
});

handle('card:scan', async () => card ? cardSnapshot(card) : null);
handle('card:recover', async () => {
  if (!card) throw new Error('Select your SD card first.');
  await recoverCard(card);
  return cardSnapshot(card);
});

handle('catalog:release', async key => {
  const core = catalog?.cores.find(item => item.key === key);
  if (core?.releaseUrl) await shell.openExternal(core.releaseUrl);
}, { duringSync: true });

handle('firmware:list', async () => {
  const found = await fetchFirmware();
  if (found.length) firmware = found;
  return firmware;
}, { duringSync: true });
handle('firmware:open', async id => {
  const url = id === 'guide' ? GUIDE_URL : firmware.find(item => item.id === id)?.url;
  if (url) await shell.openExternal(url);
}, { duringSync: true });

handle('sync:cancel', () => controller?.abort(), { duringSync: true });
handle('sync:start', async (keys, target, options) => {
  if (!card || !catalog || refreshing) throw new Error('Select a card and load the catalog first.');
  const { includeBios, updateUnknownVersions, includeArcade } = options ?? {};
  if (typeof includeBios !== 'boolean' || typeof updateUnknownVersions !== 'boolean' ||
      typeof includeArcade !== 'boolean' ||
      !Object.hasOwn(catalog.targets, target) || !Array.isArray(keys) || !keys.length ||
      keys.length > catalog.cores.length || keys.some(key => typeof key !== 'string')) {
    throw new Error('Select cores for your Game Bub hardware.');
  }
  const releases = new Map(catalog.cores.map(core => [core.key, core]));
  const selected = [...new Set(keys)].map(key => releases.get(key));
  if (selected.some(core => !core?.targets.includes(target)) ||
      new Set(selected.map(core => fold(core.id))).size !== selected.length) {
    throw new Error('Choose one release per core ID for the selected hardware revision.');
  }

  controller = new AbortController();
  const { signal } = controller;
  const results = [];
  let temp;
  try {
    const start = await inspectCard(card);
    if (start.interrupted) throw new Error('Recover the interrupted install before syncing.');
    temp = await fs.mkdtemp(path.join(os.tmpdir(), 'gamebub-sync-'));
    const archives = new Map();
    const getBios = includeBios ? createBiosDownloader(signal) : null;
    const getArcade = includeArcade ? createArcadeDownloader(temp, signal) : null;
    for (const [index, core] of selected.entries()) {
      if (signal.aborted) break;
      const state = await inspectCard(card);
      if (state.interrupted) break;
      const base = { name: core.name, index: index + 1, count: selected.length };
      const report = (phase, bytes = null, total = null) => emitProgress({ ...base, phase, bytes, total });
      const stateLabel = statusFor(core, state);
      const needsCore = canInstallCore(stateLabel, updateUnknownVersions);
      const onCard = stateLabel !== 'conflict' && state.installed.find(item => fold(item.id) === fold(core.id));
      const installed = onCard?.valid ? onCard : null;
      const wantsArcade = getArcade && arcadeRecipe(core);
      if (!needsCore && (!installed || (!getBios && !wantsArcade))) {
        results.push({ name: core.name, state: 'skipped', message: 'The installed state changed.' });
        continue;
      }

      const addBios = getBios && (async folder => {
        try {
          const plan = await biosPlan(folder, core.id);
          return await fetchMissingBios(plan, getBios, signal, report);
        } catch (error) {
          signal.throwIfAborted();
          return { files: new Map(), issues: [`Could not check BIOS files: ${error.message}`] };
        }
      });

      try {
        let bios;
        let coreVersion;
        if (needsCore) {
          const asset = `${core.url}|${core.size}|${core.digest}`;
          let archive = archives.get(asset);
          if (!archive) {
            archive = path.join(temp, `${index}.zip`);
            report('Downloading release', 0, core.size);
            let lastReported = 0;
            await download(core, archive, (bytes, total) => {
              if (bytes === total || Date.now() - lastReported >= 100) {
                lastReported = Date.now();
                report('Downloading release', bytes, total);
              }
            }, AbortSignal.any([signal, AbortSignal.timeout(300000)]));
            archives.set(asset, archive);
          }
          const installedCore = await installCore(card, core, archive, target, signal, report, {
            addBios, updateUnknownVersions,
          });
          coreVersion = installedCore.version;
          bios = installedCore;
        } else if (addBios) {
          bios = await installBios(card, installed, signal, report, addBios);
        }
        let arcade;
        if (wantsArcade && !signal.aborted) {
          try {
            arcade = await syncArcade(card, core, onCard?.folder ?? core.id, getArcade, signal, report);
          } catch (error) {
            if (!signal.aborted) {
              await inspectCard(card);
              arcade = { count: 0, issues: [error.message] };
            }
          }
        }
        const changed = needsCore || bios?.files?.size || arcade?.count || arcade?.inputs || arcade?.promInstalled;
        results.push({
          name: core.name, state: changed ? 'done' : 'unchanged',
          coreVersion, previousVersion: onCard?.version,
          unknownVersionSkipped: stateLabel === 'unknown' && !needsCore,
          biosCount: bios?.files?.size ?? 0, biosIssues: bios?.issues ?? [],
          arcadeCount: arcade?.count ?? 0,
          arcadeInputs: arcade?.inputs ?? 0, arcadeIssues: arcade?.issues ?? [],
        });
      } catch (error) {
        if (signal.aborted && error.name === 'AbortError') break;
        results.push({ name: core.name, state: 'failed', message: error.message });
        await inspectCard(card);
      }
    }
    return { results, canceled: signal.aborted, card: await cardSnapshot(card), requested: selected.length };
  } catch (error) {
    return { results, canceled: signal.aborted, error: error.message, requested: selected.length };
  } finally {
    if (temp) await fs.rm(temp, { recursive: true, force: true }).catch(console.warn);
    controller = null;
    if (closeAfterSync) {
      closeAfterSync = false;
      window?.close();
    }
  }
});

// Keep the existing preferences and catalog cache under the original profile path.
const profile = path.join(app.getPath('appData'), 'Core Sync for Game Bub');
mkdirSync(profile, { recursive: true });
app.setPath('userData', profile);

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (window?.isMinimized()) window.restore();
    window?.focus();
  });
  app.whenReady().then(async () => {
    theme = await readTheme();
    createWindow();
  });
  app.on('activate', () => { if (!window && theme) createWindow(); });
  app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
}
