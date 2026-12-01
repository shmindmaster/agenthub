import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const host = readFileSync(new URL('./host.template.yaml', import.meta.url), 'utf8');
const web = readFileSync(new URL('./web.template.yaml', import.meta.url), 'utf8');

test('host ingress is restricted to one app port and the VPC origin service group', () => {
  assert.match(host, /FromPort: !Ref AppPort/);
  assert.match(host, /ToPort: !Ref AppPort/);
  assert.match(host, /SourceSecurityGroupId: !Ref VpcOriginSecurityGroupId/);
  assert.doesNotMatch(host, /SourcePrefixListId/);
});

test('both app origin header variants assert the viewer protocol as HTTPS', () => {
  const headers = web.match(/OriginCustomHeaders: !If[\s\S]*?\n            - !Ref "AWS::NoValue"/)[0];
  assert.equal((headers.match(/HeaderName: X-Forwarded-Proto, HeaderValue: https/g) ?? []).length, 2);
  assert.match(headers, /HeaderName: X-Origin-Verify, HeaderValue: !Ref OriginVerifyHeader/);
  assert.equal((web.match(/OriginRequestPolicyId: !If \[Vpc, 216adef6-5c7f-47e4-b989-5492eafa07d3, b689b0a8-53d0-40ab-baf2-68738e2966ac\]/g) ?? []).length, 2);
});
