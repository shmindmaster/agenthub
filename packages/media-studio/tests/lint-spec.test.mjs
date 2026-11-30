import test from 'node:test';
import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { lintSpec } from '../kit/marketing/lib/lint.mjs';

// Absolute on every platform, so path resolution inside lintSpec is a no-op.
const SYNTHETIC = resolve('/synthetic');

const io = (receiptExists) => ({
  specDir: SYNTHETIC,
  exists: () => receiptExists,
  readJson: () => ({ clips: { C1: { valid: true, clipSeconds: 10, events: { clicks: 0 } } } }),
});

const validSpec = () => ({
  voice: {
    provider: 'elevenlabs',
    name: 'Narrator',
    model: 'eleven_flash_v2_5',
    settings: { apply_text_normalization: 'on' },
    pronunciationDictionaries: [{ id: 'product', version: '1' }],
  },
  labels: 'SYNTHETIC · NO PHI',
  cta: { text: 'Explore the dashboard', url: 'https://example.com/demo' },
  cuts: [{
    id: 'main',
    ratios: ['16x9'],
    targetSeconds: 3,
    beats: [{
      id: 'B1',
      kind: 'ui',
      narration: 'The dashboard tracks open cases.',
      ui: { sourceJob: join(SYNTHETIC, 'film'), clipId: 'C1' },
    }],
  }],
});

test('lintSpec returns the exact quiet result for a valid synthetic spec', () => {
  assert.deepEqual(
    lintSpec(validSpec(), { forbiddenNames: [], urls: { demo: 'https://example.com/demo' } }, { io: io(true) }),
    {
      ok: true,
      errors: [],
      warnings: [],
      estimates: [{ cut: 'main', estimateSeconds: 2.7, targetSeconds: 3 }],
    },
  );
});

test('lintSpec preserves exact ordered findings and estimates for an invalid synthetic spec', () => {
  const spec = {
    voice: { ownerVoice: true, name: 'Sarosh', provider: 'openai' },
    music: { provider: 'elevenlabs', lengthSeconds: 1 },
    labels: 'REAL PRODUCT',
    cta: { text: 'Try this, unlike CentralReach.', url: 'not-a-url' },
    cuts: [{
      id: 'main',
      ratios: ['16x9'],
      targetSeconds: 4,
      beats: [{
        id: 'B1',
        kind: 'card',
        narration: '90 cases remain.',
        onScreenText: 'The clinic dashboard updates each case throughout every workday',
        ui: { sourceJob: join(SYNTHETIC, 'ghost'), clipId: 'missing' },
        sfx: [{ cue: 'later' }],
      }],
    }],
  };

  assert.deepEqual(
    lintSpec(spec, { forbiddenNames: ['CentralReach'], urls: { demo: 'https://brand.example/demo' } }, { io: io(false) }),
    {
      ok: false,
      errors: [
        { code: 'owner-voice', message: "marketing narration is the owner voice clone only under that job's owner manifest", where: 'voice' },
        { code: 'voice-policy', message: 'owner clone names and celebrity sound-alikes are not allowed', where: 'voice' },
        { code: 'music', message: 'music.prompt is required when music.provider is elevenlabs', where: 'music' },
        { code: 'music', message: 'music.licenseBasis is required (Eleven Music terms limit paid-ad use by plan)', where: 'music' },
        { code: 'forbidden-name', message: 'names "CentralReach", which must never appear in an ad', where: 'cta' },
        { code: 'cta-url', message: 'cta.url is not a valid URL', where: 'cta' },
        { code: 'beat-shape', message: 'card beats must not carry a ui clip', where: 'main/B1' },
        { code: 'clip-missing', message: `capture receipt not found: ${join(SYNTHETIC, 'ghost', 'capture', 'receipt.json')}`, where: 'main/B1' },
        { code: 'sfx-cue', message: 'unsupported cue later', where: 'main/B1' },
        { code: 'music-length', message: 'music.lengthSeconds 1 s is shorter than cut main (4 s target) plus 2 s; the bed must outlast the program (the assets stage re-checks against the measured length)', where: 'music' },
        { code: 'no-ui', message: 'verified demo main has no captured UI proof. Other film modes can use fully generated visuals.', where: 'main' },
      ],
      warnings: [
        { code: 'on-screen-length', message: 'on-screen text longer than 8 words may not survive phone-size reading', where: 'main/B1' },
        { code: 'short', message: 'cut main is estimated at 1.9 s against a 4 s target', where: 'main' },
      ],
      estimates: [{ cut: 'main', estimateSeconds: 1.9, targetSeconds: 4 }],
    },
  );
});


test('synthetic humans of any age, including realistic patients, are valid creative subjects', () => {
  const spec = validSpec();
  spec.creativeMode = 'fictional-story';
  spec.cuts[0].beats.unshift({
    id: 'story', kind: 'broll', truthStatus: 'fictional',
    narration: 'A family imagines a more coordinated healthcare visit.',
    broll: {
      provider: 'openai-image',
      prompt: 'Photorealistic fictional child patient and two adults consulting a clinician in a well-lit room; crisp readable text in imagined app.',
      depictsProductUI: true,
      actor: { kind: 'fictional', role: 'fictional family', ageGroup: 'child', storyPurpose: 'A humane day-in-the-life scene' },
    },
  });
  const result = lintSpec(spec, {}, { io: io(true) });
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.ok(!result.errors.some(e => ['broll-people','broll-fake-ui'].includes(e.code)));
});

test('envisioned UI and fictional people do not require any blur, adult-only flag or generated-real-UI proof', () => {
  const spec = validSpec();
  spec.creativeMode = 'future-vision';
  spec.cuts[0].beats = [
    { id: 'future', kind: 'broll', truthStatus: 'proposed',
      narration: 'A future interface anticipates tomorrow’s work.',
      broll: { provider: 'openai-image',
        prompt: 'Photorealistic patient with clear face and fully readable futuristic care-planning dashboard',
        depictsProductUI: true } },
    { id: 'ask', kind: 'card', narration: 'Explore what could be possible.' },
  ];
  const result = lintSpec(spec, {}, { io: io(true) });
  assert.equal(result.ok, true, JSON.stringify(result.errors));
});
