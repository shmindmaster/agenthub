// node --test ci/aws-app/*.test.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const template = readFileSync(new URL('./web.template.yaml', import.meta.url), 'utf8').replaceAll('\r\n', '\n');

/** The CloudFront function as CloudFormation would substitute it. */
function router(parameters) {
  const block = template.match(/FunctionCode: !Sub \|\n((?: {8}.*\n|\n)+)/)[1];
  const source = block.replace(/^ {8}/gm, '').replace(/\$\{(\w+)\}/g, (_, name) => parameters[name]);
  return new Function(`${source}; return handler;`)();
}

const route = (handler, uri) => handler({ request: { uri } }).uri;
const defaults = name => template.match(new RegExp(`\\n  ${name}:\\n(?:    .*\\n)*?    Default: "?([^"\\n]*)"?\\n`))[1];

test('defaults serve the index, keep files and send other paths to the app document', () => {
  const handler = router({ SpaDocument: defaults('SpaDocument'), SpaPathRegex: defaults('SpaPathRegex') });
  assert.equal(route(handler, '/'), '/index.html');
  assert.equal(route(handler, '/assets/app-1.js'), '/assets/app-1.js');
  assert.equal(route(handler, '/settings/profile'), '/index.html');
  assert.equal(route(handler, '/missing.png'), '/missing.png');
});

test('a path pattern sends dotted slugs to the app document', () => {
  const handler = router({ SpaDocument: '/app.html', SpaPathRegex: '/^\\/(tx|define)\\/[^\\/]+\\/?$/' });
  assert.equal(route(handler, '/tx/notice.v2'), '/app.html');
  assert.equal(route(handler, '/define/term'), '/app.html');
  assert.equal(route(handler, '/tx/a/b.css'), '/tx/a/b.css');
  assert.equal(route(handler, '/'), '/index.html');
});
