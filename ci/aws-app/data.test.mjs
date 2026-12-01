import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const template = readFileSync(new URL('./data.template.yaml', import.meta.url), 'utf8');

test('volume replacement updates the mount association after attachment', () => {
  assert.match(template, /allowedPattern: '\^vol-\[0-9a-f\]\+\$'/);
  assert.match(template, /volume=\{\{ VolumeId \}\}/);
  assert.match(template, /DependsOn: DataVolumeAttachment/);
  assert.match(template, /Parameters:\s+VolumeId: \[!Ref DataVolume\]/);
});
