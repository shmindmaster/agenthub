#!/usr/bin/env node
// Turns one app.json into the CloudFormation stack that runs the app on a shared
// ECS-on-EC2 host. Apps differ only by app.json and stack parameters.
//   node ci/aws-app/render.mjs path/to/app.json [--out service.template.json]
import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const DIGEST = '^.+@sha256:[0-9a-f]{64}$';
const SOCKET = '/var/run/postgresql';
const APP_KEYS = ['name', 'hostPort', 'parameters', 'database', 'valkey', 'prepare', 'web'];
const ref = name => ({ Ref: name });
const sub = text => ({ 'Fn::Sub': text });
const imported = suffix => ({ 'Fn::ImportValue': sub(`\${DataStackName}-${suffix}`) });

function fail(message) {
  throw new Error(`app.json: ${message}`);
}

function check(app) {
  for (const key of Object.keys(app)) if (!APP_KEYS.includes(key)) fail(`unknown key "${key}"`);
  if (!/^[a-z][a-z0-9-]{1,20}$/.test(app.name ?? '')) fail('"name" must be 2-21 lowercase characters');
  if (!Number.isInteger(app.hostPort) || app.hostPort < 1024 || app.hostPort > 65535) fail('"hostPort" must be 1024-65535');
  if (!app.web) fail('"web" is required');
  if (!Number.isInteger(app.web.port) || app.web.port < 1 || app.web.port > 65535) fail('"web.port" must be 1-65535');
  if (!Number.isInteger(app.web.memory) || app.web.memory < 1) fail('"web.memory" must be a positive integer');
  if (app.prepare && !app.database) fail('"prepare" needs "database"');
  if (app.database && !/^[a-z][a-z0-9_]*$/.test(app.database.name ?? '')) fail('"database.name" is required');
  if (app.database && !/^[a-z][a-z0-9_]*$/.test(app.database.ownerRole ?? '')) fail('"database.ownerRole" is required');
  for (const [label, part, defaultMemory, defaultReservation] of [
    ['database', app.database, 512, 256],
    ['prepare', app.prepare, 512, 128],
    ['web', app.web, app.web.memory, app.web.memory],
  ]) {
    if (!part) continue;
    const memory = part.memory ?? defaultMemory;
    const reservation = part.reservation ?? defaultReservation;
    if (!Number.isInteger(memory) || memory < 1) fail(`"${label}.memory" must be a positive integer`);
    if (!Number.isInteger(reservation) || reservation < 1) fail(`"${label}.reservation" must be a positive integer`);
    if (reservation > memory) fail(`"${label}.reservation" exceeds its memory`);
  }
}

/** Environment values may use ${Parameter}, ${DocumentsBucket} and AWS pseudo parameters. */
function value(text, parameters) {
  if (typeof text !== 'string') fail('environment values must be strings');
  const names = [...text.matchAll(/\$\{([^}]+)\}/g)].map(match => match[1]);
  if (!names.length) return text;
  const variables = {};
  for (const name of names) {
    if (name === 'DocumentsBucket') variables[name] = imported('documents-bucket');
    else if (!name.startsWith('AWS::') && !(name in parameters)) fail(`unknown placeholder \${${name}}`);
  }
  return { 'Fn::Sub': Object.keys(variables).length ? [text, variables] : text };
}

const environment = (entries = {}, parameters) =>
  Object.entries(entries).map(([Name, text]) => ({ Name, Value: value(text, parameters) }));

// Each secret is one key of the app's single Secrets Manager secret.
const secrets = (entries = {}) =>
  Object.entries(entries).map(([Name, key]) => {
    if (!/^[A-Z][A-Z0-9_]*$/.test(key)) fail(`secret "${Name}" must name a key like OWNER_PASSWORD, not a value`);
    return { Name, ValueFrom: sub(`\${RuntimeSecretArn}:${key}::`) };
  });

export function render(app) {
  check(app);
  const { name, database, valkey, prepare, web } = app;
  const root = `/var/lib/apps/${name}`;
  const parameters = {
    DataStackName: { Type: 'String', Default: `${name}-data` },
    ClusterName: { Type: 'String' },
    InstanceId: { Type: 'AWS::EC2::Instance::Id', Description: 'The host that holds the data volume' },
    RuntimeSecretArn: { Type: 'String', AllowedPattern: '^arn:aws[a-z-]*:secretsmanager:.+$' },
    AppImage: { Type: 'String', AllowedPattern: DIGEST, Description: 'Application image pinned by digest' },
    AppUrl: { Type: 'String', AllowedPattern: '^https://[A-Za-z0-9.-]+$', Description: 'Public origin of the app' },
    DesiredCount: { Type: 'Number', Default: 0, AllowedValues: [0, 1] },
  };
  if (database) {
    parameters.PostgresImage = { Type: 'String', AllowedPattern: DIGEST, Description: 'pgvector PostgreSQL 18, pinned' };
    parameters.ToolsImage = { Type: 'String', AllowedPattern: DIGEST, Description: 'AWS CLI image, pinned' };
    parameters.BackupScheduleState = { Type: 'String', Default: 'DISABLED', AllowedValues: ['ENABLED', 'DISABLED'] };
  }
  if (valkey) parameters.ValkeyImage = { Type: 'String', AllowedPattern: DIGEST, Description: 'Valkey 8, pinned' };
  for (const [key, definition] of Object.entries(app.parameters ?? {})) {
    if (key in parameters) fail(`parameter "${key}" is reserved`);
    parameters[key] = { Type: 'String', ...definition };
  }

  const logs = stream => ({
    LogDriver: 'awslogs',
    Options: { 'awslogs-group': imported('log-group'), 'awslogs-region': ref('AWS::Region'), 'awslogs-stream-prefix': stream },
  });
  const socket = { SourceVolume: 'pgsocket', ContainerPath: SOCKET };
  const volumes = [];
  const containers = [];
  const webDependencies = [];

  if (database) {
    volumes.push(
      { Name: 'volume', Host: { SourcePath: root } },
      { Name: 'pgdata', Host: { SourcePath: `${root}/postgres` } },
      { Name: 'pgsocket', Host: { SourcePath: `${root}/run` } },
    );
    containers.push(
      {
        // Without this, an unmounted volume would put the database on the host's root disk.
        Name: 'volume-check', Image: ref('PostgresImage'), Essential: false, Memory: 64, MemoryReservation: 16,
        EntryPoint: ['test', '-f', '/volume/.app-volume'],
        MountPoints: [{ SourceVolume: 'volume', ContainerPath: '/volume', ReadOnly: true }],
        LogConfiguration: logs('app'),
      },
      {
        Name: 'postgres', Image: ref('PostgresImage'), Essential: true,
        Memory: database.memory ?? 512, MemoryReservation: database.reservation ?? 256,
        DependsOn: [{ ContainerName: 'volume-check', Condition: 'SUCCESS' }],
        // The socket is the only way in: no network port for other containers to reach.
        Command: ['postgres', '-c', 'listen_addresses=', '-c', `shared_buffers=${database.sharedBuffersMB ?? 96}MB`,
          '-c', `max_connections=${database.maxConnections ?? 40}`],
        Environment: [
          { Name: 'POSTGRES_USER', Value: database.ownerRole },
          { Name: 'POSTGRES_DB', Value: database.name },
          { Name: 'POSTGRES_INITDB_ARGS', Value: '--auth-local=scram-sha-256 --auth-host=scram-sha-256' },
        ],
        Secrets: secrets({ POSTGRES_PASSWORD: 'OWNER_PASSWORD' }),
        MountPoints: [{ SourceVolume: 'pgdata', ContainerPath: '/var/lib/postgresql' }, socket],
        HealthCheck: {
          // PID 1 is the entrypoint script until first-boot initialization has finished.
          Command: ['CMD-SHELL', `test "$(cat /proc/1/comm)" = postgres && pg_isready -h ${SOCKET} -U ${database.ownerRole} -d ${database.name}`],
          Interval: 10, Retries: 10, StartPeriod: 30,
        },
        LogConfiguration: logs('app'),
      },
    );
    if (!prepare) webDependencies.push({ ContainerName: 'postgres', Condition: 'HEALTHY' });
  }

  if (valkey) {
    const memory = valkey.memory ?? 96;
    volumes.push(valkey.persist ? { Name: 'valkey', Host: { SourcePath: `${root}/valkey` } } : { Name: 'valkey' });
    if (valkey.persist && !database) fail('"valkey.persist" needs the data volume of a "database"');
    containers.push({
      Name: 'valkey', Image: ref('ValkeyImage'), Essential: true, Memory: memory, MemoryReservation: Math.min(32, memory),
      ...(valkey.persist ? { DependsOn: [{ ContainerName: 'volume-check', Condition: 'SUCCESS' }] } : {}),
      Command: ['valkey-server', '--port', '0', '--unixsocket', '/data/valkey.sock', '--unixsocketperm', '777',
        '--maxmemory', `${Math.floor((memory * 2) / 3)}mb`, ...(valkey.persist ? ['--appendonly', 'yes'] : [])],
      MountPoints: [{ SourceVolume: 'valkey', ContainerPath: '/data' }],
      HealthCheck: { Command: ['CMD', 'valkey-cli', '-s', '/data/valkey.sock', 'ping'], Interval: 10, Retries: 5 },
      LogConfiguration: logs('app'),
    });
    webDependencies.push({ ContainerName: 'valkey', Condition: 'HEALTHY' });
  }

  if (prepare) {
    containers.push({
      Name: 'prepare', Image: ref('AppImage'), Essential: false,
      Memory: prepare.memory ?? 512, MemoryReservation: prepare.reservation ?? 128,
      DependsOn: [{ ContainerName: 'postgres', Condition: 'HEALTHY' }],
      EntryPoint: prepare.command,
      Environment: environment(prepare.environment, parameters),
      Secrets: secrets(prepare.secrets),
      MountPoints: [socket],
      LogConfiguration: logs('app'),
    });
    webDependencies.unshift({ ContainerName: 'prepare', Condition: 'SUCCESS' });
  }

  containers.push({
    Name: 'web', Image: ref('AppImage'), Essential: true,
    Memory: web.memory, MemoryReservation: web.reservation ?? web.memory,
    ...(webDependencies.length ? { DependsOn: webDependencies } : {}),
    ...(web.command ? { Command: web.command } : {}),
    PortMappings: [{ ContainerPort: web.port, HostPort: app.hostPort, Protocol: 'tcp' }],
    LinuxParameters: { InitProcessEnabled: true, ...(web.sharedMemoryMB ? { SharedMemorySize: web.sharedMemoryMB } : {}) },
    Environment: environment(web.environment, parameters),
    Secrets: secrets(web.secrets),
    MountPoints: [
      ...(database ? [socket] : []),
      ...(valkey ? [{ SourceVolume: 'valkey', ContainerPath: '/run/valkey' }] : []),
    ],
    ...(web.healthCheck
      ? { HealthCheck: { Command: web.healthCheck, Interval: 30, Retries: 3, StartPeriod: web.startPeriod ?? 90 } }
      : {}),
    LogConfiguration: logs('app'),
  });

  const onHost = { Type: 'memberOf', Expression: sub('ec2InstanceId == ${InstanceId}') };
  const task = (family, definition) => ({
    Type: 'AWS::ECS::TaskDefinition',
    Properties: {
      Family: `${name}-${family}`, NetworkMode: 'bridge', RequiresCompatibilities: ['EC2'],
      ExecutionRoleArn: imported('execution-role'),
      // The data directory is on one instance; this covers scheduled and manual runs too.
      PlacementConstraints: [onHost], ...definition,
    },
  });

  const resources = {
    AppTask: task('app', { TaskRoleArn: imported('task-role'), ...(volumes.length ? { Volumes: volumes } : {}), ContainerDefinitions: containers }),
    AppService: {
      Type: 'AWS::ECS::Service',
      Properties: {
        ServiceName: `${name}-app`, Cluster: ref('ClusterName'), TaskDefinition: ref('AppTask'),
        LaunchType: 'EC2', DesiredCount: ref('DesiredCount'),
        // One instance and stop-before-start; rebalancing needs room for a second task.
        AvailabilityZoneRebalancing: 'DISABLED',
        PlacementConstraints: [onHost],
        // Stop before start: one task owns the data directory and the host port.
        DeploymentConfiguration: {
          MaximumPercent: 100, MinimumHealthyPercent: 0,
          DeploymentCircuitBreaker: { Enable: true, Rollback: true },
        },
      },
    },
  };

  if (database) Object.assign(resources, backupResources(name, database, { logs, socket, task, root }));

  return {
    AWSTemplateFormatVersion: '2010-09-09',
    Description: `${name} on the shared ECS-on-EC2 host (rendered by ci/aws-app/render.mjs; edit app.json, not this file)`,
    Parameters: parameters,
    Resources: resources,
  };
}

function backupResources(name, database, { logs, socket, task, root }) {
  const volumes = [{ Name: 'pgsocket', Host: { SourcePath: `${root}/run` } }, { Name: 'scratch' }];
  const scratch = { SourceVolume: 'scratch', ContainerPath: '/backup' };
  const bucket = [{ Name: 'BACKUP_BUCKET', Value: imported('backups-bucket') }, { Name: 'AWS_REGION', Value: ref('AWS::Region') }];
  const postgresEnvironment = [
    { Name: 'PGHOST', Value: SOCKET }, { Name: 'PGUSER', Value: database.ownerRole }, { Name: 'PGDATABASE', Value: database.name },
  ];
  const container = (Name, Image, script, extra) => ({
    Name, Image: ref(Image), Memory: 256, MemoryReservation: 64, EntryPoint: ['sh', '-ec'], Command: [script],
    LogConfiguration: logs('backup'), ...extra,
  });

  const dump = `chmod 777 /backup && pg_dump -Fc -f "/backup/${name}-$(date -u +%Y%m%dT%H%M%SZ).dump"`;
  // Read each upload back: a size that differs fails the task.
  const upload = [
    'for file in /backup/*.dump; do key="postgres/$(basename "$file")"',
    'aws s3 cp "$file" "s3://$BACKUP_BUCKET/$key" --only-show-errors',
    'local=$(wc -c < "$file")',
    'remote=$(aws s3api head-object --bucket "$BACKUP_BUCKET" --key "$key" --query ContentLength --output text)',
    'test "$local" -eq "$remote"; echo "uploaded $key $remote bytes"; done',
  ].join('; ');
  const fetch = [
    'key=$(aws s3api list-objects-v2 --bucket "$BACKUP_BUCKET" --prefix postgres/ --query "sort_by(Contents,&Key)[-1].Key" --output text)',
    'aws s3 cp "s3://$BACKUP_BUCKET/$key" /backup/restore.dump --only-show-errors',
    'echo "fetched $key"',
  ].join('; ');
  // Restores into a scratch database on the same server; the live database is not touched.
  const restore = [
    'dropdb --if-exists restore_check; createdb restore_check',
    'trap "dropdb --if-exists restore_check" EXIT',
    'pg_restore -d restore_check --exit-on-error /backup/restore.dump',
    'count="SELECT count(*) FROM pg_tables WHERE schemaname NOT IN (\'pg_catalog\', \'information_schema\')"',
    'restored=$(psql -d restore_check -Atc "$count"); live=$(psql -Atc "$count")',
    'echo "restore check: $restored tables restored, $live live"',
    'test "$restored" -gt 0',
  ].join('; ');

  return {
    BackupTask: task('backup', {
      TaskRoleArn: imported('backup-role'), Volumes: volumes,
      ContainerDefinitions: [
        container('dump', 'PostgresImage', dump, {
          Essential: false, Environment: postgresEnvironment, Secrets: secrets({ PGPASSWORD: 'OWNER_PASSWORD' }),
          MountPoints: [socket, scratch],
        }),
        container('upload', 'ToolsImage', upload, {
          Essential: true, DependsOn: [{ ContainerName: 'dump', Condition: 'SUCCESS' }],
          Environment: bucket, MountPoints: [scratch],
        }),
      ],
    }),
    RestoreCheckTask: task('restore-check', {
      TaskRoleArn: imported('backup-role'), Volumes: volumes,
      ContainerDefinitions: [
        container('fetch', 'ToolsImage', fetch, { Essential: false, Environment: bucket, MountPoints: [scratch] }),
        container('restore', 'PostgresImage', restore, {
          Essential: true, DependsOn: [{ ContainerName: 'fetch', Condition: 'SUCCESS' }],
          Environment: postgresEnvironment, Secrets: secrets({ PGPASSWORD: 'OWNER_PASSWORD' }),
          MountPoints: [socket, scratch],
        }),
      ],
    }),
    BackupScheduleRole: {
      Type: 'AWS::IAM::Role',
      Properties: {
        AssumeRolePolicyDocument: {
          Version: '2012-10-17',
          Statement: [{
            Effect: 'Allow', Principal: { Service: 'scheduler.amazonaws.com' }, Action: 'sts:AssumeRole',
            Condition: { StringEquals: { 'aws:SourceAccount': ref('AWS::AccountId') } },
          }],
        },
        Policies: [{
          PolicyName: 'RunBackup',
          PolicyDocument: {
            Version: '2012-10-17',
            Statement: [
              { Effect: 'Allow', Action: 'ecs:RunTask', Resource: ref('BackupTask') },
              { Effect: 'Allow', Action: 'iam:PassRole', Resource: [imported('backup-role'), imported('execution-role')] },
            ],
          },
        }],
      },
    },
    BackupSchedule: {
      Type: 'AWS::Scheduler::Schedule',
      Properties: {
        Name: `${name}-daily-backup`, ScheduleExpression: 'cron(15 8 * * ? *)',
        FlexibleTimeWindow: { Mode: 'OFF' }, State: ref('BackupScheduleState'),
        Target: {
          Arn: sub('arn:${AWS::Partition}:ecs:${AWS::Region}:${AWS::AccountId}:cluster/${ClusterName}'),
          RoleArn: { 'Fn::GetAtt': ['BackupScheduleRole', 'Arn'] },
          EcsParameters: { LaunchType: 'EC2', TaskDefinitionArn: ref('BackupTask') },
        },
      },
    },
  };
}

function main(argv) {
  const [input, flag, output] = argv;
  if (!input || (flag && (flag !== '--out' || !output))) {
    console.error('usage: render.mjs <app.json> [--out <template.json>]');
    return 2;
  }
  const text = `${JSON.stringify(render(JSON.parse(readFileSync(input, 'utf8'))), null, 2)}\n`;
  if (output) writeFileSync(output, text);
  else process.stdout.write(text);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
