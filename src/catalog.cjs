const { createHash } = require('node:crypto');
const { createWriteStream } = require('node:fs');
const { Readable, Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');

const FEED_URL = 'https://cores.gamebub.net/cores.json';
const MAX_CATALOG = 8 * 1024 * 1024;
const MAX_ARCHIVE = 64 * 1024 * 1024;
const segment = value => typeof value === 'string' && value.length > 0 &&
  value !== '.' && value !== '..' && !/[<>:"/\\|?*\x00-\x1f\x7f]/.test(value) &&
  !/[. ]$/.test(value) && !/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(value);
const coreId = value => typeof value === 'string' && value.length <= 32 &&
  /^[a-z0-9_-]+\.[a-z0-9_-]+$/i.test(value) && !/^gamebub\./i.test(value) && segment(value);
const fold = value => value.normalize('NFC').toLowerCase();

function httpsUrl(value) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.port) {
    throw new Error('Expected a standard HTTPS URL.');
  }
  return url;
}

function isReleaseAsset(url) {
  return url.hostname === 'github.com' &&
    /^\/[\w.-]+\/[\w.-]+\/releases\/download\/.+\.zip$/i.test(url.pathname);
}

function isReleasePage(url) {
  return url.hostname === 'github.com' &&
    /^\/[\w.-]+\/[\w.-]+\/releases\/tag\/.+$/i.test(url.pathname);
}

function parseCatalog(document) {
  if (document?.schema_version !== 1 || !Array.isArray(document.cores) ||
      !document.targets || typeof document.targets !== 'object' || Array.isArray(document.targets)) {
    throw new Error('The directory returned an unsupported catalog format.');
  }
  const targets = Object.fromEntries(Object.entries(document.targets)
    .filter(([key, name]) => /^[a-z0-9_-]+$/i.test(key) && typeof name === 'string'));
  const cores = [];
  const keys = new Set();
  let skipped = 0;
  for (const item of document.cores) {
    try {
      const latest = item.latest;
      if (!coreId(item.id) || typeof item.name !== 'string' || !item.name ||
          !Number.isSafeInteger(item.repo_id) ||
          ![item.id, `cores/${item.id}`].includes(latest.core_path) ||
          !isReleaseAsset(httpsUrl(latest.download_url)) ||
          !Number.isSafeInteger(latest.asset_size) || latest.asset_size < 1 ||
          latest.asset_size > MAX_ARCHIVE ||
          (latest.asset_sha256 != null && !/^[a-f0-9]{64}$/i.test(latest.asset_sha256))) {
        throw new Error('Invalid core listing');
      }
      const key = `${item.repo_id}:${item.id}`;
      if (keys.has(key)) throw new Error('Duplicate listing');

      let releaseUrl = null;
      if (latest.release_url && isReleasePage(httpsUrl(latest.release_url))) {
        releaseUrl = latest.release_url;
      }
      const supported = latest.targets ?? item.targets;
      if (!Array.isArray(supported) || !supported.length ||
          supported.some(target => typeof target !== 'string' || !/^[a-z0-9_-]+$/i.test(target))) {
        throw new Error('Missing hardware targets');
      }
      const version = typeof latest.version === 'string' ? latest.version.trim() : '';
      const tag = typeof latest.tag === 'string' ? latest.tag : '';
      if (!version && !tag) throw new Error('Missing versions');
      keys.add(key);
      cores.push({
        key, id: item.id, name: item.name, targets: supported,
        author: typeof item.author === 'string' ? item.author : '',
        description: typeof item.description === 'string' ? item.description : '',
        minFirmware: typeof latest.min_firmware === 'string' ? latest.min_firmware : '',
        version, tag, releaseUrl,
        publishedAt: typeof latest.published_at === 'string' ? latest.published_at : '',
        url: latest.download_url, size: latest.asset_size,
        digest: latest.asset_sha256?.toLowerCase() ?? null, corePath: latest.core_path,
      });
    } catch {
      skipped++;
    }
  }
  if (document.cores.length && !cores.length) {
    throw new Error('The directory listed cores, but none matched the supported release format.');
  }
  const knownTargets = [...new Set(cores.flatMap(core => core.targets))];
  for (const target of knownTargets) if (!Object.hasOwn(targets, target)) targets[target] = target;
  return {
    targets, skipped, cores,
    generatedAt: typeof document.generated_at === 'string' ? document.generated_at : null,
    defaultTarget: Object.hasOwn(targets, document.default_target) ? document.default_target :
      (Object.keys(targets)[0] ?? null),
  };
}

async function request(url, { allowed, signal, fetcher = fetch }) {
  let current = httpsUrl(url);
  for (let redirects = 0; redirects <= 5; redirects++) {
    if (!allowed(current)) throw new Error('The server redirected to an unexpected host or path.');
    const response = await fetcher(current, { redirect: 'manual', signal });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('location');
      await response.body?.cancel();
      if (!location) throw new Error('The server returned a redirect without a destination.');
      current = httpsUrl(new URL(location, current));
      continue;
    }
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      throw new Error(`${current.hostname} returned HTTP ${response.status}.`);
    }
    return response;
  }
  throw new Error('The download exceeded the redirect limit.');
}

async function readResponse(response, limit) {
  const chunks = [];
  let length = 0;
  for await (const chunk of response.body) {
    length += chunk.byteLength;
    if (length > limit) throw new Error('The download exceeds the supported size.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function fetchCatalog(fetcher = fetch) {
  const response = await request(FEED_URL, {
    allowed: url => url.href === FEED_URL,
    signal: AbortSignal.timeout(20000),
    fetcher,
  });
  const document = JSON.parse((await readResponse(response, MAX_CATALOG)).toString('utf8'));
  return { catalog: parseCatalog(document), document };
}

async function download(core, file, progress, signal, fetcher = fetch) {
  const response = await request(core.url, {
    allowed: url => isReleaseAsset(url) || [
      'release-assets.githubusercontent.com',
      'objects.githubusercontent.com',
      'github-releases.githubusercontent.com',
    ].includes(url.hostname),
    signal, fetcher,
  });
  const hash = createHash('sha256');
  let length = 0;
  const meter = new Transform({
    transform(chunk, _encoding, callback) {
      length += chunk.length;
      if (length > core.size || length > MAX_ARCHIVE) {
        callback(new Error('The download is larger than the catalog specifies.'));
        return;
      }
      hash.update(chunk);
      progress(length, core.size);
      callback(null, chunk);
    },
  });
  await pipeline(Readable.fromWeb(response.body), meter, createWriteStream(file, { flags: 'wx' }), { signal });
  if (length !== core.size) throw new Error('The download size does not match the catalog.');
  if (core.digest && hash.digest('hex') !== core.digest) {
    throw new Error('The download failed SHA-256 verification.');
  }
}

module.exports = { coreId, segment, fold, fetchCatalog, parseCatalog, download, isReleasePage, httpsUrl, request, readResponse };
