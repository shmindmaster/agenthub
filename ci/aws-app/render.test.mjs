// node --test ci/aws-app/*.test.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { dockerArguments, order, resolve } from './local-run.mjs';
import { render } from './render.mjs';

const example = () => JSON.parse(readFileSync(new URL('./examples/web-api.app.json', import.meta.url), 'utf8'));
const containers = template => Object.fromEntries(
  template.Resources.AppTask.Properties.ContainerDefinitions.map(item => [item.Name, item]));

test('one task stops before the next starts and stays on the host with its volume', () => {
  const { AppService } = render(example()).Resources;
  assert.equal(AppService.Properties.DeploymentConfiguration.MaximumPercent, 100);
  assert.equal(AppService.Properties.DeploymentConfiguration.MinimumHealthyPercent, 0);
  assert.deepEqual(AppService.Properties.PlacementConstraints,
    [{ Type: 'memberOf', Expression: { 'Fn::Sub': 'ec2InstanceId == ${InstanceId}' } }]);
});

test('PostgreSQL waits for the mounted volume and opens no network port', () => {
  const { postgres, 'volume-check': check, prepare, web } = containers(render(example()));
  assert.deepEqual(check.EntryPoint, ['test', '-f', '/volume/.app-volume']);
  assert.deepEqual(postgres.DependsOn, [{ ContainerName: 'volume-check', Condition: 'SUCCESS' }]);
  assert.ok(postgres.Command.includes('listen_addresses='));
  assert.equal(postgres.PortMappings, undefined);
  assert.equal(prepare.DependsOn[0].Condition, 'HEALTHY');
  assert.deepEqual(web.DependsOn.map(need => need.ContainerName), ['prepare', 'valkey']);
});

test('secrets are keys of the one runtime secret and never literal values', () => {
  const template = render(example());
  const secrets = Object.values(template.Resources)
    .flatMap(resource => resource.Properties.ContainerDefinitions ?? [])
    .flatMap(item => item.Secrets ?? []);
  assert.ok(secrets.length >= 4);
  for (const secret of secrets) assert.match(secret.ValueFrom['Fn::Sub'], /^\$\{RuntimeSecretArn\}:[A-Z0-9_]+::$/);
  const literal = example();
  literal.web.secrets.DATABASE_URL = 'postgresql://owner:hunter2@db/app';
  assert.throws(() => render(literal), /must name a key/);
});

test('images are parameters that require a digest', () => {
  const { Parameters } = render(example());
  for (const name of ['AppImage', 'PostgresImage', 'ValkeyImage', 'ToolsImage']) {
    assert.ok(new RegExp(Parameters[name].AllowedPattern).test(`repo/image@sha256:${'a'.repeat(64)}`));
    assert.ok(!new RegExp(Parameters[name].AllowedPattern).test('repo/image:latest'));
  }
});

test('a web-only app gets no database, volume or backup', () => {
  const template = render({ name: 'site', hostPort: 8101, web: { port: 3000, memory: 256 } });
  assert.deepEqual(Object.keys(template.Resources), ['AppTask', 'AppService']);
  assert.equal(template.Resources.AppTask.Properties.Volumes, undefined);
  assert.equal(template.Parameters.PostgresImage, undefined);
});

test('backups are verified after upload and a restore check exists', () => {
  const { BackupTask, RestoreCheckTask, BackupSchedule } = render(example()).Resources;
  const upload = BackupTask.Properties.ContainerDefinitions[1].Command[0];
  assert.match(upload, /head-object/);
  assert.match(upload, /test "\$local" -eq "\$remote"/);
  assert.match(RestoreCheckTask.Properties.ContainerDefinitions[1].Command[0], /pg_restore -d restore_check --exit-on-error/);
  assert.deepEqual(BackupSchedule.Properties.State, { Ref: 'BackupScheduleState' });
});

test('mistakes in app.json are refused', () => {
  const broken = change => { const app = example(); change(app); return () => render(app); };
  assert.throws(broken(app => { app.extra = 1; }), /unknown key/);
  assert.throws(broken(app => { app.name = 'Bad Name'; }), /name/);
  assert.throws(broken(app => { app.web.reservation = 4096; }), /reservation/);
  assert.throws(broken(app => { delete app.web.port; }), /web.port/);
  assert.throws(broken(app => { delete app.web.memory; }), /web.memory/);
  assert.throws(broken(app => { app.web.port = 65536; }), /web.port/);
  assert.throws(broken(app => { app.database.memory = 100; delete app.database.reservation; }), /database.reservation/);
  assert.throws(broken(app => { app.prepare.memory = 100; delete app.prepare.reservation; }), /prepare.reservation/);
  assert.throws(broken(app => { app.web.environment.X = '${Undeclared}'; }), /unknown placeholder/);
  assert.throws(broken(app => { delete app.database; }), /prepare/);
});

test('the local runner resolves the template and keeps the start order', () => {
  const template = render(example());
  const task = template.Resources.AppTask.Properties;
  const settings = {
    root: '/tmp/sample',
    parameters: Object.fromEntries(Object.keys(template.Parameters).map(name => [name, `${name}-value`])),
    imports: { 'documents-bucket': 'docs', 'log-group': 'logs' },
    secrets: { OWNER_PASSWORD: 'p', OWNER_DATABASE_URL: 'o', APP_DB_PASSWORD: 'a', APP_DATABASE_URL: 'u' },
  };
  const resolved = order(resolve(task.ContainerDefinitions, settings));
  assert.deepEqual(resolved.map(item => item.Name), ['volume-check', 'postgres', 'valkey', 'prepare', 'web']);
  const args = dockerArguments(resolved.at(-1), task, settings, 'sample-up', 'sample');
  assert.ok(args.includes('127.0.0.1:8100:3000'));
  assert.ok(args.includes('/tmp/sample/run:/var/run/postgresql'));
  assert.ok(args.includes('DOCUMENTS_BUCKET=docs'));
  assert.ok(args.includes('DATABASE_URL=u'));
});
