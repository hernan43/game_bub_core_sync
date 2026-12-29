const api = window.coreSync;
const el = id => document.getElementById(id);
const data = { catalog: null, card: null, busy: false, syncing: false, selected: new Set(),
  firstSelectionPending: null, autoSelect: false };
const ready = new Set(['available', 'update', 'repair', 'verify', 'bios', 'arcade']);
const labels = {
  'no-card': '—', available: 'Available', update: 'Update available',
  current: 'Up to date', newer: 'Newer on card', repair: 'Repair available',
  verify: 'Reinstall to confirm',
  arcade: 'Arcade ROMs available', bios: 'BIOS available', conflict: 'Folder conflict', unknown: 'Version unknown', local: 'On card',
};
const fold = value => value.normalize('NFC').toLowerCase();

function node(tag, className, text) {
  const result = document.createElement(tag);
  if (className) result.className = className;
  if (text) result.textContent = text;
  return result;
}

function setNotice(message = '', kind = '', entries = [], action) {
  const notice = el('notice');
  notice.hidden = !message;
  notice.className = kind;
  notice.replaceChildren(node('p', '', message));
  if (entries.length) {
    const list = node('ul');
    for (const entry of entries) list.append(node('li', '', entry));
    notice.append(list);
  }
  if (action) {
    const button = node('button', '', 'Recover card');
    button.addEventListener('click', () => cardAction(api.recover));
    notice.append(button);
  }
}

function cardNotice() {
  if (data.card?.interrupted) {
    setNotice('An earlier install was interrupted. Recover the card before syncing.', 'warning', [], true);
  }
}

function visibleRows() {
  const query = el('search').value.trim().toLowerCase();
  const target = el('target').value;
  const filter = el('filter').value;
  const matching = (data.catalog?.cores ?? []).filter(core => core.targets.includes(target));
  const rows = matching.map(core => ({ ...core, local: data.card?.installed.find(item => fold(item.id) === fold(core.id)) }));
  for (const core of data.card?.installed ?? []) {
    if (!matching.some(item => fold(item.id) === fold(core.id))) {
      rows.push({ ...core, key: `local:${core.folder}`, local: core, status: 'local' });
    }
  }
  for (const row of rows) {
    row.status ??= data.card?.statuses[row.key] ?? 'no-card';
    row.bios = row.local ? data.card?.bios?.[row.local.folder] : null;
    row.arcade = data.card?.arcade?.[row.key];
    row.forceUpdate = row.status === 'unknown' && el('update-unknown').checked;
    if (!row.forceUpdate && ['current', 'newer', 'unknown'].includes(row.status)) {
      if (el('include-arcade').checked && (row.arcade?.missing || row.arcade?.prom)) row.status = 'arcade';
      else if (row.bios?.missing && el('include-bios').checked) row.status = 'bios';
    }
    row.selectable = row.forceUpdate || ready.has(row.status);
  }
  const filtered = rows.filter(row => {
    if (filter === 'installed' && !row.local) return false;
    if (filter === 'updates' && !row.forceUpdate && !['update', 'repair', 'verify'].includes(row.status)) return false;
    if (filter === 'available' && row.status !== 'available') return false;
    if (filter === 'bios' && !row.bios?.missing && !row.bios?.manual.length) return false;
    if (filter === 'arcade' && !row.arcade) return false;
    return !query || [row.name, row.author, row.id, row.description].some(value => value?.toLowerCase().includes(query));
  });
  return { matching, rows, filtered };
}

function bulkRows(matching, rows) {
  const counts = new Map();
  for (const row of matching) counts.set(fold(row.id), (counts.get(fold(row.id)) ?? 0) + 1);
  return rows.filter(row => row.selectable && counts.get(fold(row.id)) === 1);
}

async function applyDefaultSelection() {
  if (!data.catalog || !data.card || data.card.interrupted) return;
  const { matching, rows } = visibleRows();
  const bulk = bulkRows(matching, rows);
  if (data.firstSelectionPending || data.autoSelect) {
    data.selected = new Set(bulk.map(row => row.key));
  } else {
    for (const row of bulk) {
      if (row.forceUpdate) data.selected.add(row.key);
    }
  }
  if (data.firstSelectionPending && bulk.length) {
    data.firstSelectionPending = false;
    data.autoSelect = true;
    try {
      await api.markFirstSelection();
    } catch (error) {
      console.warn('Unable to save first-run selection preference:', error.message);
    }
  }
}

function refreshSelection() {
  const { matching, filtered } = visibleRows();
  const selectedIds = new Set(matching.filter(row => data.selected.has(row.key)).map(row => fold(row.id)));
  for (const checkbox of el('rows').querySelectorAll('input[type=checkbox]')) {
    checkbox.checked = data.selected.has(checkbox.value);
    checkbox.disabled = data.busy || (selectedIds.has(checkbox.dataset.id) && !checkbox.checked);
  }
  const bulk = bulkRows(matching, filtered);
  const all = el('select-all');
  const checked = bulk.filter(row => data.selected.has(row.key)).length;
  all.disabled = data.busy || !data.card || data.card.interrupted || !bulk.length;
  all.indeterminate = checked > 0 && checked < bulk.length;
  all.checked = bulk.length > 0 && checked === bulk.length;
  el('selection-count').textContent = `${data.selected.size} selected`;
  el('sync').disabled = data.busy || !data.card || data.card.interrupted || !data.selected.size;
  if (!data.syncing) {
    el('action-hint').textContent = data.card ? 'Destination /cores on the selected card' :
      'Choose your SD card to install cores.';
  }
  return bulk;
}

function addRow(row) {
  const tr = node('tr');
  const check = node('td', 'check-cell');
  if (data.card && !data.card.interrupted && row.selectable) {
    const checkbox = node('input');
    checkbox.type = 'checkbox';
    checkbox.value = row.key;
    checkbox.dataset.id = fold(row.id);
    checkbox.setAttribute('aria-label', `Select ${row.name}`);
    checkbox.addEventListener('change', () => {
      data.autoSelect = false;
      if (checkbox.checked) data.selected.add(row.key);
      else data.selected.delete(row.key);
      refreshSelection();
    });
    check.append(checkbox);
  }
  const title = node('td', 'core-name');
  title.append(node('strong', '', row.name));
  title.append(node('small', '', [row.author, row.id].filter(Boolean).join(' · ')));
  if (row.description) title.title = row.description;

  const release = node('td', 'release');
  release.append(node('span', '', row.version || row.tag || '—'));
  if (row.version && row.tag && row.tag.replace(/^v/i, '') !== row.version) {
    release.append(node('small', '', `Release ${row.tag}`));
  }
  if (row.minFirmware) release.append(node('small', '', `FW ≥ ${row.minFirmware}`));

  const status = node('td', 'status');
  const statusLabel = row.status === 'arcade' && row.arcade?.mode === 'inputs' ?
    'Arcade inputs available' : labels[row.status];
  status.append(node('span', `pill ${row.status}`, statusLabel));
  if (row.local?.version && row.status !== 'local') {
    status.append(node('small', '', `On card ${row.local.version}`));
  }

  if (row.status === 'verify') {
    status.firstChild.title = 'The release tag and the version inside this core differ, so the app cannot tell which release is on the card. Syncing it once records the release.';
  }
  if (row.bios?.missing) status.append(node('small', '', `${row.bios.missing} BIOS ${row.bios.missing === 1 ? 'file' : 'files'} missing`));
  if (row.bios?.manual.length) {
    const note = node('small', '', 'Manual BIOS setup');
    note.title = row.bios.manual.join(' ');
    status.append(note);
  }

  if (row.arcade?.missing) {
    const unit = row.arcade.mode === 'inputs' ? 'arcade input sets' : 'arcade ROMs';
    status.append(node('small', '', `${row.arcade.missing} ${unit} missing`));
  }
  else if (row.arcade?.needsSets) status.append(node('small', '', 'Add sets to /arcade-inputs/NeoGeo'));
  else if (row.arcade?.prom) status.append(node('small', '', 'SSIO timing PROM missing'));

  const details = node('td', 'right');
  if (row.releaseUrl) {
    const button = node('button', 'link-button', 'Release ↗');
    button.setAttribute('aria-label', `Open release notes for ${row.name}`);
    button.addEventListener('click', () => api.openRelease(row.key).catch(showError));
    details.append(button);
  }
  tr.append(check, title, release, status, details);
  return tr;
}

function render() {
  const recovery = el('notice').querySelector('button');
  if (recovery) recovery.disabled = data.busy;
  el('choose').disabled = data.busy;
  el('choose').textContent = data.card ? 'Change card' : 'Choose SD card';
  el('scan').hidden = !data.card;
  el('scan').disabled = data.busy;
  el('refresh').disabled = data.busy;
  el('target').disabled = data.busy || !data.catalog;
  el('filter').disabled = data.busy;
  el('include-bios').disabled = data.busy;
  el('include-arcade').disabled = data.busy;
  el('update-unknown').disabled = data.busy || !data.catalog;
  el('search').disabled = data.busy;
  el('cancel').hidden = !data.syncing;
  el('card-path').textContent = data.card ?
    `${data.card.root}  ·  ${data.card.installed.length} on card` :
    'Mount your card over USB or use a card reader.';

  const { matching, filtered } = visibleRows();
  el('catalog-count').textContent = data.catalog ?
    `${matching.length} ${matching.length === 1 ? 'core' : 'cores'} for this hardware` : '';
  el('rows').replaceChildren(...filtered.map(addRow));
  el('empty').hidden = Boolean(filtered.length);
  el('empty').textContent = data.catalog ? 'No cores match these filters.' :
    data.busy ? 'Loading the catalog…' : 'Refresh to load the Core Directory.';
  refreshSelection();
}

function showError(error) {
  setNotice(String(error.message ?? error).replace(/^Error invoking remote method '[^']+': Error: /, ''), 'error');
}

function setTargets() {
  const target = el('target');
  const prior = target.value;
  const options = Object.entries(data.catalog.targets);
  target.replaceChildren(...options.map(([value, name]) => new Option(name, value)));
  target.value = Object.hasOwn(data.catalog.targets, prior) ? prior : data.catalog.defaultTarget ?? '';
}

function updateCard(snapshot) {
  data.card = snapshot;
  data.selected.clear();
  cardNotice();
}

async function showFirmware() {
  const firmware = await api.listFirmware();
  el('firmware').hidden = !firmware.length;
  el('firmware-links').replaceChildren(...firmware.map(item => {
    const button = node('button', 'link-button', `${item.name} ${item.version} ↓`);
    button.setAttribute('aria-label', `Download ${item.name} firmware ${item.version}`);
    button.addEventListener('click', () => api.openFirmware(item.id).catch(showError));
    const entry = node('div');
    entry.append(button);
    if (item.publishedAt) {
      const date = new Date(item.publishedAt).toLocaleDateString(undefined, { dateStyle: 'medium' });
      entry.append(node('small', '', `Released ${date}`));
    }
    return entry;
  }));
}

async function cardAction(action) {
  data.busy = true;
  render();
  try {
    const snapshot = await action();
    if (snapshot) {
      setNotice();
      updateCard(snapshot);
      await applyDefaultSelection();
    }
  } catch (error) {
    showError(error);
    if (action === api.scanCard) updateCard(null);
  } finally {
    data.busy = false;
    render();
  }
}

async function refresh() {
  data.busy = true;
  showFirmware().catch(error => console.warn('Unable to list firmware:', error.message));
  el('feed-status').textContent = 'Refreshing Core Directory…';
  el('feed-dot').className = '';
  render();
  try {
    const { catalog, online, firstSelectionPending, updateUnknownVersions } = await api.refresh();
    el('update-unknown').checked = updateUnknownVersions;
    data.firstSelectionPending ??= firstSelectionPending;
    data.catalog = catalog;
    data.selected.clear();
    setTargets();
    if (data.card) {
      try {
        data.card = await api.scanCard();
      } catch (error) {
        data.card = null;
        showError(error);
      }
    }
    el('feed-status').textContent = online ? 'Catalog up to date' : 'Using cached catalog';
    el('feed-dot').className = online ? 'online' : 'warning';
    if (!data.card?.interrupted && (catalog.skipped || !online)) {
      const notes = [];
      if (!online) notes.push('Live refresh failed. The last downloaded catalog is available.');
      if (catalog.skipped) notes.push(`${catalog.skipped} unsupported catalog entries were skipped.`);
      setNotice(notes.join(' '), 'warning');
    } else if (!data.card?.interrupted && el('notice').className === 'warning') {
      setNotice();
    }
    cardNotice();
    await applyDefaultSelection();
  } catch (error) {
    el('feed-status').textContent = 'Catalog unavailable';
    el('feed-dot').className = 'warning';
    showError(error);
  } finally {
    data.busy = false;
    render();
  }
}

async function sync() {
  data.autoSelect = false;
  data.busy = true;
  data.syncing = true;
  el('cancel').disabled = false;
  el('sync').textContent = 'Syncing…';
  el('action-hint').textContent = 'Preparing the card…';
  setNotice();
  render();
  try {
    const result = await api.sync([...data.selected], el('target').value, {
      includeBios: el('include-bios').checked,
      includeArcade: el('include-arcade').checked,
      updateUnknownVersions: el('update-unknown').checked,
    });
    const problems = result.results.filter(entry => ['failed', 'skipped'].includes(entry.state));
    const unchanged = result.results.filter(entry => entry.state === 'unchanged');
    const done = result.results.filter(entry => entry.state === 'done').length;
    const coreWrites = result.results.filter(entry => entry.coreVersion !== undefined);
    if (result.card) updateCard(result.card);
    if (result.error) data.card = null;
    const biosCount = result.results.reduce((count, entry) => count + (entry.biosCount ?? 0), 0);
    const biosIssues = result.results.flatMap(entry =>
      (entry.biosIssues ?? []).map(issue => `${entry.name} — ${issue}`));
    const arcadeCount = result.results.reduce((count, entry) => count + (entry.arcadeCount ?? 0), 0);
    const arcadeInputs = result.results.reduce((count, entry) => count + (entry.arcadeInputs ?? 0), 0);
    const arcadeIssues = result.results.flatMap(entry =>
      (entry.arcadeIssues ?? []).map(issue => `${entry.name} — ${issue}`));
    let summary = `${done} of ${result.requested} changed.`;
    if (coreWrites.length) summary += ` Wrote ${coreWrites.length} core ${coreWrites.length === 1 ? 'package' : 'packages'}.`;
    if (arcadeCount) summary += ` Added ${arcadeCount} arcade ${arcadeCount === 1 ? 'ROM' : 'ROMs'}.`;
    if (arcadeInputs) summary += ` Staged ${arcadeInputs} arcade input ${arcadeInputs === 1 ? 'set' : 'sets'} for conversion.`;
    if (arcadeIssues.length) summary += ' Some arcade files need attention.';
    if (biosCount) summary += ` Added ${biosCount} BIOS ${biosCount === 1 ? 'file' : 'files'}.`;
    if (biosIssues.length) summary += ' Some BIOS files need attention.';
    if (result.canceled) summary = `Sync canceled. ${summary}`;
    else if (result.error) summary = `${summary} ${result.error}`;
    else if (done + unchanged.length === result.requested) summary += ' You can eject the SD card.';
    const coreVersions = coreWrites.map(entry => {
      const previous = entry.previousVersion ? `${entry.previousVersion} → ` : '';
      return `${entry.name} — on card ${previous}${entry.coreVersion || 'version unavailable'}`;
    });
    const unknownVersions = result.results.filter(entry => entry.unknownVersionSkipped);
    const unknownMessages = unknownVersions.map(entry =>
      `${entry.name} — core version unknown. Enable “Update cores with unknown versions” to reinstall it.`);
    const unchangedMessages = unchanged.filter(entry => !entry.unknownVersionSkipped)
      .map(entry => `${entry.name} — no files needed updating.`);
    const notices = [...problems.map(entry => `${entry.name} — ${entry.message}`), ...biosIssues, ...arcadeIssues,
      ...coreVersions, ...unknownMessages, ...unchangedMessages];
    const warnings = biosIssues.length || arcadeIssues.length || unknownVersions.length;
    setNotice(summary, result.error || problems.length ? 'error' : warnings ? 'warning' : 'success', notices);
    cardNotice();
  } catch (error) {
    showError(error);
  } finally {
    data.busy = false;
    data.syncing = false;
    el('progress').hidden = true;
    el('sync').textContent = 'Sync selected';
    render();
  }
}

api.onProgress(update => {
  if (!data.syncing || el('cancel').disabled) return;
  const progress = el('progress');
  progress.hidden = false;
  const size = update.total ? ` · ${(update.bytes / 1048576).toFixed(1)} / ${(update.total / 1048576).toFixed(1)} MB` : '';
  el('action-hint').textContent = `${update.index} of ${update.count} · ${update.name} · ${update.phase}${size}`;
  if (update.total) {
    progress.max = update.total;
    progress.value = update.bytes;
  } else {
    progress.removeAttribute('value');
  }
});
el('select-all').addEventListener('change', () => {
  data.autoSelect = false;
  const checked = el('select-all').checked;
  for (const row of refreshSelection()) {
    if (checked) data.selected.add(row.key);
    else data.selected.delete(row.key);
  }
  refreshSelection();
});
el('search').addEventListener('input', render);
el('filter').addEventListener('change', render);
el('target').addEventListener('change', async () => {
  data.selected.clear();
  await applyDefaultSelection();
  render();
});
async function updateContentSelection() {
  const { rows } = visibleRows();
  for (const row of rows) {
    if (!row.selectable) data.selected.delete(row.key);
  }
  if (data.firstSelectionPending || data.autoSelect) await applyDefaultSelection();
  render();
}
el('include-bios').addEventListener('change', updateContentSelection);
el('include-arcade').addEventListener('change', updateContentSelection);
el('update-unknown').addEventListener('change', async () => {
  const checkbox = el('update-unknown');
  data.busy = true;
  render();
  try {
    await api.setUnknownUpdates(checkbox.checked);
    for (const row of visibleRows().rows) {
      if (!row.selectable) data.selected.delete(row.key);
    }
    await applyDefaultSelection();
  } catch (error) {
    checkbox.checked = !checkbox.checked;
    showError(error);
  } finally {
    data.busy = false;
    render();
  }
});
el('firmware-guide').addEventListener('click', () => api.openFirmware('guide').catch(showError));
el('refresh').addEventListener('click', refresh);
el('choose').addEventListener('click', () => cardAction(api.chooseCard));
el('scan').addEventListener('click', () => cardAction(api.scanCard));
el('sync').addEventListener('click', sync);
el('cancel').addEventListener('click', () => {
  el('cancel').disabled = true;
  el('action-hint').textContent = 'Stopping sync…';
  api.cancel().catch(showError);
});
refresh();
