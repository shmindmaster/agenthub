import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { run, checkNames, loadCollections } from '../scripts/media-catalog.mjs';

const registry = {
  schemaVersion: 3,
  libraryPolicy: { maxFolderNameWords: 2, fileTitleWords: { min: 3, max: 4 } },
  products: [{ productId: 'acme', displayName: 'Acme', aliases: [], repositoryUrl: 'https://github.com/example/acme', docsUrl: 'https://github.com/example/acme/tree/main/docs', libraryFolder: 'Acme', deliveryEligible: true }],
};
const overlay = {
  libraryPolicy: { currentRoot: 'F:/Lib' },
  products: [{ productId: 'person', displayName: 'Person', aliases: [], libraryFolder: 'Person', deliveryEligible: true }],
  collectionReferences: { collections: { acme: { driveFolderId: 'abcdefghijkl', driveFolderUrl: 'https://drive.google.com/drive/folders/abcdefghijkl' } } },
};
const sha = 'a'.repeat(64);
const asset = (over = {}) => ({
  assetId: 'acme-portal-walkthrough', collectionId: 'acme', namedCollection: 'Portal', purpose: 'walkthrough', lifecycle: 'current',
  sources: [
    { role: 'authored', provider: 'onedrive', title: 'Portal spec', current: { driveId: 'd1', itemId: 'i1', webUrl: 'https://example.sharepoint.com/spec.docx' }, baseline: { status: 'pinned', cTag: 'c1', checkedAt: '2026-12-07' } },
    { role: 'implementation', provider: 'github', current: { repositoryUrl: 'https://github.com/example/acme', paths: ['src/portal'] }, baseline: { status: 'pinned', commit: 'abc1234' } },
  ],
  delivery: { acceptedAt: '2026-12-07', candidateId: 'cut-a', files: [
    { role: 'master', libraryPath: 'F:/Lib/Acme/Portal/Portal Setup Walkthrough.mp4', driveFileId: 'fileid123456', webUrl: 'https://drive.google.com/file/d/fileid123456/view', sha256: sha },
    { role: 'captions', libraryPath: 'F:/Lib/Acme/Portal/Portal Setup Walkthrough.srt', sha256: sha },
    { role: 'poster', libraryPath: 'F:/Lib/Acme/Portal/Portal Setup Walkthrough Poster.jpg', sha256: sha },
  ] },
  ...over,
});

function fixture(jobs) {
  const root = mkdtempSync(join(tmpdir(), 'media-catalog-'));
  writeFileSync(join(root, 'registry.json'), JSON.stringify(registry));
  writeFileSync(join(root, 'overlay.json'), JSON.stringify(overlay));
  for (const [name, job] of Object.entries(jobs)) {
    mkdirSync(join(root, 'jobs', name), { recursive: true });
    writeFileSync(join(root, 'jobs', name, 'job.json'), JSON.stringify(job));
  }
  const flags = (extra = {}) => ({ jobs: join(root, 'jobs'), out: join(root, 'catalog'), registry: join(root, 'registry.json'), overlay: join(root, 'overlay.json'), ...extra });
  return { root, flags, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}
const job = (a) => ({ kind: 'product-screencast', title: 'Portal Walkthrough', workspace: '/w', repositoryWritePolicy: 'read-only', ...(a ? { asset: a } : {}) });

test('a valid record produces the catalogue, the reverse index and a retained copy', () => {
  const f = fixture({ one: job(asset()), legacy: job(null) });
  try {
    const s = run(f.flags(), {});
    assert.deepEqual(s.problems, []);
    assert.equal(s.assets, 1);
    assert.equal(s.jobsWithoutAsset, 1);
    const readme = readFileSync(join(f.root, 'catalog', 'README.md'), 'utf8');
    assert.match(readme, /## Acme/);
    assert.match(readme, /drive\.google\.com\/drive\/folders\/abcdefghijkl/);
    assert.match(readme, /\[watch\]\(https:\/\/drive\.google\.com\/file\/d\/fileid123456\/view\)/);
    const sources = readFileSync(join(f.root, 'catalog', 'sources.md'), 'utf8');
    assert.match(sources, /## Portal spec[\s\S]*Portal Walkthrough \(`acme-portal-walkthrough`\)/);
    assert.ok(existsSync(join(f.root, 'catalog', 'assets', 'acme-portal-walkthrough.json')));
  } finally { f.cleanup(); }
});

test('a retired job keeps its asset in the catalogue through the retained copy', () => {
  const f = fixture({ one: job(asset()) });
  try {
    run(f.flags(), {});
    rmSync(join(f.root, 'jobs', 'one'), { recursive: true });
    const s = run(f.flags(), {});
    assert.deepEqual(s.problems, []);
    assert.equal(s.assets, 1);
  } finally { f.cleanup(); }
});

test('rerunning with the job still present does not report its own retained copy as a duplicate', () => {
  const f = fixture({ one: job(asset()) });
  try {
    run(f.flags(), {});
    const s = run(f.flags(), {});
    assert.deepEqual(s.problems, []);
    assert.equal(s.assets, 1);
  } finally { f.cleanup(); }
});

test('two jobs claiming one assetId are reported', () => {
  const f = fixture({ one: job(asset()), two: job(asset()) });
  try { assert.match(run(f.flags({ check: true }), {}).problems.join('\n'), /also claimed by/); } finally { f.cleanup(); }
});

test('an unknown collection is reported instead of inventing a folder', () => {
  const f = fixture({ one: job(asset({ collectionId: 'acme-inc' })) });
  try { assert.match(run(f.flags({ check: true }), {}).problems.join('\n'), /unknown collectionId "acme-inc"/); } finally { f.cleanup(); }
});

test('a pinned GitHub source without a commit is reported', () => {
  const a = asset();
  delete a.sources[1].baseline.commit;
  const f = fixture({ one: job(a) });
  try { assert.match(run(f.flags({ check: true }), {}).problems.join('\n'), /needs commit/); } finally { f.cleanup(); }
});

test('an unverified baseline is accepted and labelled', () => {
  const a = asset();
  a.sources[0].baseline = { status: 'unverified' };
  a.lifecycle = 'unverified';
  const f = fixture({ one: job(a) });
  try {
    assert.deepEqual(run(f.flags(), {}).problems, []);
    assert.match(readFileSync(join(f.root, 'catalog', 'README.md'), 'utf8'), /baseline unverified/);
  } finally { f.cleanup(); }
});

test('an invalid record is reported against the schema', () => {
  const f = fixture({ one: job(asset({ lifecycle: 'final' })) });
  try { assert.match(run(f.flags({ check: true }), {}).problems.join('\n'), /lifecycle: must be one of/); } finally { f.cleanup(); }
});

test('--check writes nothing', () => {
  const f = fixture({ one: job(asset()) });
  try { run(f.flags({ check: true }), {}); assert.equal(existsSync(join(f.root, 'catalog')), false); } finally { f.cleanup(); }
});

test('file names are 3-4 words without the collection name, companions share the stem', () => {
  const collection = { displayName: 'Acme', aliases: ['Acme Inc'], libraryRoot: 'F:/Lib/Acme' };
  assert.deepEqual(checkNames(asset(), collection), []);
  const bad = asset({ namedCollection: undefined });
  bad.delivery.files = [
    { role: 'master', libraryPath: 'F:/Lib/Acme/Acme Portal Walkthrough final.mp4', sha256: sha },
    { role: 'captions', libraryPath: 'F:/Lib/Acme/other.srt', sha256: sha },
  ];
  const p = checkNames(bad, collection).join('\n');
  assert.match(p, /repeats the collection name/);
  assert.match(p, /version or stage word/);
  assert.match(p, /captions "other.srt" must share the master's name/);
  const long = asset({ namedCollection: undefined });
  long.delivery.files = [{ role: 'master', libraryPath: 'F:/Lib/Acme/Portal Setup And Billing Walkthrough.mp4', sha256: sha }];
  assert.match(checkNames(long, collection).join('\n'), /has 5 words; use 3-4/);
  const short = asset({ namedCollection: undefined });
  short.delivery.files = [{ role: 'master', libraryPath: 'F:/Lib/Acme/Portal.mp4', sha256: sha }];
  assert.match(checkNames(short, collection).join('\n'), /has 1 words; use 3-4/);
  const ordered = asset({ namedCollection: undefined });
  ordered.delivery.files = [{ role: 'master', libraryPath: 'F:/Lib/Acme/01 Portal Setup Walkthrough.mp4', sha256: sha }];
  assert.deepEqual(checkNames(ordered, collection), []);
  const wordy = asset({ namedCollection: 'Customer Portal Launch' });
  wordy.delivery.files = [{ role: 'master', libraryPath: 'F:/Lib/Acme/Customer Portal Launch/Portal Setup Walkthrough.mp4', sha256: sha }];
  assert.match(checkNames(wordy, collection).join('\n'), /longer than 2 words/);
  const deep = asset();
  deep.delivery.files = [{ role: 'master', libraryPath: 'F:/Lib/Acme/Portal/Review/Portal Setup Walkthrough.mp4', sha256: sha }];
  assert.match(checkNames(deep, collection).join('\n'), /more than one named-collection level/);
  const outside = asset();
  outside.delivery.files = [{ role: 'master', libraryPath: 'F:/Lib/Other/Portal Setup Walkthrough.mp4', sha256: sha }];
  assert.match(checkNames(outside, collection).join('\n'), /outside the collection library root/);
});
test('a delivered path relative to the library root is checked against the collection root', () => {
  const collection = { displayName: 'Acme', libraryBase: 'F:/Lib', libraryRoot: 'F:/Lib/Acme' };
  const rel = asset();
  rel.delivery.files = [{ role: 'master', libraryPath: 'Acme/Portal/Portal Setup Walkthrough.mp4', sha256: sha }];
  assert.deepEqual(checkNames(rel, collection), []);
  const wrong = asset();
  wrong.delivery.files = [{ role: 'master', libraryPath: 'Other/Portal/Portal Setup Walkthrough.mp4', sha256: sha }];
  assert.match(checkNames(wrong, collection).join('\n'), /outside the collection library root/);
});
test('a job folder whose name only starts like the output folder is still read', () => {
  const f = fixture({});
  try {
    mkdirSync(join(f.root, 'jobs', 'catalog-extra'), { recursive: true });
    writeFileSync(join(f.root, 'jobs', 'catalog-extra', 'job.json'), JSON.stringify(job(asset())));
    const s = run(f.flags({ out: join(f.root, 'jobs', 'catalog'), check: true }), {});
    assert.equal(s.assets, 1);
  } finally { f.cleanup(); }
});
test('the library root comes from the overlay, else MEDIA_LIBRARY_ROOT, and public rows stay relative', () => {
  assert.equal(loadCollections(registry, overlay).get('acme').libraryRoot, 'F:/Lib/Acme');
  assert.equal(loadCollections(registry, null, { MEDIA_LIBRARY_ROOT: 'G:/Media/' }).get('acme').libraryRoot, 'G:/Media/Acme');
  assert.equal(loadCollections(registry, null, {}).get('acme').libraryRoot, null);
});test('a pinned local source is flagged when its content changes or it goes missing', () => {
  const f = fixture({});
  try {
    const src = join(f.root, 'spec.md');
    writeFileSync(src, 'v1');
    const a = asset();
    a.sources = [{ role: 'authored', provider: 'onedrive', title: 'Spec', current: { localPath: src }, baseline: { status: 'pinned', sha256: createHash('sha256').update('v1').digest('hex') } }];
    mkdirSync(join(f.root, 'jobs', 'one'), { recursive: true });
    writeFileSync(join(f.root, 'jobs', 'one', 'job.json'), JSON.stringify(job(a)));
    assert.deepEqual(run(f.flags({ check: true }), {}).sourceChanges, []);
    writeFileSync(src, 'v2');
    assert.deepEqual(run(f.flags({ check: true }), {}).sourceChanges, [{ assetId: 'acme-portal-walkthrough', source: src, change: 'content-changed' }]);
    run(f.flags(), {});
    assert.match(readFileSync(join(f.root, 'catalog', 'README.md'), 'utf8'), /1 source change to review/);
    rmSync(src);
    assert.equal(run(f.flags({ check: true }), {}).sourceChanges[0].change, 'inaccessible');
  } finally { f.cleanup(); }
});
