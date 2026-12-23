import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { test } from 'node:test';
import {
  BRIDGE_HOST_NAME,
  bridgeConnections,
  bridgeHelperRegistered,
  bridgePaths,
  bridgeStagedVersion,
  chromeDriverInfo,
  driverDetail,
  updateBridge,
} from '../src/chromebridge.js';
import { buildExtensionId, extensionIdFromKey } from '../src/chromeext.js';
import { chromeFeatureStatus, enableChrome } from '../src/chromefeature.js';
import { servicePaths } from '../src/service/install.js';
import { BUILTIN_FEATURES } from '../src/suitefile.js';
import { featureRecorded } from '../src/suitestate.js';

const chrome = BUILTIN_FEATURES.find((f) => f.id === 'chrome')!;

/** Short folders: a Unix socket path is limited to about 100 bytes, and macOS's tmpdir is already long. */
const tmp = (name: string): string => fs.realpathSync(fs.mkdtempSync(path.join('/tmp', `pf-${name}-`)));
const write = (file: string, text: string): void => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};

const EXT_DIR = path.resolve(import.meta.dirname, '..', '..', 'ext-chrome-bridge');
const realKey = (): string => (JSON.parse(fs.readFileSync(path.join(EXT_DIR, 'extension', 'manifest.json'), 'utf8')) as { key: string }).key;

/** `<root>/dist/extension` with a manifest holding the real key, and `<root>/dist/host/chrome-bridge-host.mjs` (a stub that prints its arguments). */
function makeLayout(version: string, opts: { key?: string | null; host?: boolean } = {}): string {
  const root = tmp('bridge-layout');
  const dir = path.join(root, 'dist', 'extension');
  const key = opts.key === undefined ? realKey() : opts.key;
  write(path.join(dir, 'manifest.json'), JSON.stringify({ manifest_version: 3, name: 'pulpfixer Chrome bridge', version, ...(key ? { key } : {}), background: { service_worker: 'background.js' } }));
  write(path.join(dir, 'background.js'), `// ${version}`);
  if (opts.host !== false) write(path.join(root, 'dist', 'host', 'chrome-bridge-host.mjs'), 'process.stdout.write(JSON.stringify(process.argv.slice(2)));');
  return dir;
}

interface Env {
  home: string;
  chromeDir: string;
}

/** PF_HOME, PF_CHROME_DIR, PF_CHROME_APP and PF_CHROME_BRIDGE_SOURCE in temp folders, stdout / stderr silenced. */
async function withBridge<T>(opts: { source?: string }, fn: (env: Env) => Promise<T> | T): Promise<T> {
  const home = tmp('bhome');
  const chromeDir = tmp('bchrome');
  fs.mkdirSync(path.join(chromeDir, 'Default'), { recursive: true });
  const app = tmp('bapp');
  const keys = ['PF_HOME', 'PF_CHROME_DIR', 'PF_CHROME_APP', 'PF_CHROME_BRIDGE_SOURCE', 'PF_CHROME_BRIDGE'] as const;
  const prev = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  process.env.PF_HOME = home;
  process.env.PF_CHROME_DIR = chromeDir;
  process.env.PF_CHROME_APP = app;
  delete process.env.PF_CHROME_BRIDGE;
  if (opts.source) process.env.PF_CHROME_BRIDGE_SOURCE = opts.source;
  else delete process.env.PF_CHROME_BRIDGE_SOURCE;
  const out = process.stdout.write.bind(process.stdout);
  const errw = process.stderr.write.bind(process.stderr);
  (process.stdout as { write: unknown }).write = () => true;
  (process.stderr as { write: unknown }).write = () => true;
  try {
    return await fn({ home, chromeDir });
  } finally {
    (process.stdout as { write: unknown }).write = out;
    (process.stderr as { write: unknown }).write = errw;
    for (const k of keys) {
      if (prev[k] === undefined) delete process.env[k];
      else process.env[k] = prev[k];
    }
  }
}

const prefsWith = (extensionPath: string): string => JSON.stringify({ extensions: { settings: { abcdefghijklmnopabcdefghijklmnop: { location: 4, path: extensionPath } } } });

/** A listening Unix socket file in the bridge's run folder, like a running host's. */
function listenAt(file: string): Promise<net.Server> {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  return new Promise((resolve) => {
    const server = net.createServer();
    server.listen(file, () => resolve(server));
  });
}

test('the bridge extension id comes from its manifest key and is pinned', () => {
  const id = extensionIdFromKey(realKey());
  assert.match(id ?? '', /^[a-p]{32}$/);
  assert.equal(id, 'gimkmabkmjpaichoclfkbgmamhkegblb');
  assert.notEqual(id, 'fdopabpbihlofjagkmkkpommnggnogak', 'not Likey\'s id');
  assert.equal(buildExtensionId(makeLayout('1.0.0')), id);
});

test('the bridge lives next to Likey under ~/.pf/chrome, with its sockets in run/', async () => {
  await withBridge({}, ({ home }) => {
    const p = bridgePaths();
    assert.equal(p.root, path.join(home, 'chrome', 'bridge'));
    assert.equal(p.extension, path.join(p.root, 'extension'));
    assert.equal(p.run, path.join(p.root, 'run'), 'plugin-chrome reads this folder (bridgeRunDir)');
    assert.equal(p.hostWrapper, path.join(p.root, 'host', 'chrome-bridge-host'));
  });
});

test('bridgeConnections counts our socket files and nothing else', async () => {
  await withBridge({}, async () => {
    const { run } = bridgePaths();
    assert.equal(bridgeConnections(), 0);
    const a = await listenAt(path.join(run, 'aaaaaaaaaaaa.sock'));
    const b = await listenAt(path.join(run, 'bbbbbbbbbbbb.sock'));
    write(path.join(run, 'cccccccccccc.sock'), 'a plain file is not a socket');
    const odd = await listenAt(path.join(run, 'not-a-token.sock'));
    try {
      assert.equal(bridgeConnections(), 2);
    } finally {
      for (const s of [a, b, odd]) s.close();
    }
  });
});

test('enableChrome sets up the bridge: stages it, registers the helper for its id only, and the helper gets the run folder', async () => {
  if (process.platform !== 'darwin') return;
  await withBridge({ source: makeLayout('1.0.0') }, async ({ chromeDir }) => {
    assert.equal(await enableChrome(chrome, { yes: true }), 0);
    assert.equal(featureRecorded('chrome'), true);
    assert.equal(bridgeStagedVersion(), '1.0.0');
    const p = bridgePaths();
    assert.ok(fs.existsSync(p.hostScript));
    assert.ok(fs.statSync(p.hostWrapper).mode & 0o100, 'the wrapper is executable');
    assert.ok(fs.existsSync(p.run), 'the run folder exists before the host starts');
    const manifestFile = path.join(chromeDir, 'NativeMessagingHosts', `${BRIDGE_HOST_NAME}.json`);
    const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8')) as { name: string; path: string; allowed_origins: string[] };
    assert.equal(manifest.name, 'com.pulpfixer.chrome');
    assert.equal(manifest.path, p.hostWrapper);
    assert.deepEqual(manifest.allowed_origins, [`chrome-extension://${extensionIdFromKey(realKey())}/`]);
    assert.deepEqual(bridgeHelperRegistered([chromeDir]), [path.basename(chromeDir)]);
    const run = spawnSync(p.hostWrapper, { encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(JSON.parse(run.stdout), [p.run]);
    assert.equal(spawnSync('/bin/sh', ['-n', p.hostWrapper]).status, 0);
  });
});

test('--no-bridge (bridge: false) records the category and sets up no extension', async () => {
  if (process.platform !== 'darwin') return;
  await withBridge({ source: makeLayout('1.0.0') }, async ({ chromeDir }) => {
    assert.equal(await enableChrome(chrome, { yes: true, bridge: false }), 0);
    assert.equal(featureRecorded('chrome'), true);
    assert.equal(bridgeStagedVersion(), null);
    assert.deepEqual(bridgeHelperRegistered([chromeDir]), []);
  });
});

test('PF_CHROME_BRIDGE=0 also leaves it out, and a dry run changes nothing', async () => {
  if (process.platform !== 'darwin') return;
  await withBridge({ source: makeLayout('1.0.0') }, async () => {
    assert.equal(await enableChrome(chrome, { dryRun: true }), 0);
    assert.equal(featureRecorded('chrome'), false);
    assert.equal(bridgeStagedVersion(), null);
    process.env.PF_CHROME_BRIDGE = '0';
    assert.equal(await enableChrome(chrome, { yes: true }), 0);
    assert.equal(bridgeStagedVersion(), null);
  });
});

test('a bridge that cannot be fetched is a warning: the category is still on, through AppleScript', async () => {
  if (process.platform !== 'darwin') return;
  await withBridge({ source: tmp('badbridge') }, async () => {
    assert.equal(await enableChrome(chrome, { yes: true }), 0);
    assert.equal(featureRecorded('chrome'), true);
    assert.equal(bridgeStagedVersion(), null);
  });
});

test('a build without a key or a host still stages, with a warning instead of a helper', async () => {
  if (process.platform !== 'darwin') return;
  for (const source of [makeLayout('1.0.0', { key: null }), makeLayout('1.0.0', { host: false })]) {
    await withBridge({ source }, async ({ chromeDir }) => {
      assert.equal(await enableChrome(chrome, { yes: true }), 0);
      assert.equal(bridgeStagedVersion(), '1.0.0');
      assert.deepEqual(bridgeHelperRegistered([chromeDir]), []);
    });
  }
});

test('updateBridge says nothing until the bridge was set up, then stages only a newer build and refreshes the helper', async () => {
  if (process.platform !== 'darwin') return;
  await withBridge({ source: makeLayout('1.0.0') }, async ({ chromeDir }) => {
    assert.equal(await updateBridge(), 0);
    assert.equal(bridgeStagedVersion(), null, 'never sets it up');
    assert.equal(await enableChrome(chrome, { yes: true, bridge: false }), 0);
    assert.equal(await updateBridge(), 0);
    assert.equal(bridgeStagedVersion(), null, 'a category without the bridge stays that way');

    assert.equal(await enableChrome(chrome, { yes: true }), 0);
    assert.equal(bridgeStagedVersion(), '1.0.0');

    process.env.PF_CHROME_BRIDGE_SOURCE = makeLayout('1.2.0');
    assert.equal(await updateBridge({ check: true }), 0);
    assert.equal(bridgeStagedVersion(), '1.0.0', '--check only reports');
    assert.equal(await updateBridge({ dryRun: true }), 0);
    assert.equal(bridgeStagedVersion(), '1.0.0', '--dry-run only reports');
    assert.equal(await updateBridge(), 0);
    assert.equal(bridgeStagedVersion(), '1.2.0');

    process.env.PF_CHROME_BRIDGE_SOURCE = makeLayout('1.1.0');
    assert.equal(await updateBridge(), 0);
    assert.equal(bridgeStagedVersion(), '1.2.0', 'an older build never replaces a newer one');

    const manifestFile = path.join(chromeDir, 'NativeMessagingHosts', `${BRIDGE_HOST_NAME}.json`);
    fs.rmSync(manifestFile);
    assert.equal(await updateBridge({ dryRun: true }), 0);
    assert.ok(!fs.existsSync(manifestFile));
    assert.equal(await updateBridge(), 0);
    assert.ok(fs.existsSync(manifestFile), 'the helper is refreshed even when the build is current');
  });
});

test('the driver in use follows what is connected, and the detail says what is missing', async () => {
  await withBridge({}, async ({ chromeDir }) => {
    let info = chromeDriverInfo();
    assert.deepEqual({ driver: info.driver, setting: info.setting, staged: info.staged, connected: info.connected }, { driver: 'applescript', setting: 'auto', staged: null, connected: 0 });
    assert.match(driverDetail(info), /pf suite enable chrome sets up the bridge/);

    write(path.join(bridgePaths().extension, 'manifest.json'), JSON.stringify({ manifest_version: 3, name: 'x', version: '1.0.0' }));
    info = chromeDriverInfo();
    assert.equal(info.staged, '1.0.0');
    assert.match(driverDetail(info), /ready, not loaded in Chrome yet/);

    write(path.join(chromeDir, 'Default', 'Secure Preferences'), prefsWith(bridgePaths().extension));
    info = chromeDriverInfo();
    assert.equal(info.loadedIn.length, 1);
    assert.match(driverDetail(info), /loaded, not connected/);

    const server = await listenAt(path.join(bridgePaths().run, 'abcdef012345.sock'));
    try {
      info = chromeDriverInfo();
      assert.equal(info.driver, 'bridge');
      assert.equal(info.connected, 1);
      assert.match(driverDetail(info), /through the bridge extension \(1 connected, no Automation prompt\)/);
    } finally {
      server.close();
    }
  });
});

test('the chrome feature status names the driver', async () => {
  if (process.platform !== 'darwin') return;
  await withBridge({}, async () => {
    assert.equal(await enableChrome(chrome, { yes: true, bridge: false }), 0);
    write(servicePaths().binary, 'binary');
    const status = chromeFeatureStatus(chrome);
    assert.match(status.detail, /the switcher shows a Chrome category; reads Chrome through AppleScript/);
  });
});
