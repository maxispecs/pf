import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bridgeRunDir } from '../../plugin-chrome/src/bridge.js';
import { bridgePaths } from '../../plugin-system/src/chromebridge.js';

// plugin-chrome (the client) and plugin-system (stages the host) never import each other,
// so this is the one place that checks they agree on where the host sockets live.
test('plugin-chrome reads the folder plugin-system gives the Chrome bridge host', () => {
  const was = process.env.PF_HOME;
  for (const home of ['/tmp/pf-agree-a', undefined]) {
    if (home === undefined) delete process.env.PF_HOME;
    else process.env.PF_HOME = home;
    assert.equal(bridgeRunDir(), bridgePaths().run);
  }
  if (was !== undefined) process.env.PF_HOME = was;
});
