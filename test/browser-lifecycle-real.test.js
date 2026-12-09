import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { fork, spawn } from 'node:child_process';
import { mkdtemp, rm, access, realpath, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { stopBrowser, withBrowser } from '../src/browser-lifecycle.js';
import { chromium } from 'patchright';

const start = (engine, profile, mode) => {
  const child = fork(
    new URL('./fixtures/browser-lifecycle-child.js', import.meta.url),
    [engine, profile, ...(mode ? [mode] : [])],
    { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] },
  );
  let output = '';
  child.stdout.on('data', data => {
    output += data;
  });
  child.stderr.on('data', data => {
    output += data;
  });
  const exit = once(child, 'exit');
  const ready = Promise.race([
    once(child, 'message').then(([message]) => message),
    exit.then(([code]) => {
      throw Error(`Browser fixture exited before ready (${code}): ${output}`);
    }),
  ]);
  return { child, ready, exit, output: () => output };
};

for (const engine of ['chromium', 'firefox']) {
  test(
    `${engine}: real headless relaunch, independent browser, cookies, normal/error cleanup`,
    { timeout: 90000 },
    async () => {
      const dir = await mkdtemp(path.join(os.tmpdir(), 'fgc-real-lifecycle-'));
      const profile = path.join(dir, 'persistent');
      const unrelatedProfile = path.join(dir, 'unrelated');
      const children = [];
      const launch = (p, mode) => {
        const child = start(engine, p, mode);
        children.push(child);
        return child;
      };
      try {
        const unrelated = launch(unrelatedProfile);
        await unrelated.ready;
        const first = launch(profile);
        assert.equal((await first.ready).persisted, false);
        const second = launch(profile);
        assert.equal((await second.ready).persisted, true, 'graceful takeover must flush persistent cookies');
        assert.equal((await first.exit)[0], 0, first.output());
        assert.equal(unrelated.child.exitCode, null, 'unrelated browser must remain running');
        assert.equal(second.child.connected, true, `replacement disconnected: ${second.output()}`);
        await new Promise((resolve, reject) =>
          second.child.send('finish', error =>
            error ? reject(Error(`${error.message}: ${second.output()}`)) : resolve(),
          ),
        );
        assert.equal((await second.exit)[0], 0, second.output());
        await assert.rejects(access(path.join(profile, '.fgc-session.json')), { code: 'ENOENT' });
        const crashed = launch(profile);
        await crashed.ready;
        // Kill only this owned fixture Node process; exercise stale session metadata.
        crashed.child.kill();
        await crashed.exit;
        const failed = launch(profile, 'fail');
        assert.equal((await failed.ready).persisted, true);
        assert.equal((await failed.exit)[0], 1);
        const afterFailure = launch(profile);
        assert.equal((await afterFailure.ready).persisted, true);
        assert.equal(await stopBrowser(profile), true);
        assert.equal((await afterFailure.exit)[0], 0, afterFailure.output());
        unrelated.child.send('finish');
        assert.equal((await unrelated.exit)[0], 0, unrelated.output());
      } finally {
        for (const p of [profile, unrelatedProfile]) await stopBrowser(p).catch(() => {});
        for (const item of children) {
          if (item.child.exitCode === null && item.child.signalCode === null) item.child.kill();
          await item.exit;
        }
        await rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
      }
    },
  );
}

const windowsOnly = { skip: process.platform !== 'win32', timeout: 30000 };

test('chromium: the real launcher leaves a persistent foreign profile owner alone', windowsOnly, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'fgc-foreign-profile-'));
  let manual;
  try {
    manual = await chromium.launchPersistentContext(dir, { headless: true });
    let launched = false;
    const engine = {
      name: () => 'chromium',
      async launchPersistentContext() {
        launched = true;
        throw Error('unexpected launch');
      },
    };
    const key = createHash('sha256')
      .update((await realpath(dir)).toLowerCase())
      .digest('hex');
    await writeFile(
      path.join(dir, '.fgc-session.json'),
      JSON.stringify({ key, token: randomUUID(), browserOwnerId: randomUUID() }),
    );
    await assert.rejects(
      withBrowser(engine, dir, { recoverDedicatedChromium: true }, async () => {}),
      /unowned browser/,
    );
    assert.equal(launched, false);
    assert.equal(await manual.pages()[0].evaluate(() => 1), 1);
  } finally {
    await manual?.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});

test('chromium: the real launcher waits for a briefly occupied profile to clear', windowsOnly, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'fgc-draining-profile-'));
  let manual;
  let replacement;
  try {
    manual = await chromium.launchPersistentContext(dir, { headless: true });
    let launched = false;
    const engine = {
      async launchPersistentContext(...args) {
        launched = true;
        return chromium.launchPersistentContext(...args);
      },
    };
    replacement = withBrowser(engine, dir, { headless: true }, context => context.pages()[0].evaluate(() => 42));
    // Register the rejection handler before waiting for a real browser process.
    replacement.catch(() => {});
    await delay(1200);
    assert.equal(launched, false);
    assert.equal(await manual.pages()[0].evaluate(() => 1), 1, 'guard must not close the foreign browser');
    await manual.close();
    manual = undefined;
    assert.equal(await replacement, 42);
  } finally {
    await manual?.close();
    await replacement?.catch(() => {});
    await rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});

test('chromium: an acknowledged close must drain the same profile', windowsOnly, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'fgc-ack-profile-'));
  let previousContext;
  let previous;
  let browserDrained;
  let signalReady;
  let signalClose;
  const ready = new Promise(resolve => {
    signalReady = resolve;
  });
  const acknowledged = new Promise(resolve => {
    signalClose = resolve;
  });
  try {
    const engine = {
      async launchPersistentContext(...args) {
        previousContext = await chromium.launchPersistentContext(...args);
        return {
          async close() {
            browserDrained = delay(1200).then(() => previousContext.close());
            signalClose();
          },
        };
      },
    };
    previous = withBrowser(engine, dir, { headless: true }, async () => {
      signalReady();
      await acknowledged;
    });
    previous.catch(() => {});
    await Promise.race([ready, previous]);
    assert.equal(
      await withBrowser(chromium, dir, { headless: true }, context => context.pages()[0].evaluate(() => 42)),
      42,
    );
    await previous;
  } finally {
    await stopBrowser(dir).catch(() => {});
    await previous?.catch(() => {});
    if (browserDrained) await browserDrained;
    else await previousContext?.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});

test('chromium: the dedicated launcher closes only the marked orphan', windowsOnly, async () => {
  const parent = await mkdtemp(path.join(os.tmpdir(), 'fgc-orphan-test-'));
  const dir = path.join(parent, 'epic');
  const unrelatedDir = path.join(parent, 'unrelated');
  const browserOwnerId = randomUUID();
  const children = [];
  const spawnBrowser = async (profile, marker) => {
    const args = [
      '--headless=new',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--remote-debugging-port=0',
      `--user-data-dir=${profile}`,
      'about:blank',
    ];
    if (marker) args.unshift(`--fgc-browser-owner=${marker}`);
    const child = spawn(chromium.executablePath(), args, { stdio: 'ignore', windowsHide: true });
    const exited = once(child, 'exit');
    children.push({ child, exited });
    for (let i = 0; i < 50; i++) {
      if (
        await access(path.join(profile, 'DevToolsActivePort')).then(
          () => true,
          () => false,
        )
      )
        return { child, exited };
      if (child.exitCode !== null) break;
      await delay(120);
    }
    throw Error('Fixture Chromium did not start');
  };
  try {
    const orphan = await spawnBrowser(dir, browserOwnerId);
    const unrelated = await spawnBrowser(unrelatedDir, randomUUID());
    const canonical = (await realpath(dir)).toLowerCase();
    const key = createHash('sha256').update(canonical).digest('hex');
    await writeFile(path.join(dir, '.fgc-session.json'), JSON.stringify({ key, token: randomUUID(), browserOwnerId }));
    assert.equal(await stopBrowser(dir), false, 'the original launcher is gone');
    const engine = {
      name: () => 'chromium',
      async launchPersistentContext(profile, options) {
        const owner = JSON.parse(await readFile(path.join(profile, '.fgc-session.json'), 'utf8'));
        assert.notEqual(owner.browserOwnerId, browserOwnerId);
        assert.ok(options.args.includes(`--fgc-browser-owner=${owner.browserOwnerId}`));
        return chromium.launchPersistentContext(profile, options);
      },
    };
    const pageReady = await withBrowser(engine, dir, { headless: true, recoverDedicatedChromium: true }, context =>
      context.pages()[0].evaluate(() => 42),
    );
    assert.equal(pageReady, 42);
    await orphan.exited;
    assert.equal(unrelated.child.exitCode, null, 'unrelated browser remains open');
  } finally {
    for (const { child, exited } of children) {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await exited;
    }
    await rm(parent, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 });
  }
});
