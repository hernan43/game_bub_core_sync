const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { createRequire } = require('node:module');
const { pathToFileURL } = require('node:url');
const { test } = require('node:test');

test('the theme control starts in the selected scheme and applies changes immediately', async () => {
  const script = await fs.readFile(path.join(__dirname, '../src/theme.js'), 'utf8');
  const root = { dataset: {} };
  const ready = new Map();
  const changes = [];
  const controls = ['light', 'dark'].map(value => ({
    value, addEventListener(_name, callback) { this.change = callback; },
  }));
  const document = {
    documentElement: root,
    addEventListener(name, callback) { ready.set(name, callback); },
    querySelectorAll() { return controls; },
  };
  vm.runInNewContext(script, {
    document, location: { hash: '#dark' }, matchMedia: () => ({ matches: false }),
    window: { coreSync: { async setTheme(theme) { changes.push(theme); } } }, console,
  });
  assert.equal(root.dataset.theme, 'dark');
  ready.get('DOMContentLoaded')();
  assert.deepEqual(controls.map(control => control.checked), [false, true]);
  controls[0].checked = true;
  controls[0].change();
  assert.equal(root.dataset.theme, 'light');
  assert.deepEqual(changes, ['light']);
});

test('Electron starts with the system theme, saves changes and keeps the existing profile path', async context => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'gamebub-theme-'));
  context.after(() => fs.rm(directory, { recursive: true, force: true }));
  const filename = path.join(__dirname, '../src/main.cjs');
  const source = await fs.readFile(filename, 'utf8');
  const localRequire = createRequire(filename);

  async function start(systemDark) {
    const handlers = new Map();
    const app = new EventEmitter();
    let profile;
    app.getPath = name => name === 'appData' ? directory : profile;
    app.setPath = (_path, value) => { profile = value; };
    app.requestSingleInstanceLock = () => true;
    app.whenReady = () => Promise.resolve();
    const nativeTheme = { shouldUseDarkColors: systemDark };
    let resolveWindow;
    const loaded = new Promise(resolve => { resolveWindow = resolve; });
    class BrowserWindow extends EventEmitter {
      constructor({ title, backgroundColor }) {
        super();
        this.title = title;
        this.backgroundColor = backgroundColor;
        this.webContents = new EventEmitter();
        this.webContents.setWindowOpenHandler = () => {};
      }

      loadFile(file, { hash }) {
        const url = pathToFileURL(file);
        url.hash = hash;
        this.url = url.href;
        resolveWindow(this);
      }

      setBackgroundColor(color) { this.backgroundColor = color; }
    }
    const electron = {
      app, nativeTheme, BrowserWindow, ipcMain: { handle: (channel, callback) => handlers.set(channel, callback) },
    };
    vm.runInNewContext(source, {
      require: id => id === 'electron' ? electron : localRequire(id),
      __dirname: path.dirname(filename), console,
    });
    const window = await loaded;
    const invoke = (theme, url = window.url) => handlers.get('preference:theme')({
      sender: window.webContents, senderFrame: { url },
    }, theme);
    return { window, nativeTheme, profile, invoke };
  }

  const first = await start(true);
  assert.equal(first.profile, path.join(directory, 'Core Sync for Game Bub'));
  assert.equal(first.window.title, 'Game Bub Core Sync');
  assert.equal(first.window.backgroundColor, '#13111c');
  assert.equal(first.nativeTheme.themeSource, 'dark');
  await assert.rejects(first.invoke('dark', first.window.url.replace('#dark', '#light')), /app window/);
  await Promise.all([first.invoke('dark'), first.invoke('light')]);
  assert.equal(first.window.backgroundColor, '#f6f6fa');
  assert.equal(first.nativeTheme.themeSource, 'light');
  const restarted = await start(true);
  assert.equal(restarted.window.backgroundColor, '#f6f6fa');
  assert.match(restarted.window.url, /#light$/);
});
