import { spawnSync } from 'node:child_process';
import { lstat, mkdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { captureBuildIdentity, root, unknownBuildIdentity, writeBuildIdentity } from './build-identity.mjs';
import { nodeRuntimeError } from '../src/nodeRuntime.js';

const unsupportedNode = nodeRuntimeError(process.versions.node);
if (unsupportedNode !== undefined) {
  console.error(`skills-manager: ${unsupportedNode}`);
  process.exit(1);
}

// Pacote passes its lexical packing root to prepare. A symlinked cache makes
// Arborist treat that root as a Link; npm-packlist then drops bundled deps.
const packingRoot = process.env.npm_package_resolved;
if (packingRoot && path.isAbsolute(packingRoot) && path.resolve(packingRoot) !== root &&
    await realpath(packingRoot) === root) {
  console.error('skills-manager: npm cannot safely bundle the skills backend from a symlinked package path. ' +
    'Retry the original npm/npx command with a canonical npm cache path: ' +
    'npm_config_cache="$(realpath "$(npm config get cache)")" <original command>');
  process.exit(1);
}

// Invalidate the old stamp before any build step can replace part of an output.
for (const relative of ['dist', 'dist/state']) {
  const directory = path.join(root, relative);
  try {
    if (!(await lstat(directory)).isDirectory()) throw new Error(`Build directory must not be a link: ${relative}`);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    await mkdir(directory);
  }
}
await writeBuildIdentity(unknownBuildIdentity);
const before = await captureBuildIdentity();

function run(command, args) {
  const result = spawnSync(command, args, { cwd: root, stdio: 'inherit' });
  if (result.error) {
    console.error(`Could not run ${command}: ${result.error.message}`);
    process.exit(1);
  }
  if (result.status !== 0) process.exit(result.status ?? 1);
}

run(process.execPath, ['scripts/check-package.mjs', '--before-build']);
run('tsc', ['-p', 'tsconfig.json']);

const after = await captureBuildIdentity();
if (before.identity.source === after.identity.source && before.identity.commit === after.identity.commit &&
    before.identity.dirty === after.identity.dirty && before.tree === after.tree) {
  await writeBuildIdentity(after.identity);
}
