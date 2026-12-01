#!/usr/bin/env node
// Runs the task definitions of a rendered service template on one Docker host, so
// an app.json is proven (start order, health checks, limits, backup, restore)
// before anything is created in AWS. Not a deployment tool.
//   node ci/aws-app/local-run.mjs <template.json> <settings.json> up|backup|restore-check|down
//
// settings.json: {"parameters": {...}, "secrets": {"KEY": "value"},
//   "imports": {"backups-bucket": "..."}, "root": "/tmp/app",
//   "environment": {"ToolsImage": {"AWS_ENDPOINT_URL_S3": "..."}}}
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const TASKS = { up: 'AppTask', backup: 'BackupTask', 'restore-check': 'RestoreCheckTask' };
const [DOCKER, ...DOCKER_ARGS] = (process.env.DOCKER_CMD || 'docker').split(' ');

export function resolve(node, settings) {
  if (Array.isArray(node)) return node.map(item => resolve(item, settings));
  if (!node || typeof node !== 'object') return node;
  const lookup = name => {
    if (name === 'AWS::Region') return settings.region ?? 'us-east-2';
    const found = settings.parameters?.[name];
    if (found === undefined) throw new Error(`settings.parameters.${name} is missing`);
    return found;
  };
  if ('Ref' in node) return lookup(node.Ref);
  if ('Fn::ImportValue' in node) {
    const text = node['Fn::ImportValue']['Fn::Sub'];
    const suffix = text.replace('${DataStackName}-', '');
    const found = settings.imports?.[suffix];
    if (found === undefined) throw new Error(`settings.imports.${suffix} is missing`);
    return found;
  }
  if ('Fn::Sub' in node) {
    const [text, variables = {}] = [node['Fn::Sub']].flat();
    return text.replace(/\$\{([^}]+)\}/g, (_, name) =>
      name in variables ? resolve(variables[name], settings) : lookup(name));
  }
  return Object.fromEntries(Object.entries(node).map(([key, item]) => [key, resolve(item, settings)]));
}

/** Containers in an order that satisfies DependsOn. */
export function order(containers) {
  const done = [];
  const pending = [...containers];
  while (pending.length) {
    const next = pending.findIndex(container =>
      (container.DependsOn ?? []).every(need => done.some(other => other.Name === need.ContainerName)));
    if (next < 0) throw new Error('DependsOn cannot be satisfied');
    done.push(...pending.splice(next, 1));
  }
  return done;
}

const quote = text => `'${String(text).replaceAll("'", "'\\''")}'`;

export function dockerArguments(container, task, settings, prefix, app) {
  const args = ['run', '-d', '--name', `${prefix}-${container.Name}`, '--memory', `${container.Memory}m`];
  if (container.MemoryReservation) args.push('--memory-reservation', `${container.MemoryReservation}m`);
  const linux = container.LinuxParameters ?? {};
  if (linux.InitProcessEnabled) args.push('--init');
  if (linux.SharedMemorySize) args.push('--shm-size', `${linux.SharedMemorySize}m`);
  for (const port of container.PortMappings ?? []) args.push('-p', `127.0.0.1:${port.HostPort}:${port.ContainerPort}`);
  for (const mount of container.MountPoints ?? []) {
    const volume = task.Volumes.find(item => item.Name === mount.SourceVolume);
    const source = volume.Host
      ? volume.Host.SourcePath.replace(`/var/lib/apps/${app}`, settings.root)
      : `${prefix}-${volume.Name}`;
    args.push('-v', `${source}:${mount.ContainerPath}${mount.ReadOnly ? ':ro' : ''}`);
  }
  const environment = Object.fromEntries((container.Environment ?? []).map(item => [item.Name, item.Value]));
  for (const secret of container.Secrets ?? []) {
    const key = secret.ValueFrom.split(':').at(-3);
    if (settings.secrets?.[key] === undefined) throw new Error(`settings.secrets.${key} is missing`);
    environment[secret.Name] = settings.secrets[key];
  }
  Object.assign(environment, settings.environment?.[container.imageParameter] ?? {});
  for (const [name, text] of Object.entries(environment)) args.push('-e', `${name}=${text}`);
  const health = container.HealthCheck;
  if (health) {
    const [kind, ...command] = health.Command;
    args.push('--health-cmd', kind === 'CMD-SHELL' ? command.join(' ') : command.map(quote).join(' '),
      '--health-interval', '3s', '--health-retries', '40', '--health-start-period', `${health.StartPeriod ?? 0}s`);
  }
  const [entry, ...entryArguments] = container.EntryPoint ?? [];
  if (entry) args.push('--entrypoint', entry);
  args.push(container.Image, ...entryArguments, ...(container.Command ?? []));
  return args;
}

const docker = (args, options = {}) =>
  execFileSync(DOCKER, [...DOCKER_ARGS, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...options }).trim();
const logs = name => spawnSync(DOCKER, [...DOCKER_ARGS, 'logs', '--tail', '40', name], { stdio: 'inherit' });
const sleep = milliseconds => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);

function waitFor(name, condition) {
  if (condition === 'SUCCESS') {
    const code = docker(['wait', name]);
    if (code !== '0') { logs(name); throw new Error(`${name} exited with ${code}`); }
    return;
  }
  for (let attempt = 0; attempt < 600; attempt += 1) {
    const [state, health] = docker(['inspect', '-f',
      '{{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{end}}', name]).split(' ');
    if (state !== 'running') { logs(name); throw new Error(`${name} is ${state}`); }
    if (health === 'healthy') return;
    sleep(500);
  }
  logs(name);
  throw new Error(`${name} did not become healthy`);
}

function containersOf(task, settings, template) {
  const raw = template.Resources[task].Properties.ContainerDefinitions;
  return raw.map(definition => ({ ...resolve(definition, settings), imageParameter: definition.Image.Ref }));
}

function run(action, template, settings) {
  const app = template.Resources.AppTask.Properties.Family.replace(/-app$/, '');
  const names = Object.keys(TASKS).filter(key => template.Resources[TASKS[key]]);
  if (action === 'down') {
    for (const name of names) {
      const task = template.Resources[TASKS[name]].Properties;
      const prefix = `${app}-${name}`;
      for (const container of task.ContainerDefinitions) spawnSync(DOCKER, [...DOCKER_ARGS, 'rm', '-f', `${prefix}-${container.Name}`]);
      for (const volume of task.Volumes ?? []) {
        if (!volume.Host) spawnSync(DOCKER, [...DOCKER_ARGS, 'volume', 'rm', '-f', `${prefix}-${volume.Name}`]);
      }
    }
    return;
  }
  const task = template.Resources[TASKS[action]].Properties;
  const prefix = `${app}-${action}`;
  const containers = order(containersOf(TASKS[action], settings, template));
  if (action !== 'up') run_cleanup(containers, task, prefix);
  for (const container of containers) {
    for (const need of container.DependsOn ?? []) waitFor(`${prefix}-${need.ContainerName}`, need.Condition);
    docker(dockerArguments(container, task, settings, prefix, app));
    console.log(`started ${prefix}-${container.Name}`);
  }
  for (const container of containers.filter(item => item.Essential)) {
    const name = `${prefix}-${container.Name}`;
    if (action === 'up') {
      if (container.HealthCheck) waitFor(name, 'HEALTHY');
    } else {
      waitFor(name, 'SUCCESS');
      logs(name);
    }
    console.log(`${name} ok`);
  }
}

// A one-off task starts from empty containers and scratch space every time.
function run_cleanup(containers, task, prefix) {
  for (const container of containers) spawnSync(DOCKER, [...DOCKER_ARGS, 'rm', '-f', `${prefix}-${container.Name}`]);
  for (const volume of task.Volumes ?? []) {
    if (!volume.Host) spawnSync(DOCKER, [...DOCKER_ARGS, 'volume', 'rm', '-f', `${prefix}-${volume.Name}`]);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [templatePath, settingsPath, action] = process.argv.slice(2);
  if (!templatePath || !settingsPath || !(action in TASKS || action === 'down')) {
    console.error('usage: local-run.mjs <template.json> <settings.json> up|backup|restore-check|down');
    process.exitCode = 2;
  } else {
    const read = path => JSON.parse(readFileSync(path, 'utf8'));
    try {
      run(action, read(templatePath), read(settingsPath));
    } catch (error) {
      console.error(error.message);
      process.exitCode = 1;
    }
  }
}
