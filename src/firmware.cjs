const { httpsUrl, request, readResponse } = require('./catalog.cjs');
const { compareVersions } = require('./install.cjs');

const GUIDE_URL = 'https://docs.gamebub.net/user-guide/firmware-updates/';
const SOURCES = [
  { id: 'handheld', name: 'Handheld (Rev 4)', repo: 'elipsitz/gamebub', asset: /^gamebub-rev4_.*\.uf2$/i },
  { id: 'dock', name: 'Dock', repo: 'gamebub/dock-firmware', asset: /^dock_.*\.uf2$/i },
];

function latestFirmware(releases, source) {
  if (!Array.isArray(releases)) throw new Error('GitHub returned an unsupported release list.');
  let latest = null;
  for (const release of releases) {
    if (release?.draft || release?.prerelease || !Array.isArray(release?.assets) ||
        !/^v?\d+(?:\.\d+){1,2}$/.test(release.tag_name)) continue;
    const asset = release.assets.find(item => source.asset.test(item?.name));
    if (!asset) continue;
    const url = httpsUrl(asset.browser_download_url);
    if (url.hostname !== 'github.com' || !url.pathname.startsWith(`/${source.repo}/releases/download/`)) continue;
    const version = release.tag_name.replace(/^v/, '');
    if (!latest || compareVersions(version, latest.version) > 0) {
      latest = {
        id: source.id, name: source.name, version, url: url.href,
        publishedAt: Number.isNaN(Date.parse(release.published_at)) ? null : release.published_at,
      };
    }
  }
  if (!latest) throw new Error('No firmware file was found.');
  return latest;
}

// One failing source does not hide the other.
async function fetchFirmware(fetcher = fetch) {
  const results = await Promise.allSettled(SOURCES.map(async source => {
    const api = `https://api.github.com/repos/${source.repo}/releases?per_page=30`;
    const response = await request(api, {
      allowed: url => url.href === api, signal: AbortSignal.timeout(20000), fetcher,
    });
    return latestFirmware(JSON.parse((await readResponse(response, 4 * 1024 * 1024)).toString('utf8')), source);
  }));
  results.forEach((result, index) => {
    if (result.status === 'rejected') {
      console.warn(`Unable to check ${SOURCES[index].name} firmware:`, result.reason.message);
    }
  });
  return results.filter(result => result.status === 'fulfilled').map(result => result.value);
}

module.exports = { GUIDE_URL, fetchFirmware };
