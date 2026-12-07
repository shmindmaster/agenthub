#!/usr/bin/env node
// Builds the media catalogue from the asset records in Media Studio job files.
//
// Reads every job.json under the jobs root (--jobs or MEDIA_STUDIO_ROOT), validates its
// `asset` block against schemas/job.schema.json, resolves the collection against
// registry/product-video-delivery.json plus the private overlay, and writes:
//   <out>/assets/<assetId>.json  durable copy of each accepted record, kept when the job is retired
//   <out>/catalog.json           every asset with its resolved links
//   <out>/README.md              browsable table per collection
//   <out>/sources.md             reverse index: which media depends on each source
// Sources are read from their synced local copies (localPath); sourceChanges lists
// pinned sources whose content hash changed and sources that are missing. Neither fails the run.
// Records already in <out>/assets are read too, so retiring a job never drops its asset from the catalogue.
// Exits 1 when a record is invalid, names an unknown collection, or breaks the file-name convention.
//
// node scripts/media-catalog.mjs [--jobs <dir>] [--out <dir>] [--registry <file>] [--overlay <file>] [--check]
//   --check  validate and report without writing anything.

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validate } from '../kit/marketing/lib/schema.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const packageRoot = resolve(here, '..');
const repoRoot = resolve(packageRoot, '..', '..');

export function parseArgs(argv) {
  const flags = { check: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--check') { flags.check = true; continue; }
    const name = { '--jobs': 'jobs', '--out': 'out', '--registry': 'registry', '--overlay': 'overlay' }[arg];
    if (!name || argv[i + 1] === undefined) throw new Error(`unknown or incomplete argument: ${arg}`);
    flags[name] = argv[++i];
  }
  return flags;
}

const SKIP_DIRS = new Set(['node_modules', '.git', 'runtime', 'assets', 'qa', 'renders', 'capture', 'captures', 'frames', 'out']);

export function findJobFiles(root, depth = 6) {
  const found = [];
  const walk = (dir, level) => {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.isFile() && e.name === 'job.json') found.push(join(dir, e.name));
      else if (e.isDirectory() && level < depth && !SKIP_DIRS.has(e.name) && !e.name.startsWith('.')) walk(join(dir, e.name), level + 1);
    }
  };
  walk(root, 0);
  return found.sort();
}

// The library root is machine-specific: the private overlay's libraryPolicy.currentRoot, else MEDIA_LIBRARY_ROOT.
// Public rows only name a libraryFolder relative to it. Without a root, location checks are skipped.
export function loadCollections(registry, overlay, env = {}) {
  const refs = overlay?.collectionReferences?.collections || {};
  const root = (overlay?.libraryPolicy?.currentRoot || env.MEDIA_LIBRARY_ROOT || '').replace(/\\/g, '/').replace(/\/$/, '');
  const map = new Map();
  for (const row of [...(registry?.products || []), ...(overlay?.products || [])]) {
    const folder = (row.libraryFolder || '').replace(/\\/g, '/').replace(/^\/|\/$/g, '');
    map.set(row.productId, { ...row, ...(refs[row.productId] || {}), libraryBase: root || null, libraryRoot: root && folder ? `${root}/${folder}` : null });
  }
  return map;
}
export function namingPolicy(registry) {
  const lp = registry?.libraryPolicy || {};
  return { maxFolderWords: lp.maxFolderNameWords || 2, minTitleWords: lp.fileTitleWords?.min || 3, maxTitleWords: lp.fileTitleWords?.max || 4 };
}
const COMPANION_SUFFIX = { poster: ' Poster' };
const words = (s) => s.split(/\s+/).filter((w) => w && w !== '-');
// A delivered path may be absolute or relative to the library root; compare both as absolute.
const libPath = (p, collection) => {
  const n = (p || '').replace(/\\/g, '/');
  return /^([A-Za-z]:\/|\/)/.test(n) || !collection.libraryBase ? n : `${collection.libraryBase}/${n.replace(/^\.\//, '')}`;
};
// Short Title[ Variant].ext inside the collection folder: 3-4 words, no owner prefix (the folder already names it),
// a leading two-digit number only for an ordered series. Companions share the stem; a poster adds " Poster".
// Media accepted before this date keeps its existing name until the physical library migration renames it.
export const NAMING_EFFECTIVE = '2026-12-07';
export function checkNames(asset, collection, policy = namingPolicy()) {
  const problems = [];
  const files = asset.delivery?.files || [];
  const master = files.find((f) => f.role === 'master');
  if (!master) return files.length ? ['delivery has files but no master'] : [];
  if (asset.delivery.acceptedAt.slice(0, 10) < NAMING_EFFECTIVE) return problems;
  const masterName = basename(master.libraryPath.replace(/\\/g, '/'));
  const stem = masterName.slice(0, masterName.length - extname(masterName).length);
  const owners = [collection.displayName, ...(collection.aliases || [])].filter(Boolean);
  if (owners.some((o) => stem.toLowerCase().startsWith(`${o.toLowerCase()} `))) problems.push(`master "${masterName}" repeats the collection name; the folder already gives it`);
  if (/\b(final|v\d+|take\s*\d+|render|draft)\b/i.test(stem)) problems.push(`master "${masterName}" carries a version or stage word; keep those in the record`);
  if (/_/.test(stem)) problems.push(`master "${masterName}" uses underscores; use spaces`);
  const titleWords = words(stem.replace(/^\d{2}\s+/, ''));
  if (titleWords.length < policy.minTitleWords || titleWords.length > policy.maxTitleWords) problems.push(`master "${masterName}" has ${titleWords.length} words; use ${policy.minTitleWords}-${policy.maxTitleWords}`);
  if (asset.namedCollection && words(asset.namedCollection).length > policy.maxFolderWords) problems.push(`named collection "${asset.namedCollection}" is longer than ${policy.maxFolderWords} words`);
  const masterDir = dirname(libPath(master.libraryPath, collection));
  const root = (collection.libraryRoot || '').replace(/\\/g, '/').replace(/\/$/, '');
  if (root && !(masterDir === root || masterDir.startsWith(`${root}/`))) problems.push(`master is outside the collection library root ${root}`);
  if (root && masterDir.startsWith(`${root}/`) && masterDir.slice(root.length + 1).includes('/')) problems.push('master sits more than one named-collection level below the collection root');
  if (asset.namedCollection && root && masterDir !== `${root}/${asset.namedCollection}`) problems.push(`master is not in the named collection folder "${asset.namedCollection}"`);
  for (const f of files) {
    if (f === master) continue;
    const name = basename(f.libraryPath.replace(/\\/g, '/'));
    const want = stem + (COMPANION_SUFFIX[f.role] || '');
    if (name.slice(0, name.length - extname(name).length) !== want) problems.push(`${f.role} "${name}" must share the master's name: "${want}${extname(name)}"`);
  }
  return problems;
}const sourceKey = (s) => s.current.localPath ? `path:${s.current.localPath.replace(/\\/g, '/').toLowerCase()}`
  : s.current.repositoryUrl ? `github:${s.current.repositoryUrl}${s.current.paths?.length ? `:${s.current.paths.join(',')}` : ''}`
  : s.current.driveId && s.current.itemId ? `onedrive:${s.current.driveId}/${s.current.itemId}`
  : s.current.webUrl ? `url:${s.current.webUrl}` : null;

const hashLocal = (path) => {
  try {
    const st = statSync(path);
    if (!st.isFile()) return { state: 'folder' };
    return { state: 'present', sha256: createHash('sha256').update(readFileSync(path)).digest('hex') };
  } catch { return { state: 'missing' }; }
};

// Compares each pinned local source with the hash this release recorded. Reads the synced files directly;
// a changed hash means review needed, a missing file means inaccessible, never deleted.
export function checkSourceFreshness(entries, hash = hashLocal) {
  const changes = [];
  for (const e of entries) for (const s of e.asset.sources || []) {
    const path = s.current.localPath;
    if (!path) continue;
    const now = hash(path);
    if (now.state === 'missing') changes.push({ assetId: e.asset.assetId, source: path, change: 'inaccessible' });
    else if (now.state === 'present' && s.baseline.status === 'pinned' && s.baseline.sha256 && now.sha256 !== s.baseline.sha256.toLowerCase()) changes.push({ assetId: e.asset.assetId, source: path, change: 'content-changed' });
  }
  return changes;
}

export function buildCatalog({ records, collections, schema, policy = namingPolicy() }) {
  const assetSchema = schema.properties.asset;
  const problems = [];
  const assets = new Map();
  for (const { asset, origin, jobTitle, retained = false } of records) {
    const errs = validate(assetSchema, asset, schema, '$.asset');
    if (errs.length) { problems.push(...errs.map((e) => `${origin}: ${e}`)); continue; }
    const collection = collections.get(asset.collectionId);
    if (!collection) { problems.push(`${origin}: unknown collectionId "${asset.collectionId}"; register it or use an existing collection`); continue; }
    const fromJob = !retained;
    const prior = assets.get(asset.assetId);
    if (prior && fromJob && prior.fromJob) { problems.push(`${origin}: assetId "${asset.assetId}" is also claimed by ${prior.origin}`); continue; }
    // Job records are read before retained copies, so a live job record wins over its own retained copy.
    if (prior) continue;
    problems.push(...checkNames(asset, collection, policy).map((p) => `${origin}: ${p}`));
    for (const s of asset.sources || []) {
      if (s.provider === 'onedrive' && s.baseline.status === 'pinned' && !(s.baseline.sha256 || s.baseline.cTag || s.baseline.version)) problems.push(`${origin}: pinned OneDrive source "${s.title || s.current.localPath || s.current.webUrl}" needs sha256, cTag or version`);
      if (s.provider === 'github' && s.baseline.status === 'pinned' && !s.baseline.commit) problems.push(`${origin}: pinned GitHub source "${s.title || s.current.repositoryUrl}" needs commit`);
    }
    assets.set(asset.assetId, { asset, origin, fromJob, title: jobTitle || asset.assetId, collection });
  }
  const entries = [...assets.values()].sort((a, b) => a.collection.displayName.localeCompare(b.collection.displayName) || a.title.localeCompare(b.title));
  const reverse = new Map();
  for (const e of entries) for (const s of e.asset.sources || []) {
    const key = sourceKey(s);
    if (!key) continue;
    if (!reverse.has(key)) reverse.set(key, { source: s, assets: [] });
    reverse.get(key).assets.push(e.asset.assetId);
  }
  return { entries, reverse, problems };
}

const link = (label, url) => (url ? `[${label}](${encodeURI(url).replace(/\)/g, '%29')})` : '');
const cell = (v) => String(v ?? '').replace(/\|/g, '\\|');

export function renderReadme(entries, sourceChanges = []) {
  const changed = new Map();
  for (const c of sourceChanges) changed.set(c.assetId, (changed.get(c.assetId) || 0) + 1);
  const lines = ['# Media catalogue', '', 'Generated by `media-studio/scripts/media-catalog.mjs` from Media Studio asset records. Do not edit; change the record and regenerate.', ''];
  const byCollection = new Map();
  for (const e of entries) {
    const k = e.collection.displayName;
    if (!byCollection.has(k)) byCollection.set(k, []);
    byCollection.get(k).push(e);
  }
  if (!entries.length) lines.push('No asset records yet. A finished job adds its `asset` block at delivery.', '');
  for (const [name, list] of byCollection) {
    const c = list[0].collection;
    const head = [link('library folder', c.driveFolderUrl), link('repository', c.repositoryUrl), link('docs', c.docsUrl)].filter(Boolean).join(' · ');
    lines.push(`## ${name}`, '', head, '', '| Title | Named collection | Purpose | Variant | Status | Watch | Sources | Production record |', '|---|---|---|---|---|---|---|---|');
    for (const e of list) {
      const a = e.asset;
      const master = a.delivery?.files?.find((f) => f.role === 'master');
      const variant = [a.variant?.language, a.variant?.shape, a.variant?.edition].filter(Boolean).join(' ');
      const sources = (a.sources || []).map((s, i) => link(s.title || `${s.role} ${i + 1}`, s.current.webUrl || s.current.repositoryUrl) + (s.baseline.status === 'unverified' ? ' (baseline unverified)' : '')).join('<br>');
      const pending = (a.review?.unresolvedSourceChanges?.length || 0) + (changed.get(a.assetId) || 0);
      const status = pending ? `${a.lifecycle} (${pending} source change to review)` : a.lifecycle;
      lines.push(`| ${cell(e.title)} | ${cell(a.namedCollection)} | ${cell(a.purpose)} | ${cell(variant)} | ${cell(status)} | ${master ? link('watch', master.webUrl) || cell(basename(master.libraryPath)) : ''} | ${sources} | ${cell(e.origin)} |`);
    }
    lines.push('');
  }
  return lines.join('\n');
}

export function renderSources(reverse, entries) {
  const titles = new Map(entries.map((e) => [e.asset.assetId, e.title]));
  const lines = ['# Media by source', '', 'Which media depends on each source document or repository path. Generated; do not edit.', ''];
  if (!reverse.size) lines.push('No recorded sources yet.', '');
  for (const [key, { source, assets }] of [...reverse.entries()].sort()) {
    lines.push(`## ${source.title || key}`, '', link('open source', source.current.webUrl || source.current.repositoryUrl) || `\`${key}\``, '');
    for (const id of assets) lines.push(`- ${titles.get(id)} (\`${id}\`)`);
    lines.push('');
  }
  return lines.join('\n');
}

const readJson = (p) => JSON.parse(readFileSync(p, 'utf8').replace(/^\uFEFF/, ''));

export function run(flags, env = process.env) {
  const jobsDir = flags.jobs || env.MEDIA_STUDIO_ROOT;
  if (!jobsDir) throw new Error('set MEDIA_STUDIO_ROOT or pass --jobs <dir>');
  const jobsRoot = resolve(jobsDir);
  const out = resolve(flags.out || join(jobsRoot, 'catalog'));
  const registry = readJson(flags.registry || join(repoRoot, 'registry', 'product-video-delivery.json'));
  const overlayPath = flags.overlay || [env.AGENTHUB_OVERLAY, join(repoRoot, '..', 'agenthub-private')]
    .filter((p) => p && p !== 'off').map((p) => join(p, 'privacy', 'product-video-delivery.json')).find((p) => existsSync(p));
  const overlay = overlayPath && env.AGENTHUB_OVERLAY !== 'off' ? readJson(overlayPath) : null;
  const schema = readJson(join(packageRoot, 'schemas', 'job.schema.json'));
  const records = [];
  let jobsWithout = 0;
  const problems = [];
  for (const file of findJobFiles(jobsRoot)) {
    if (file === out || file.startsWith(out + sep)) continue;
    let job;
    try { job = readJson(file); } catch (e) { problems.push(`${file}: unreadable job file (${e.message})`); continue; }
    if (job.asset) records.push({ asset: job.asset, origin: file, jobTitle: job.title });
    else jobsWithout++;
  }
  const retained = join(out, 'assets');
  if (existsSync(retained)) for (const name of readdirSync(retained).filter((n) => n.endsWith('.json')).sort()) {
    const file = join(retained, name);
    try { const rec = readJson(file); records.push({ asset: rec.asset, origin: rec.origin || file, jobTitle: rec.title, retained: true }); } catch (e) { problems.push(`${file}: unreadable retained record (${e.message})`); }
  }
  const built = buildCatalog({ records, collections: loadCollections(registry, overlay, env), schema, policy: namingPolicy(registry) });
  problems.push(...built.problems);
  const sourceChanges = checkSourceFreshness(built.entries, flags.hashLocal);
  const summary = { jobsRoot, out, overlay: Boolean(overlay), assets: built.entries.length, jobsWithoutAsset: jobsWithout, sources: built.reverse.size, sourceChanges, problems };
  if (!flags.check) {
    mkdirSync(retained, { recursive: true });
    for (const e of built.entries) writeFileSync(join(retained, `${e.asset.assetId}.json`), `${JSON.stringify({ origin: e.origin, title: e.title, asset: e.asset }, null, 2)}\n`);
    const catalog = built.entries.map((e) => ({ assetId: e.asset.assetId, title: e.title, collectionId: e.asset.collectionId, collection: e.collection.displayName, driveFolderUrl: e.collection.driveFolderUrl ?? null, repositoryUrl: e.collection.repositoryUrl ?? null, docsUrl: e.collection.docsUrl ?? null, productionRecord: e.origin, asset: e.asset }));
    writeFileSync(join(out, 'catalog.json'), `${JSON.stringify({ generatedAt: new Date().toISOString(), assets: catalog }, null, 2)}\n`);
    writeFileSync(join(out, 'README.md'), `${renderReadme(built.entries, sourceChanges)}\n`);
    writeFileSync(join(out, 'sources.md'), `${renderSources(built.reverse, built.entries)}\n`);
  }
  return summary;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const summary = run(parseArgs(process.argv.slice(2)));
    console.log(JSON.stringify(summary, null, 2));
    process.exit(summary.problems.length ? 1 : 0);
  } catch (e) {
    console.error(`media-catalog: ${e.message}`);
    process.exit(2);
  }
}
