import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { lstat, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import xterm from '@xterm/headless';
import { promisify, stripVTControlCharacters } from 'node:util';

const exec = promisify(execFile);
const args = process.argv.slice(2);
const uiOnly = args[1] === '--ui-only';
assert.ok(args.length === 1 || (args.length === 2 && uiOnly),
  'Usage: node scripts/release-smoke.mjs <absolute-installed-package-root> [--ui-only]');
assert.ok(path.isAbsolute(args[0]), 'Installed package root must be absolute');
const installed = await realpath(args[0]);
const manifest = JSON.parse(await readFile(path.join(installed, 'package.json'), 'utf8'));
assert.equal(manifest.name, 'skills-manager');
assert.ok(manifest.files.every((file) => !file.startsWith('native/')), 'The app must not package custom native helpers');
assert.ok(!manifest.files.includes('dist/actions/gitTransactionWorker.js'), 'Git transactions must run in the app');
assert.equal(typeof manifest.bin?.['skills-manager'], 'string');
const cli = await realpath(path.resolve(installed, manifest.bin['skills-manager']));
assert.ok(cli.startsWith(`${installed}${path.sep}`), 'Installed CLI must be inside the package');

const previousCwd = process.cwd();
const previousEnv = { ...process.env };
const work = await realpath(await mkdtemp(path.join(tmpdir(), 'skills-release-smoke-')));
const workIdentity = await lstat(work, { bigint: true });
const home = path.join(work, 'home');
const temporary = path.join(work, 'tmp');
const outside = path.join(work, 'outside');
const externalLock = path.join(work, '.skill-lock.json');
const globalPrefix = path.join(work, 'npm-global');
const globalApp = path.join(globalPrefix, 'lib', 'node_modules', 'skills-manager');
const globalBin = path.join(globalPrefix, 'bin', 'skills-manager');
const launchTrace = path.join(work, 'cli-starts.ndjson');

async function put(file, content) {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, content);
}

async function missing(file) {
  await assert.rejects(lstat(file), { code: 'ENOENT' });
}

async function snapshot(directory) {
  const result = [];
  async function visit(base, relative = '') {
    for (const name of (await readdir(base)).sort()) {
      const file = path.join(base, name);
      const item = relative ? `${relative}/${name}` : name;
      const info = await lstat(file);
      if (info.isSymbolicLink()) result.push([item, 'link', await readlink(file)]);
      else if (info.isDirectory()) {
        result.push([item, 'directory']);
        await visit(file, item);
      } else if (info.isFile()) result.push([item, 'file', (await readFile(file)).toString('hex')]);
      else throw new Error(`Unexpected fixture entry: ${file}`);
    }
  }
  await visit(directory);
  return result;
}

async function git(cwd, ...gitArgs) {
  const result = await exec('git', [
    '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'core.autocrlf=false',
    '-c', 'commit.gpgsign=false', '-c', 'gc.auto=0', '-c', 'init.templateDir=', ...gitArgs,
  ], { cwd, env: process.env, maxBuffer: 4 * 1024 * 1024, timeout: 60_000 });
  return result.stdout;
}

function successful(result) {
  assert.equal(result.exitCode, 0, `${result.command}: ${result.stderr}`);
}

async function inspectRefreshedSession(mode, startingCli) {
  assert.deepEqual((await readdir(temporary)).filter((entry) => entry.startsWith('skills-manager-update-')), [],
    'Update staging must be removed before the restarted app is usable');
  const appEntry = await lstat(globalApp);
  assert.ok(appEntry.isDirectory() && !appEntry.isSymbolicLink(), 'The global app must be a real directory');
  assert.equal(await realpath(globalApp), globalApp);
  const appManifest = JSON.parse(await readFile(path.join(globalApp, 'package.json'), 'utf8'));
  assert.equal(appManifest.name, 'skills-manager');
  assert.equal(appManifest.dependencies.skills, 'latest');
  const appBin = typeof appManifest.bin === 'string' ? appManifest.bin : appManifest.bin?.['skills-manager'];
  assert.equal(typeof appBin, 'string');
  assert.ok(appBin && !path.isAbsolute(appBin));
  const candidate = path.resolve(globalApp, appBin);
  assert.ok(candidate.startsWith(`${globalApp}${path.sep}`), 'The declared app bin must be inside the global package');
  const executable = await realpath(candidate);
  assert.ok(executable.startsWith(`${globalApp}${path.sep}`), 'The resolved app bin must remain inside the global package');
  assert.ok((await stat(executable)).isFile());
  assert.ok((await lstat(globalBin)).isSymbolicLink());
  assert.equal(await realpath(globalBin), executable);
  const launches = (await readFile(launchTrace, 'utf8')).trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
  assert.deepEqual(launches.map(({ entry }) => entry), [startingCli, executable],
    'The actual restarted TUI must use the global package entry, not PATH or temporary staging');

  const resolveApp = createRequire(path.join(globalApp, 'dist', 'actions', 'sandbox.js'));
  const skillsRoot = path.dirname(await realpath(resolveApp.resolve('skills/package.json')));
  assert.ok(skillsRoot.startsWith(`${globalApp}${path.sep}`), 'The selected skills package must belong to the global app');
  const skillsManifest = JSON.parse(await readFile(path.join(skillsRoot, 'package.json'), 'utf8'));
  assert.equal(skillsManifest.name, 'skills');
  const freshBuild = await import(pathToFileURL(path.join(globalApp, 'dist', 'state', 'appBuild.js')).href);
  const identity = await freshBuild.readBuildIdentity();
  assert.equal(identity.version, appManifest.version);
  assert.equal(identity.commit, previousEnv.RELEASE_EXPECTED_COMMIT, 'CLI-only refresh must retain the approved commit');
  assert.equal(identity.dirty, false);
  const freshSandbox = await import(pathToFileURL(path.join(globalApp, 'dist', 'actions', 'sandbox.js')).href);
  const runtime = await freshSandbox.inspectSkillsRuntime();
  assert.equal(runtime.packageRoot, skillsRoot, 'The restarted app must select its own installed skills package');
  assert.equal(runtime.version, skillsManifest.version);
  const skillsBin = typeof skillsManifest.bin === 'string' ? skillsManifest.bin : skillsManifest.bin?.skills;
  assert.equal(typeof skillsBin, 'string');
  assert.ok(skillsBin && !path.isAbsolute(skillsBin));
  assert.equal(runtime.executable, await realpath(path.resolve(skillsRoot, skillsBin)));
  assert.ok(runtime.executable.startsWith(`${skillsRoot}${path.sep}`));

  const { stdout } = await exec('npm', ['view', 'skills@latest', 'version', '--json'], {
    cwd: work, env: { ...process.env, npm_config_cache: path.join(temporary, `tag-cache-${mode}`) },
    maxBuffer: 1024 * 1024, timeout: 120_000,
  });
  const latest = JSON.parse(stdout);
  assert.equal(typeof latest, 'string');
  assert.equal(runtime.version, latest, 'The selected skills CLI must match the registry latest tag');
  console.log(`Global ${mode}: skills ${runtime.version} matches npm latest; app commit ${identity.commit}.`);
  return executable;
}
const startupPromptMarkers = [
  'Skills folders',
  'Choose folders (custom)',
  'Default install folder',
  'Choose a skills directory.',
  'Choose [',
  '~/.agents/skills (default)',
  'Choose another directory',
  'Skills directory path',
  'Manage this resolved target?',
  'Review optional remote backup?',
  'Review optional local Git initialization?',
  'Continue in read-only mode?',
];

function startupPrompts(text) {
  return startupPromptMarkers.flatMap((prompt) => {
    const matches = [];
    for (let index = text.indexOf(prompt); index !== -1; index = text.indexOf(prompt, index + prompt.length)) {
      matches.push({ index, prompt });
    }
    return matches;
  }).sort((a, b) => a.index - b.index).map(({ prompt }) => prompt);
}

function terminalColumns(...footers) {
  // Full-path inspection needs room for complete expected footer content plus
  // a gutter, not a fixed-width layout. UTF-8 bytes bound terminal cells.
  return Math.max(140, ...footers.map((footer) => Buffer.byteLength(footer, 'utf8') + 2));
}

async function collectionInTerminal() {
  const universal = path.join(home, '.agents', 'skills');
  const claude = path.join(home, '.claude', 'skills');
  await put(path.join(universal, 'alpha', 'SKILL.md'), '---\nname: alpha\n---\n\n# Universal PTY body\n');
  await put(path.join(claude, 'alpha', 'SKILL.md'), '---\nname: alpha\n---\n\n# Claude PTY body\n');
  await git(claude, 'init', '--initial-branch=fixture-main');
  const before = await Promise.all([snapshot(universal), snapshot(claude)]);
  const configFile = path.join(work, 'config', 'skills-manager', 'config.json');
  await rm(configFile);
  const columns = terminalColumns(
    ...[universal, claude].flatMap((directory) => ['Universal', 'Claude Code'].map((label) =>
      `Directory: "${directory}" · Install to: ${label}`)),
    `Git: leaf · root "${claude}"`,
  );
  for (const onboarding of [true, false]) {
    const terminal = new xterm.Terminal({ cols: columns, rows: 40, allowProposedApi: true });
    const relay = fileURLToPath(new URL('./release-smoke-pty.py', import.meta.url));
    const child = spawn('python3', [
      relay, '/bin/sh', '-c', 'stty cols "$1" && shift && exec "$@"', 'skills-release-smoke', String(columns),
      ...(uiOnly ? [process.execPath, cli] : [cli]),
    ], { cwd: work, env: process.env, stdio: ['pipe', 'pipe', 'pipe'] });
    let step = onboarding ? 0 : 13;
    let transcript = '';
    let lastScreen = '';
    let stderr = '';
    let failure;
    let pending = Promise.resolve();
    const send = (value) => { step += 1; child.stdin.write(value); };
    child.stdin.on('error', () => {});
    terminal.onData((data) => child.stdin.write(data));
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (error) => { failure = error; });
    const timer = setTimeout(() => {
      failure = new Error(`Collection PTY timed out at step ${step}`);
      child.kill('SIGTERM');
    }, 30_000);
    child.stdout.on('data', (chunk) => {
      transcript += chunk;
      pending = pending.then(async () => {
        await new Promise((resolve) => terminal.write(chunk, resolve));
        if (failure) return;
        const buffer = terminal.buffer.active;
        const screen = Array.from({ length: terminal.rows }, (_, row) =>
          buffer.getLine(buffer.viewportY + row)?.translateToString(true) ?? '').join('\n');
        lastScreen = screen;
        const browse = screen.includes('x app updates') && !screen.includes('Application updates');
        if (step === 0 && screen.includes('Choose folders (custom)')) send('3');
        else if (step === 1 && screen.includes('Default install folder')) send('2');
        else if (step === 2 && browse && screen.includes('directories: 2/2')
          && screen.includes('alpha [Universal]') && screen.includes('alpha [Claude')) {
          const header = screen.split('\n')[0];
          assert.doesNotMatch(header, /s cope|e nabled|d irectories/);
          console.log(`Collection PTY initial frame: ${header}`);
          send('j');
        } else if (step === 3 && browse && screen.includes('Claude PTY body')) send('g');
        else if (step === 4 && screen.includes('Git · leaf') && screen.includes('directory: Claude Code')
          && screen.includes(claude)) {
          assert.ok(!screen.includes('Universal PTY body'), 'Git must not combine collection repositories');
          send('\x1b');
        } else if (step === 5 && browse && screen.includes('directories: 2/2')) send('w');
        else if (step === 6 && screen.includes('Skills folders') && screen.includes('Save folders')) send('1');
        else if (step === 7 && screen.includes('Hide folder')) send('1');
        else if (step === 8 && screen.includes('Skills folders') && screen.includes('Universal [hidden]')) send('s');
        else if (step === 9 && browse && screen.includes('directories: 1/2')) send('w');
        else if (step === 10 && screen.includes('Skills folders') && screen.includes('Save folders')) send('d');
        else if (step === 11 && screen.includes('Default install folder')) send('1');
        else if (step === 12 && screen.includes('Skills folders') && screen.includes('Universal [hidden] [default install]')) send('s');
        else if (step === 13 && browse && screen.includes('directories: 1/2') && screen.includes('Claude PTY body')
          && screen.includes('Install to: Uni')) {
          // The saved canonical default is checked below.
          if (!onboarding) assert.deepEqual(startupPrompts(stripVTControlCharacters(transcript)), [],
            'Saved collection and hidden default must be reused without onboarding');
          console.log(`Collection PTY ${onboarding ? 'settings' : 'reused'} frame: ${screen.split('\n')[0]}`);
          send('q');
        }
      }).catch((error) => { failure = error; child.kill('SIGTERM'); });
    });
    const code = await new Promise((resolve) => child.on('close', resolve));
    await pending;
    clearTimeout(timer);
    terminal.dispose();
    if (failure) throw new Error(`${failure.message}\n${lastScreen}\n${stderr}`, { cause: failure });
    assert.equal(code, 0, stderr);
    assert.equal(step, 14, `Collection PTY exited before its workflow finished (${step})`);
  }
  const saved = JSON.parse(await readFile(configFile, 'utf8'));
  assert.equal(saved.defaultInstallRoot, universal);
  assert.deepEqual(saved.roots.map(({ canonicalRoot, visible }) => [canonicalRoot, visible]), [[universal, false], [claude, true]]);
  assert.deepEqual(await Promise.all([snapshot(universal), snapshot(claude)]), before,
    'Collection configuration and browsing must not move, link, or merge skill folders');
  await missing(path.join(universal, '.git'));
}

async function browseInTerminal(skillsDir, {
  saved = false, refresh = false, onboarding = false, initializeGit = false, explicit = !saved && !onboarding,
  startingCli = cli, updateMode = 'install', expectedNotice, expectedCheckName, expectedCheckReason, updateSkill = false,
  checkStateFilter = false,
} = {}) {
  const relay = fileURLToPath(new URL('./release-smoke-pty.py', import.meta.url));
  if (refresh) await writeFile(launchTrace, '');
  let transcript = '';
  let stderr = '';
  let step = onboarding ? -5 : 0;
  let stageStart = 0;
  let stateFrameTimer;
  let failure;
  let refreshedCli;
  const beforeInitialization = initializeGit ? await snapshot(skillsDir) : undefined;
  const columns = terminalColumns(`Directory: "${skillsDir}"`);
  const terminal = new xterm.Terminal({ cols: columns, rows: 40, allowProposedApi: true });
  let pending = Promise.resolve();
  const child = spawn('python3', [
    relay, '/bin/sh', '-c', 'stty cols "$1" && shift && exec "$@"', 'skills-release-smoke', String(columns),
    ...(uiOnly ? [process.execPath, startingCli] : [startingCli]), ...(explicit ? ['--skills-dir', skillsDir] : []),
  ], {
    cwd: work, env: process.env, stdio: ['pipe', 'pipe', 'pipe'],
  });

  child.stdin.on('error', () => {});
  terminal.onData((data) => child.stdin.write(data));
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.on('error', (error) => { failure = error; });
  const timer = setTimeout(() => {
    failure = new Error('Timed out waiting for the installed CLI onboarding, browse, Git, application updates, and quit flow');
    child.kill('SIGTERM');
  }, refresh ? 900_000 : 90_000);
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const processOutput = (chunk) => {
    transcript += chunk;
    if (transcript.length > 4 * 1024 * 1024) {
      failure = new Error('Terminal output exceeded the smoke limit');
      child.kill('SIGTERM');
      return;
    }
    // PTY chunks can end halfway through a redraw. Capture state evidence only
    // after output settles, without changing the app or its terminal surface.
    if (checkStateFilter && (step === 0 || (step >= 40 && step <= 42)) && chunk) {
      clearTimeout(stateFrameTimer);
      stateFrameTimer = setTimeout(() => {
        try { processOutput(''); }
        catch (error) { failure = error; child.kill('SIGTERM'); }
      }, 50);
      return;
    }
    const text = stripVTControlCharacters(transcript.slice(stageStart));
    const buffer = terminal.buffer.active;
    const screen = Array.from({ length: terminal.rows }, (_, row) =>
      buffer.getLine(buffer.viewportY + row)?.translateToString(true) ?? '').join('\n');
    const directoryVisible = screen.includes(skillsDir)
      || screen.split('\n').map((row) => row.trimEnd()).join('').includes(skillsDir);
    const browse = screen.includes('x app updates') && !screen.includes('Keyboard help')
      && !screen.includes('Application updates');
    const updatesReady = screen.includes('Application updates')
      && screen.includes('skills-manager (app)') && screen.includes('Vercel skills CLI')
      && (screen.match(/Automatic checks:\s*off/g) ?? []).length === 2
      && !screen.includes('Checking...');
    if (onboarding) {
      assert.ok(!transcript.includes('Choose [') && !transcript.includes('Skills directory path (blank to go back):'),
        'Onboarding must render native TUI screens, not readline prompts');
    }
    if (step === -5 && screen.includes('Skills folders') && screen.includes('Choose folders (custom)')) {
      assert.ok(!browse, 'The folder selector must be rendered before browsing');
      step = -4;
      stageStart = transcript.length;
      child.stdin.write('4');
    } else if (step === -4 && screen.includes('Skills folders') && screen.includes('Save folders')) {
      step = -3;
      child.stdin.write('a');
    } else if (step === -3 && screen.includes('Add skills folder') && screen.includes('Custom folder')) {
      step = -2;
      child.stdin.write('3');
    } else if (step === -2 && screen.includes('Skills directory path') && !screen.includes('Custom folder')) {
      step = -1;
      stageStart = transcript.length;
      child.stdin.write(`${skillsDir}\r`);
    } else if (step === -1 && screen.includes('Skills folders') && screen.includes('Save folders') && directoryVisible) {
      step = 0;
      stageStart = transcript.length;
      child.stdin.write('s');
      return;
    }
    if (step < 0) return;
    if (step === 0 && !onboarding) {
      assert.deepEqual(startupPrompts(text), [], 'Unexpected startup prompt before browsing');
    }
    if (step === 0 && /Skills\s+1\s+shown/.test(screen) && browse && directoryVisible
      && (!expectedNotice || screen.includes(expectedNotice))) {
      const lines = screen.split('\n');
      const header = lines.find((line) => /Skills\s+1\s+shown/.test(line));
      assert.doesNotMatch(header, /\b\d+\s+updates?\b/i, 'The header must not contain an update count');
      if (expectedNotice) {
        const noticeRow = lines.findIndex((line) => line.includes(expectedNotice));
        const controlsRow = lines.findIndex((line) => line.includes('x app updates'));
        const directoryRow = lines.findIndex((line) => line.includes('Directory:'));
        assert.equal(noticeRow, controlsRow + 1, 'The skill update notice must occupy the middle footer row');
        assert.equal(directoryRow, noticeRow + 1, 'The directory must occupy the bottom footer row');
        assert.notEqual(buffer.getLine(buffer.viewportY + noticeRow)?.translateToString(false).at(-1), ' ',
          'The footer notice must reach the right edge');
      }
      if (expectedCheckName) {
        assert.ok(screen.includes(`Update check unavailable for ${expectedCheckName}:`),
          'The selected skill details must identify the unavailable check and show its reason');
        assert.match(screen, expectedCheckReason,
          'The selected skill details must include the check reason');
        assert.ok(!screen.includes(`Update failed for ${expectedCheckName}:`),
          'An unavailable check must not be presented as a failed update');
      }
      if (!onboarding) assert.deepEqual(startupPrompts(text), [], 'Unexpected startup prompt before browsing');
      assert.ok(!screen.includes('Skills directory path') && !screen.includes('Choose another directory'),
        'Browsing must replace the onboarding screen');
      assert.ok(directoryVisible, 'Browsing must show the selected directory');
      if (checkStateFilter) {
        assert.match(header, /enabled:\s*enabled/i, 'Browsing must initially filter to enabled skills');
        assert.ok(screen.includes('visible-fixture'), 'The enabled fixture must be visible initially');
        assert.ok(!screen.includes('hidden-fixture'), 'The disabled fixture must be hidden initially');
        console.log(`PTY enabled initial:\n${screen}`);
        step = 40;
        stageStart = transcript.length;
        child.stdin.write('e');
      } else {
        step = initializeGit ? 30 : updateSkill ? 20 : 3;
        stageStart = transcript.length;
        child.stdin.write(initializeGit ? 'g' : updateSkill ? 'u' : '?');
      }
    } else if (step === 40 && browse && /enabled:\s*disabled/i.test(screen)) {
      assert.match(screen, /Skills\s+1\s+shown/);
      assert.ok(screen.includes('hidden-fixture'), 'Cycling to disabled must reveal the disabled fixture');
      assert.ok(!screen.includes('visible-fixture'), 'Cycling to disabled must hide the enabled fixture');
      console.log(`PTY disabled:\n${screen}`);
      step = 41;
      stageStart = transcript.length;
      child.stdin.write('e');
    } else if (step === 41 && browse && /enabled:\s*all/i.test(screen)) {
      assert.match(screen, /Skills\s+2\s+shown/);
      assert.ok(screen.includes('visible-fixture') && screen.includes('hidden-fixture'),
        'Cycling to all must show both fixtures');
      console.log(`PTY all:\n${screen}`);
      step = 42;
      stageStart = transcript.length;
      child.stdin.write('e');
    } else if (step === 42 && browse && /enabled:\s*enabled/i.test(screen)) {
      assert.match(screen, /Skills\s+1\s+shown/);
      assert.ok(screen.includes('visible-fixture') && !screen.includes('hidden-fixture'),
        'Cycling back to enabled must show only the enabled fixture');
      step = 43;
      stageStart = transcript.length;
      child.stdin.write(' ');
    } else if ((step === 43 || step === 45)
      && screen.includes(step === 43 ? 'Disable skill' : 'Remove skill')
      && (step === 43 ? /y\s+disable/ : /y\s+remove/).test(screen)) {
      const title = step === 43 ? 'Disable skill' : 'Remove skill';
      const lines = screen.split('\n');
      const titleRow = lines.findIndex((line) => line.includes(`┌─${title}`));
      assert.notEqual(titleRow, -1, `${title} review must have a rendered dialog border`);
      const left = lines[titleRow].indexOf(`┌─${title}`);
      const right = lines[titleRow].indexOf('┐', left);
      assert.ok(right > left, `${title} review must have a right border`);
      const review = lines.slice(titleRow + 1)
        .filter((line) => line[left] === '│' && line[right] === '│')
        .map((line) => line.slice(left + 1, right)).join('').replace(/\s/g, '');
      assert.ok(review.includes(path.join(skillsDir, 'visible-fixture').replace(/\s/g, '')),
        `${title} review must identify the complete selected skill path`);
      if (step === 43) {
        assert.ok(review.includes(path.join(skillsDir, '.disabled_skills', 'visible-fixture').replace(/\s/g, '')),
          'Disable review must identify the complete destination path');
        assert.ok(review.includes("Synchronizes this skill's CLI tracking. Other active agent copies keep their shared record.".replace(/\s/g, '')),
          'Disable review must disclose selected-skill tracking synchronization and shared active-copy preservation');
      } else {
        assert.ok(review.includes("Clears this skill's CLI record after its last active agent copy disappears.".replace(/\s/g, '')),
          'Remove review must disclose when the shared CLI record is cleared');
      }
      step += 1;
      stageStart = transcript.length;
      child.stdin.write('\x1b');
    } else if (step === 44 && browse && !screen.includes('Disable skill')) {
      step = 45;
      stageStart = transcript.length;
      child.stdin.write('d');
    } else if (step === 46 && browse && !screen.includes('Remove skill')) {
      step = 3;
      stageStart = transcript.length;
      child.stdin.write('?');
    } else if (step === 20 && /\b0\s+updated\b/i.test(screen) && /\b1\s+failed\b/i.test(screen)) {
      const lines = screen.split('\n');
      const controlsRow = lines.findIndex((line) => line.includes('x app updates'));
      const directoryRow = lines.findIndex((line) => line.includes('Directory:'));
      assert.equal(directoryRow, controlsRow + 2, 'The footer must retain three rows after an update');
      assert.match(lines[controlsRow + 1] ?? '', /\b0\s+updated\b.*\b1\s+failed\b/i,
        'The update result must appear on the middle footer row');
      assert.doesNotMatch(lines[controlsRow] ?? '', /\b0\s+updated\b/i,
        'The update result must not appear among shortcuts');
      const failedLine = screen.split('\n').find((line) => line.includes(expectedCheckName) && /update failed/i.test(line));
      assert.match(failedLine ?? '', /\b(?:not track(?:ed)?|untracked)\b/i,
        'The failed update must identify the missing CLI tracking');
      assert.ok(!screen.includes('Review saved sources') && !screen.includes('Review prepared skill changes'),
        'Updating a skill must not require a confirmation');
      step = 3;
      stageStart = transcript.length;
      child.stdin.write('?');
    } else if (step === 30 && screen.includes('Initialize Git') && /y\s+initialize/.test(screen)) {
      const lines = screen.split('\n');
      const titleRow = lines.findIndex((line) => line.includes('┌─Initialize Git'));
      assert.notEqual(titleRow, -1, 'Git initialization review must have a rendered dialog border');
      const left = lines[titleRow].indexOf('┌─Initialize Git');
      const right = lines[titleRow].indexOf('┐', left);
      assert.ok(right > left, 'Git initialization review must have a right border');
      const review = lines.slice(titleRow + 1)
        .filter((line) => line[left] === '│' && line[right] === '│')
        .map((line) => line.slice(left + 1, right).trim()).join('');
      assert.ok(review.includes(skillsDir), 'Git initialization review must identify the exact selected directory across wrapped rows');
      step = 31;
      stageStart = transcript.length;
      child.stdin.write('\x1b');
    } else if (step === 31 && /i\s+initialize/.test(screen) && !screen.includes('Initialize Git')) {
      step = 32;
      void Promise.all([
        snapshot(skillsDir).then((current) => assert.deepEqual(current, beforeInitialization,
          'Cancelling Git initialization must leave the selected directory unchanged')),
        missing(path.join(skillsDir, '.git')),
        missing(path.join(work, '.git')),
      ]).then(() => {
        step = 33;
        stageStart = transcript.length;
        child.stdin.write('i');
      }).catch((error) => {
        failure = error;
        child.kill('SIGTERM');
      });
    } else if (step === 33 && screen.includes('Initialize Git') && /y\s+initialize/.test(screen)) {
      step = 34;
      void missing(path.join(skillsDir, '.git')).then(() => {
        step = 35;
        stageStart = transcript.length;
        child.stdin.write('y');
      }).catch((error) => {
        failure = error;
        child.kill('SIGTERM');
      });
    } else if (step === 35 && /n\s+add remote/.test(screen) && !screen.includes('Initialize Git')) {
      step = 36;
      stageStart = transcript.length;
      child.stdin.write('\x1b');
    } else if (step === 36 && browse) {
      step = 3;
      stageStart = transcript.length;
      child.stdin.write('?');
    } else if (step === 3 && screen.includes('Keyboard help') && /x\s+Application updates/.test(screen)) {
      step = 4;
      stageStart = transcript.length;
      child.stdin.write('?');
    } else if (step === 4 && browse) {
      step = 5;
      stageStart = transcript.length;
      child.stdin.write('x');
    } else if (step === 5 && updatesReady) {
      step = 6;
      stageStart = transcript.length;
      child.stdin.write(refresh ? 'f' : '\x1b');
    } else if (step === 6 && !refresh && browse) {
      step = 7;
      child.stdin.write('q');
    } else if (step === 6 && refresh && screen.includes('Update Vercel skills CLI')
      && new RegExp(`y\\s+${updateMode}`).test(screen)) {
      const lines = screen.split('\n');
      const title = lines.find((line) => line.includes('┌─Update Vercel skills CLI'));
      assert.ok(title, 'Update review dialog must be visible');
      const left = title.indexOf('┌─Update Vercel skills CLI');
      const right = title.indexOf('┐', left);
      assert.ok(right > left, 'Update review dialog must have a right border');
      const review = lines.map((line) => line.slice(left + 1, right)).join('').replace(/\s/g, '');
      assert.ok(screen.includes(updateMode === 'install' ? 'Install globally:' : 'Update global installation:'),
        'Review must distinguish a new global install from an update');
      assert.ok(review.includes(globalPrefix.replace(/\s/g, '')), 'Review must show the isolated global prefix');
      assert.ok(screen.includes(previousEnv.RELEASE_EXPECTED_COMMIT.slice(0, 7)),
        'CLI-only review must identify the app commit being kept');
      step = 9;
      const beforeApproval = updateMode === 'install'
        ? Promise.all([missing(globalApp), missing(globalBin)])
        : realpath(globalApp).then((root) => assert.equal(root, globalApp));
      void beforeApproval.then(() => {
        step = 8;
        stageStart = transcript.length;
        child.stdin.write('y');
      }).catch((error) => {
        failure = error;
        child.kill('SIGTERM');
      });
    } else if (step === 8) {
      assert.deepEqual(startupPrompts(text), [], 'The refreshed child must not show startup prompts for the unchanged root');
      const marker = 'Done. Restarting skills-manager…';
      const started = text.indexOf(marker);
      const childOutput = started === -1 ? '' : text.slice(started + marker.length);
      if (childOutput.trim() && /Skills\s+1\s+shown/.test(screen) && browse) {
        step = 12;
        void inspectRefreshedSession(updateMode, startingCli).then((executable) => {
          refreshedCli = executable;
          step = 13;
          stageStart = transcript.length;
          child.stdin.write('?');
        }).catch((error) => {
          failure = error;
          child.kill('SIGTERM');
        });
      }
    } else if (step === 13 && screen.includes('Keyboard help') && /x\s+Application updates/.test(screen)) {
      step = 14;
      stageStart = transcript.length;
      child.stdin.write('?');
    } else if (step === 14 && browse) {
      step = 15;
      stageStart = transcript.length;
      child.stdin.write('x');
    } else if (step === 15 && updatesReady) {
      step = 16;
      stageStart = transcript.length;
      child.stdin.write('\x1b');
    } else if (step === 16 && browse) {
      step = 17;
      child.stdin.write('q');
    }
  };
  child.stdout.on('data', (chunk) => {
    pending = pending.then(() => new Promise((resolve) => {
      terminal.write(chunk, () => {
        try { processOutput(chunk); }
        catch (error) { failure = error; child.kill('SIGTERM'); }
        resolve();
      });
    }));
  });
  const result = await new Promise((resolve) => child.once('close', (code, signal) => resolve({ code, signal })));
  await pending;
  clearTimeout(stateFrameTimer);
  const finalBuffer = terminal.buffer.active;
  const finalScreen = Array.from({ length: terminal.rows }, (_, row) =>
    finalBuffer.getLine(finalBuffer.viewportY + row)?.translateToString(true) ?? '').join('\n');
  terminal.dispose();
  clearTimeout(timer);
  const evidence = stripVTControlCharacters(transcript).slice(-12000);
  const diagnostic = `PTY step=${step} exit=${result.code} signal=${result.signal}\nstderr:\n${stderr}\nscreen:\n${finalScreen}\nterminal transcript:\n${evidence}`;
  if (failure) throw new Error(`${failure.message}\n${diagnostic}`);
  assert.equal(result.signal, null, diagnostic);
  assert.equal(result.code, 0, `${diagnostic}\nThe approved commit ${previousEnv.RELEASE_EXPECTED_COMMIT ?? '(not applicable)'} must be fetchable from the canonical GitHub repository for the real refresh.`);
  assert.equal(step, refresh ? 17 : 7, `Did not complete the installed PTY ${refresh ? 'refresh and restart' : 'browse'} flow.\n${diagnostic}`);
  if (refresh) {
    assert.deepEqual((await readdir(temporary)).filter((entry) => entry.startsWith('skills-manager-update-')), [],
      'Update staging must remain cleaned after the restarted app exits');
  }
  return refreshedCli;
}

async function run() {
  await Promise.all([home, temporary, outside, ...['config', 'cache', 'data', 'state'].map((name) => path.join(work, name))]
    .map((directory) => mkdir(directory)));
  await mkdir(globalPrefix);
  assert.ok(globalPrefix.startsWith(`${work}${path.sep}`), 'The npm prefix must belong to the smoke workspace');
  assert.notEqual(installed, globalApp, 'The initial package must not be the sandbox global installation');
  const unrelatedPackage = path.join(globalPrefix, 'lib', 'node_modules', 'smoke-unrelated');
  const unrelatedBin = path.join(globalPrefix, 'bin', 'smoke-unrelated');
  await put(path.join(unrelatedPackage, 'package.json'), '{"name":"smoke-unrelated","version":"1.0.0"}\n');
  await put(path.join(unrelatedPackage, 'sentinel'), 'unrelated global package must remain unchanged\n');
  await put(unrelatedBin, 'unrelated global command must remain unchanged\n');
  const unrelatedBefore = await snapshot(unrelatedPackage);
  const unrelatedBinBefore = await readFile(unrelatedBin);
  const installedBefore = await snapshot(installed);
  await put(path.join(outside, 'sentinel.bin'), Buffer.from('outside sentinel\0keep these bytes\n'));
  await put(path.join(outside, 'external', 'SKILL.md'), 'external skill must remain unchanged\n');
  await writeFile(externalLock, 'outside lock must remain unchanged\n');
  const outsideBefore = await snapshot(outside);
  const lockBefore = await readFile(externalLock);
  // Keep only the UI's one-shot checks offline. The approved npm installs and
  // independent registry latest-tag queries still use the real network.
  const fetchStub = path.join(work, 'offline-update-checks.mjs');
  await put(fetchStub, [
    "import { appendFileSync } from 'node:fs';",
    "const entry = process.argv[1];",
    "const explicit = process.argv.slice(2).includes('--skills-dir');",
    `const installedCli = ${JSON.stringify(cli)};`,
    `const launchTrace = ${JSON.stringify(launchTrace)};`,
    "if (explicit) appendFileSync(launchTrace, JSON.stringify({ entry }) + '\\n');",
    "if (entry === installedCli || explicit) {",
    "  globalThis.fetch = async () => new Response(null, { status: 503 });",
    "}",
    "",
  ].join('\n'));

  // Do not inherit the invoking user's home, credentials, sockets, or Git/Node configuration.
  for (const key of Object.keys(process.env)) delete process.env[key];
  Object.assign(process.env, {
    PATH: `${path.dirname(process.execPath)}${path.delimiter}${previousEnv.PATH ?? '/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin'}`,
    HOME: home, TMPDIR: temporary, TERM: 'xterm-256color', LANG: 'C.UTF-8',
    XDG_CONFIG_HOME: path.join(work, 'config'), XDG_CACHE_HOME: path.join(work, 'cache'),
    XDG_DATA_HOME: path.join(work, 'data'), XDG_STATE_HOME: path.join(work, 'state'),
    npm_config_registry: 'https://registry.npmjs.org/',
    npm_config_userconfig: path.join(work, 'user.npmrc'),
    npm_config_globalconfig: path.join(work, 'global.npmrc'),
    npm_config_prefix: globalPrefix,
    npm_config_cache: path.join(temporary, 'npm-cache'),
    NODE_OPTIONS: `--import=${pathToFileURL(fetchStub).href}`,
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0',
    DISABLE_TELEMETRY: '1', DO_NOT_TRACK: '1', NODE_DISABLE_COMPILE_CACHE: '1', PYTHONDONTWRITEBYTECODE: '1',
  });
  process.chdir(work);

  const load = (name) => import(pathToFileURL(path.join(installed, 'dist', name)).href);
  const node24 = await exec(process.execPath, [
    '--input-type=module', '-e',
    'Object.defineProperty(process.versions, "node", { value: "24.18.0" }); await import(process.argv[1]);',
    pathToFileURL(cli).href,
  ], {
    cwd: work, env: { ...process.env, OPENTUI_LIBC: 'invalid' },
  }).then(
    () => { throw new Error('The installed CLI accepted unsupported Node.js 24'); },
    (error) => error,
  );
  assert.equal(node24.code, 1);
  assert.match(node24.stderr, /Node\.js >=26\.13\.0 <27 \(found 24\.18\.0\)/);
  assert.match(node24.stderr, /OpenTUI requires native FFI \(node:ffi\)/);
  assert.match(node24.stderr, /node --version/);
  assert.doesNotMatch(node24.stderr, /interactive terminal is required|OpenTUI native FFI is not available|OPENTUI_LIBC/);

  const boundary = await load('actions/boundary.js');
  const toggle = await load('actions/toggle.js');
  const installer = await load('actions/skillsCli.js');
  const repo = await load('state/repo.js');
  const gitApi = await load('actions/git.js');
  const { readBuildIdentity } = await load('state/appBuild.js');
  const { inspectSkillsRuntime } = await load('actions/sandbox.js');
  const identity = await readBuildIdentity();
  assert.equal(identity.version, manifest.version, 'Installed build identity must use the packaged version');
  if (previousEnv.RELEASE_EXPECTED_COMMIT !== undefined) {
    assert.match(previousEnv.RELEASE_EXPECTED_COMMIT, /^[0-9a-f]{40}$/, 'Expected commit must be a full SHA');
    assert.equal(identity.commit, previousEnv.RELEASE_EXPECTED_COMMIT, 'Installed build identity must match the archived commit');
    assert.equal(identity.source, 'archive', 'CI build identity must come from the archived source');
    assert.equal(identity.dirty, false, 'Archived build identity must be clean');
  }
  const runtime = await inspectSkillsRuntime();
  const resolveInstalled = createRequire(path.join(installed, 'dist', 'actions', 'sandbox.js'));
  const runtimeManifestPath = await realpath(resolveInstalled.resolve('skills/package.json'));
  const runtimeManifest = JSON.parse(await readFile(runtimeManifestPath, 'utf8'));
  assert.equal(runtimeManifest.name, 'skills');
  assert.equal(runtime.packageRoot, path.dirname(runtimeManifestPath));
  assert.equal(runtime.version, runtimeManifest.version);
  assert.equal(runtime.executable, await realpath(runtime.executable));
  assert.ok(runtime.executable.startsWith(`${runtime.packageRoot}${path.sep}`), 'Skills executable must be inside its package');

  // Adoption is read-only apart from the separate, isolated startup configuration.
  const browseRoot = path.join(work, 'browse');
  const browseText = '---\nname: visible-fixture\ndescription: Existing skill\n---\n\n# Existing\n';
  await put(path.join(browseRoot, 'visible-fixture', 'SKILL.md'), browseText);
  await put(path.join(browseRoot, '.disabled_skills', 'hidden-fixture', 'SKILL.md'),
    '---\nname: hidden-fixture\ndescription: Disabled skill fixture\n---\n\n# Hidden\n');
  const browseBefore = await snapshot(browseRoot);
  const configDirectory = path.join(work, 'config');
  const configFile = path.join(configDirectory, 'skills-manager', 'config.json');
  await missing(configFile);
  await browseInTerminal(browseRoot, { onboarding: true, checkStateFilter: true });
  const configBytes = await readFile(configFile);
  const canonicalBrowseRoot = await realpath(browseRoot);
  const configRelative = path.relative(canonicalBrowseRoot, await realpath(configFile));
  assert.ok(configRelative === '..' || configRelative.startsWith(`..${path.sep}`) || path.isAbsolute(configRelative),
    'Saved startup configuration must be outside the selected skills root');
  const savedConfig = JSON.parse(configBytes.toString('utf8'));
  assert.equal(savedConfig.version, 2);
  assert.equal(savedConfig.defaultInstallRoot, canonicalBrowseRoot);
  assert.deepEqual(savedConfig.roots.map(({ selectedPath, canonicalRoot, visible }) => ({ selectedPath, canonicalRoot, visible })), [
    { selectedPath: browseRoot, canonicalRoot: canonicalBrowseRoot, visible: true },
  ]);
  const expectedConfig = [
    ['skills-manager', 'directory'],
    ['skills-manager/config.json', 'file', configBytes.toString('hex')],
  ];
  async function assertBrowseSafety({ refreshed = false } = {}) {
    assert.deepEqual(await snapshot(browseRoot), browseBefore);
    if (!refreshed) {
      assert.deepEqual(await readdir(home), []);
    } else {
      let directory = home;
      for (const name of ['Library', 'Caches', 'node-gyp']) {
        const entries = await readdir(directory);
        if (entries.length === 0) break;
        assert.deepEqual(entries, [name], 'Only the node-gyp cache may be created in HOME');
        directory = path.join(directory, name);
        const entry = await lstat(directory);
        assert.ok(entry.isDirectory() && !entry.isSymbolicLink(), 'The node-gyp cache path must contain only directories');
      }
    }
    assert.deepEqual(await snapshot(configDirectory), expectedConfig);
    assert.deepEqual(await snapshot(installed), installedBefore, 'The initial package must not be changed');
    assert.deepEqual(await snapshot(unrelatedPackage), unrelatedBefore);
    assert.deepEqual(await readFile(unrelatedBin), unrelatedBinBefore);
    const cacheRoot = path.join(work, 'cache');
    assert.deepEqual(await readdir(cacheRoot), ['skills-manager']);
    const results = await readdir(path.join(cacheRoot, 'skills-manager'));
    assert.ok(results.length >= 2, 'Opening updates must record the isolated check results');
    const components = new Set();
    for (const file of results) {
      assert.match(file, /^result-(app|cli)-[a-f0-9-]+\.json$/);
      const result = JSON.parse(await readFile(path.join(cacheRoot, 'skills-manager', file), 'utf8'));
      assert.equal(result.kind, 'skills-manager-update-result');
      assert.ok(result.component === 'app' || result.component === 'cli');
      components.add(result.component);
    }
    assert.deepEqual(components, new Set(['app', 'cli']));
    for (const name of ['data', 'state']) assert.deepEqual(await readdir(path.join(work, name)), []);
    await missing(path.join(browseRoot, '.git'));
    await missing(path.join(browseRoot, '.skills-manager'));
    assert.deepEqual(await snapshot(outside), outsideBefore);
    assert.deepEqual(await readFile(externalLock), lockBefore);
  }
  await assertBrowseSafety();

  // An explicit approved directory must also bypass onboarding.
  await browseInTerminal(browseRoot, { saved: true, explicit: true });
  await assertBrowseSafety();

  // A normal launch without --skills-dir restores the saved root without questions.
  await browseInTerminal(browseRoot, { saved: true });
  await assertBrowseSafety();

  if (previousEnv.RELEASE_EXPECTED_COMMIT !== undefined) {
    // A local package must first offer a reviewed global install. The second
    // pass starts from that persistent installation and reviews an update.
    const globalCli = await browseInTerminal(browseRoot, { saved: true, refresh: true, explicit: true });
    await assertBrowseSafety({ refreshed: true });
    await browseInTerminal(browseRoot, {
      saved: true, refresh: true, explicit: true, startingCli: globalCli, updateMode: 'update',
    });
    await assertBrowseSafety({ refreshed: true });
  }

  // Git initialization is a separate fixture: browse-only adoption stays untouched.
  const initializeRoot = path.join(work, 'initialize-skills');
  await put(path.join(initializeRoot, 'initialize', 'SKILL.md'),
    '---\nname: initialize\ndescription: Git initialization fixture\n---\n\n# Initialize\n');
  const initializeBefore = await snapshot(initializeRoot);
  await browseInTerminal(initializeRoot, { initializeGit: true });
  assert.ok((await lstat(path.join(initializeRoot, '.git'))).isDirectory(),
    'Approving initialization must create Git metadata in the selected directory');
  assert.equal((await git(initializeRoot, 'rev-parse', '--show-toplevel')).trim(), await realpath(initializeRoot));
  assert.equal(await git(initializeRoot, 'remote'), '', 'Initialization must not create a remote');
  await assert.rejects(git(initializeRoot, 'rev-parse', '--verify', 'HEAD'), { code: 128 },
    'Initialization must not create a commit');
  assert.equal(await git(initializeRoot, 'ls-files'), '', 'Initialization must not stage skill files');
  // In-process locking retains its private lock file and versioned state marker.
  assert.deepEqual((await snapshot(initializeRoot)).filter(([name]) => name !== '.git' && !name.startsWith('.git/')), [
    ['.skills-manager', 'directory'],
    ['.skills-manager/lock', 'file', ''],
    ['.skills-manager/owner', 'file', Buffer.from('skills-manager-owned-state-v1\n').toString('hex')],
    ...initializeBefore,
  ], 'Initialization must preserve skill bytes and create only the expected owned boundary metadata');
  await Promise.all([
    missing(path.join(work, '.git')),
    missing(path.join(initializeRoot, 'initialize', '.git')),
    missing(path.join(browseRoot, '.git')),
  ]);
  assert.deepEqual(await snapshot(browseRoot), browseBefore);
  if (uiOnly) {
    await collectionInTerminal();
    console.log(`Scoped UI release smoke passed on ${process.platform}/${process.arch} (Node ${process.versions.node}).`);
    return;
  }

  // Exercise the installed in-process safeguards with independently reviewed source bytes.
  const localRoot = path.join(work, 'local');
  const adoptedText = '---\nname: adopted\ndescription: Existing skill\n---\n\nkeep adopted\n';
  await put(path.join(localRoot, 'adopted', 'SKILL.md'), adoptedText);
  const approved = await boundary.approveSkillsRoot(localRoot);
  const scanned = await repo.scanSkills(localRoot);
  assert.deepEqual(scanned.map(({ name, enabled }) => [name, enabled]), [['adopted', true]]);
  await missing(path.join(localRoot, '.skills-manager'));
  const staged = path.join(work, 'reviewed-source');
  const importedText = '---\nname: imported\ndescription: Reviewed skill\n---\n\nreviewed bytes\n';
  await put(path.join(staged, 'SKILL.md'), importedText);
  await put(path.join(staged, 'instructions.txt'), 'reviewed instructions\n');
  const stagedBefore = await snapshot(staged);
  const stagedVersion = await boundary.fingerprintTree(staged);
  const reviewed = await boundary.readSkillFiles(staged);
  assert.deepEqual(reviewed.files.sort((a, b) => a.path.localeCompare(b.path)), [
    { path: 'instructions.txt', content: 'reviewed instructions\n' },
    { path: 'SKILL.md', content: importedText },
  ].sort((a, b) => a.path.localeCompare(b.path)));
  assert.equal(await boundary.fingerprintTree(staged), stagedVersion);
  await boundary.importSkill(approved, 'imported', staged, {
    replace: false, expectedStagedVersion: stagedVersion,
  });
  const active = path.join(localRoot, 'imported');
  const disabled = path.join(localRoot, '.disabled_skills', 'imported');
  assert.deepEqual(await snapshot(active), stagedBefore);
  assert.deepEqual(await snapshot(staged), stagedBefore);
  assert.equal(await readFile(path.join(localRoot, 'adopted', 'SKILL.md'), 'utf8'), adoptedText);
  const outsideLink = path.join(outside, 'external');
  const danglingLink = path.join(outside, 'missing');
  await symlink(outsideLink, path.join(active, 'outside-link'));
  await symlink(danglingLink, path.join(active, 'dangling-link'));
  const activeBefore = await snapshot(active);
  await toggle.disableSkill(approved, 'imported', await boundary.fingerprintSkill(approved, 'imported', active));
  await missing(active);
  assert.deepEqual(await snapshot(disabled), activeBefore);
  await toggle.enableSkill(approved, 'imported', await boundary.fingerprintSkill(approved, 'imported', disabled));
  await missing(disabled);
  assert.deepEqual(await snapshot(active), activeBefore);
  const staleVersion = await boundary.fingerprintSkill(approved, 'imported', active);
  const changedText = `${importedText}changed after review\n`;
  await writeFile(path.join(active, 'SKILL.md'), changedText);
  await assert.rejects(toggle.disableSkill(approved, 'imported', staleVersion));
  assert.equal(await readFile(path.join(active, 'SKILL.md'), 'utf8'), changedText);
  await missing(disabled);
  const collisionVersion = await boundary.fingerprintSkill(approved, 'imported', active);
  await put(path.join(disabled, 'SKILL.md'), 'collision must survive\n');
  const beforeCollision = await snapshot(active);
  const disabledBeforeCollision = await snapshot(disabled);
  await assert.rejects(async () => {
    const version = await boundary.fingerprintSkill(approved, 'imported', active);
    await toggle.disableSkill(approved, 'imported', version);
  });
  await assert.rejects(toggle.disableSkill(approved, 'imported', collisionVersion));
  assert.deepEqual(await snapshot(active), beforeCollision);
  assert.deepEqual(await snapshot(disabled), disabledBeforeCollision);
  assert.equal(await readFile(path.join(disabled, 'SKILL.md'), 'utf8'), 'collision must survive\n');
  assert.deepEqual(await readdir(disabled), ['SKILL.md']);
  assert.deepEqual(await snapshot(outside), outsideBefore);
  assert.deepEqual(await readFile(externalLock), lockBefore);

  // Each preview runs the installed skills CLI inside the real OS sandbox.
  const upstreamRoot = path.join(work, 'upstream-destination');
  const upstreamSource = path.join(work, 'upstream-source');
  const upstreamText = '---\nname: example\ndescription: Example fixture\n---\n\n# Example\n';
  const instructions = 'safe fixture\n';
  await mkdir(upstreamRoot);
  await put(path.join(upstreamSource, 'example', 'SKILL.md'), upstreamText);
  await put(path.join(upstreamSource, 'example', 'instructions.txt'), instructions);
  const sourceBefore = await snapshot(upstreamSource);
  const upstreamApproved = await boundary.approveSkillsRoot(upstreamRoot);
  async function prepare(root = upstreamApproved) {
    const before = await snapshot(root.path);
    const change = await installer.prepareAdd(root, upstreamSource);
    assert.equal(change.kind, 'add');
    assert.equal(change.source, upstreamSource);
    assert.equal(change.skillsDir, root.path);
    assert.equal(change.changes.length, 1);
    const item = change.changes[0];
    assert.equal(item.name, 'example');
    assert.equal(item.destination, path.join(root.path, 'example'));
    assert.equal(item.action, 'install');
    assert.equal(item.enabled, true);
    assert.deepEqual([...item.files].sort(), ['SKILL.md', 'instructions.txt']);
    assert.ok(item.review.includes(upstreamText), 'Review must contain the complete staged SKILL.md bytes');
    assert.ok(item.review.includes(instructions), 'Review must contain the complete staged instructions.txt bytes');
    assert.deepEqual(await snapshot(root.path), before);
    return change;
  }
  const declined = await prepare();
  await installer.discardPreparedChange(declined);
  await missing(declined.workspace);
  assert.deepEqual(await readdir(upstreamRoot), []);
  const stale = await prepare();
  await writeFile(path.join(stale.workspace, 'home', '.agents', 'skills', 'example', 'SKILL.md'), 'changed after review\n');
  await assert.rejects(installer.applyPreparedChange(stale), /changed after review/i);
  await missing(stale.workspace);
  await missing(path.join(upstreamRoot, 'example'));
  const collisionRoot = path.join(work, 'upstream-collision');
  await mkdir(collisionRoot);
  const collision = await prepare(await boundary.approveSkillsRoot(collisionRoot));
  await put(path.join(collisionRoot, 'example', 'SKILL.md'), 'new destination must survive\n');
  await assert.rejects(installer.applyPreparedChange(collision), /already exists/i);
  await missing(collision.workspace);
  assert.deepEqual(await readdir(path.join(collisionRoot, 'example')), ['SKILL.md']);
  assert.equal(await readFile(path.join(collisionRoot, 'example', 'SKILL.md'), 'utf8'), 'new destination must survive\n');
  const accepted = await prepare();
  await installer.applyPreparedChange(accepted);
  await missing(accepted.workspace);
  assert.deepEqual(await snapshot(path.join(upstreamRoot, 'example')), await snapshot(path.join(upstreamSource, 'example')));
  const receipt = JSON.parse(await boundary.readManagedMetadata(upstreamRoot, 'example', upstreamApproved));
  assert.equal(receipt.version, 2);
  assert.equal(receipt.root, upstreamRoot);
  assert.equal(receipt.name, 'example');
  assert.equal(receipt.entry.source, upstreamSource);
  assert.equal(receipt.entry.sourceType, 'local');
  assert.equal(receipt.entry.sourceUrl, upstreamSource);
  assert.deepEqual(await snapshot(upstreamSource), sourceBefore);
  assert.deepEqual(await snapshot(outside), outsideBefore);
  assert.deepEqual(await readFile(externalLock), lockBefore);

  // A legacy receipt without a CLI lock remains explicitly untracked. The
  // update key must report that distinction without writing or asking for review.
  const untrackedRoot = path.join(work, 'untracked-fixture', 'skills');
  await mkdir(untrackedRoot, { recursive: true });
  const untrackedApproved = await boundary.approveSkillsRoot(untrackedRoot);
  const untracked = await installer.prepareAdd(untrackedApproved, upstreamSource);
  await installer.applyPreparedChange(untracked);
  const receiptText = await boundary.readManagedMetadata(untrackedRoot, 'example', untrackedApproved);
  const untrackedReceipt = JSON.parse(receiptText);
  const metadata = (await snapshot(path.join(untrackedRoot, '.skills-manager')))
    .filter(([, kind, bytes]) => kind === 'file' && Buffer.from(bytes, 'hex').toString('utf8') === receiptText);
  assert.equal(metadata.length, 1, 'The installed receipt must have one metadata file');
  untrackedReceipt.entry = {
    ...untrackedReceipt.entry, source: 'example/project', sourceType: 'github',
    sourceUrl: 'https://github.com/example/project', skillFolderHash: '',
  };
  await writeFile(path.join(untrackedRoot, '.skills-manager', metadata[0][0]), JSON.stringify(untrackedReceipt));
  const untrackedLock = path.join(path.dirname(untrackedRoot), '.skill-lock.json');
  await missing(untrackedLock);
  const untrackedBeforeBrowse = await snapshot(untrackedRoot);
  await browseInTerminal(untrackedRoot, {
    saved: true, explicit: true, expectedNotice: '1 skills could not be checked', expectedCheckName: 'example',
    expectedCheckReason: /skills CLI.*(?:not track(?:ed)?|untracked)/i, updateSkill: true,
  });
  assert.deepEqual(await snapshot(untrackedRoot), untrackedBeforeBrowse, 'A failed update must not change the source fixture');
  await missing(untrackedLock);

  // Real Git transactions, including a local bare push/fetch/pull, must retain
  // unrelated index entries and worktree bytes while advancing only reviewed paths.
  const gitRoot = path.join(work, 'git-skills');
  const remote = path.join(work, 'remote.git');
  const peer = path.join(work, 'peer');
  const skill = (name, body) => `---\nname: ${name}\ndescription: Git fixture\n---\n${body}\n`;
  const alphaBase = skill('alpha', 'base');
  const alphaStaged = skill('alpha', 'older staged content');
  const alphaSelected = skill('alpha', 'selected commit');
  const alphaIncoming = skill('alpha', 'incoming pull');
  const betaBase = skill('beta', 'base');
  const betaStaged = skill('beta', 'staged unrelated');
  const betaUnstaged = skill('beta', 'unstaged unrelated');
  await mkdir(gitRoot);
  await git(gitRoot, 'init');
  await git(gitRoot, 'symbolic-ref', 'HEAD', 'refs/heads/main');
  await git(gitRoot, 'config', 'user.name', 'Release Smoke');
  await git(gitRoot, 'config', 'user.email', 'release-smoke@example.invalid');
  await put(path.join(gitRoot, 'alpha', 'SKILL.md'), alphaBase);
  await put(path.join(gitRoot, 'beta', 'SKILL.md'), betaBase);
  await git(gitRoot, 'add', '--all');
  await git(gitRoot, 'commit', '-m', 'fixture base');
  await mkdir(remote);
  await git(remote, 'init', '--bare');
  const gitApproved = await boundary.approveSkillsRoot(gitRoot);
  const remotePreview = await gitApi.previewAddRemote(gitApproved, 'origin', remote);
  successful(await gitApi.addRemoteApproved(gitApproved, remotePreview, remote));
  await git(gitRoot, 'config', 'branch.main.remote', 'origin');
  await git(gitRoot, 'config', 'branch.main.merge', 'refs/heads/main');
  await writeFile(path.join(gitRoot, 'alpha', 'SKILL.md'), alphaStaged);
  await git(gitRoot, 'add', '--', 'alpha/SKILL.md');
  await writeFile(path.join(gitRoot, 'alpha', 'SKILL.md'), alphaSelected);
  await writeFile(path.join(gitRoot, 'beta', 'SKILL.md'), betaStaged);
  await git(gitRoot, 'add', '--', 'beta/SKILL.md');
  await writeFile(path.join(gitRoot, 'beta', 'SKILL.md'), betaUnstaged);
  const betaIndex = await git(gitRoot, 'ls-files', '--stage', '-z', '--', 'beta/SKILL.md');
  const commitPreview = await gitApi.previewCommit(gitApproved, ['alpha/SKILL.md']);
  assert.deepEqual(commitPreview.paths, ['alpha/SKILL.md']);
  successful(await gitApi.commitSelected(gitApproved, commitPreview, 'reviewed alpha'));
  const selectedHead = (await git(gitRoot, 'rev-parse', 'HEAD')).trim();
  assert.equal(await git(gitRoot, 'show', 'HEAD:alpha/SKILL.md'), alphaSelected);
  assert.equal(await git(gitRoot, 'show', ':alpha/SKILL.md'), alphaSelected);
  assert.equal(await git(gitRoot, 'show', 'HEAD:beta/SKILL.md'), betaBase);
  assert.equal(await git(gitRoot, 'show', ':beta/SKILL.md'), betaStaged);
  assert.equal(await git(gitRoot, 'ls-files', '--stage', '-z', '--', 'beta/SKILL.md'), betaIndex);
  assert.equal(await readFile(path.join(gitRoot, 'beta', 'SKILL.md'), 'utf8'), betaUnstaged);
  assert.equal(await git(gitRoot, 'diff', '--cached', '--name-only', '-z'), 'beta/SKILL.md\0');
  assert.equal(await git(gitRoot, 'diff', '--name-only', '-z'), 'beta/SKILL.md\0');
  const push = await gitApi.previewPush(gitApproved, [], 'origin');
  assert.equal(push.head, selectedHead);
  assert.equal(push.destination, 'refs/heads/main');
  assert.equal(push.localRemote.path, remote);
  successful(await gitApi.pushApproved(gitApproved, push));
  assert.equal((await git(remote, 'rev-parse', 'refs/heads/main')).trim(), selectedHead);
  assert.equal(await git(remote, 'show', 'refs/heads/main:alpha/SKILL.md'), alphaSelected);
  assert.equal(await git(remote, 'show', 'refs/heads/main:beta/SKILL.md'), betaBase);
  await git(work, 'clone', '--no-hardlinks', '--branch', 'main', '--single-branch', remote, peer);
  await git(peer, 'config', 'user.name', 'Release Smoke');
  await git(peer, 'config', 'user.email', 'release-smoke@example.invalid');
  await writeFile(path.join(peer, 'alpha', 'SKILL.md'), alphaIncoming);
  await git(peer, 'add', '--', 'alpha/SKILL.md');
  await git(peer, 'commit', '-m', 'incoming alpha');
  const incomingHead = (await git(peer, 'rev-parse', 'HEAD')).trim();
  await git(peer, '-c', 'protocol.file.allow=always', 'push', 'origin', 'HEAD:refs/heads/main');
  const fetch = await gitApi.previewFetch(gitApproved, 'origin', 'main');
  assert.equal(fetch.destination, 'refs/remotes/origin/main');
  successful(await gitApi.fetchApproved(gitApproved, fetch));
  assert.equal((await git(gitRoot, 'rev-parse', 'refs/remotes/origin/main')).trim(), incomingHead);
  const alphaPath = path.join(gitRoot, 'alpha', 'SKILL.md');
  await writeFile(alphaPath, 'temporary edit restored before pull\n');
  await writeFile(alphaPath, alphaSelected);
  await utimes(alphaPath, 1, 1);
  assert.equal(Math.trunc((await stat(alphaPath)).mtimeMs), 1000);
  const indexBeforePull = await readFile(path.join(gitRoot, '.git', 'index'));
  const pull = await gitApi.previewPull(gitApproved, ['alpha']);
  assert.equal(pull.head, selectedHead);
  assert.equal(pull.target, incomingHead);
  assert.deepEqual(pull.paths, ['alpha/SKILL.md']);
  assert.deepEqual(await readFile(path.join(gitRoot, '.git', 'index')), indexBeforePull);
  successful(await gitApi.pullApproved(gitApproved, pull));
  assert.equal((await git(gitRoot, 'rev-parse', 'HEAD')).trim(), incomingHead);
  assert.equal(await git(gitRoot, 'show', ':alpha/SKILL.md'), alphaIncoming);
  assert.equal(await readFile(alphaPath, 'utf8'), alphaIncoming);
  assert.equal(await git(gitRoot, 'show', ':beta/SKILL.md'), betaStaged);
  assert.equal(await git(gitRoot, 'ls-files', '--stage', '-z', '--', 'beta/SKILL.md'), betaIndex);
  assert.equal(await readFile(path.join(gitRoot, 'beta', 'SKILL.md'), 'utf8'), betaUnstaged);
  assert.equal(await git(gitRoot, 'diff', '--cached', '--name-only', '-z'), 'beta/SKILL.md\0');
  assert.equal(await git(gitRoot, 'diff', '--name-only', '-z'), 'beta/SKILL.md\0');
  assert.deepEqual((await readdir(gitRoot)).filter((name) => name.startsWith('.skill-manager-txn-')), []);
  await collectionInTerminal();
  assert.deepEqual(await snapshot(outside), outsideBefore);
  assert.deepEqual(await readFile(externalLock), lockBefore);
  console.log(`Installed release smoke passed on ${process.platform}/${process.arch} (Node ${process.versions.node}).`);
}

try {
  await run();
} finally {
  process.chdir(previousCwd);
  for (const key of Object.keys(process.env)) delete process.env[key];
  Object.assign(process.env, previousEnv);
  // Never recursively remove a path if the fixture directory was replaced.
  const current = await lstat(work, { bigint: true });
  if (!current.isDirectory() || current.dev !== workIdentity.dev || current.ino !== workIdentity.ino) {
    throw new Error(`Refusing to remove replaced smoke workspace: ${work}`);
  }
  await rm(work, { recursive: true });
}
