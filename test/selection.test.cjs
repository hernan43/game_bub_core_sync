const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');

test('first usable card selects all eligible unique cores for the hardware and remembers it', async () => {
  const fields = new Map([
    ['search', { value: 'Name filter excludes these rows' }],
    ['target', { value: 'rev4' }],
    ['filter', { value: 'updates' }],
    ['include-bios', { checked: true }],
    ['include-arcade', { checked: false }],
    ['update-unknown', { checked: false }],
  ]);
  let marks = 0;
  const sandbox = vm.createContext({
    window: { coreSync: { markFirstSelection: async () => { marks++; }, onProgress() {} } },
    document: { getElementById: id => fields.get(id) ?? { addEventListener() {} } },
    console,
  });
  for (const field of fields.values()) field.addEventListener = () => {};
  const renderer = fs.readFileSync(path.join(__dirname, '../src/renderer.js'), 'utf8');
  vm.runInContext(renderer.replace(/\nrefresh\(\);\s*$/, ''), sandbox);

  const apply = code => vm.runInContext(code, sandbox);
  await apply(`
    data.firstSelectionPending = true;
    data.catalog = { cores: [
      { id: 'Test.New', key: 'fresh', targets: ['rev4'] },
      { id: 'Test.PSX', key: 'psx', targets: ['rev4'] },
      { id: 'Test.Duplicate', key: 'dup1', targets: ['rev4'] },
      { id: 'Test.Duplicate', key: 'dup2', targets: ['rev4'] },
      { id: 'Test.Rev2', key: 'rev2', targets: ['rev2'] },
    ] };
    applyDefaultSelection();
  `);
  assert.equal(marks, 0);
  await apply(`
    data.card = {
      installed: [{ id: 'Test.PSX', folder: 'Test.PSX' }],
      statuses: { fresh: 'available', psx: 'current', dup1: 'update', dup2: 'available', rev2: 'available' },
      bios: { 'Test.PSX': { missing: 1, manual: [] } }
    };
    applyDefaultSelection();
  `);
  assert.equal(apply('[...data.selected].join(",")'), 'fresh,psx');
  assert.equal(marks, 1);
  fields.get('target').value = 'rev2';
  await apply('applyDefaultSelection()');
  assert.equal(apply('[...data.selected].join(",")'), 'rev2');
  await apply('data.autoSelect = false; data.selected.clear(); applyDefaultSelection()');
  assert.equal(apply('data.selected.size'), 0);
  assert.equal(marks, 1);

  await apply("data.card.statuses.rev2 = 'unknown'; applyDefaultSelection()");
  assert.equal(apply('data.selected.size'), 0);
  fields.get('search').value = '';
  fields.get('update-unknown').checked = true;
  await apply('applyDefaultSelection()');
  assert.equal(apply('[...data.selected].join(",")'), 'rev2');
  assert.equal(apply('visibleRows().filtered[0].status'), 'unknown');
  assert.equal(apply('visibleRows().filtered[0].selectable'), true);
  assert.equal(marks, 1);

  fields.get('filter').value = 'arcade';
  await apply("data.card.statuses.rev2 = 'current'; data.card.arcade = { rev2: { missing: 2 } }");
  assert.equal(apply('visibleRows().filtered[0].selectable'), false);
  fields.get('include-arcade').checked = true;
  assert.equal(apply('visibleRows().filtered[0].status'), 'arcade');
  assert.equal(apply('visibleRows().filtered[0].selectable'), true);
});
