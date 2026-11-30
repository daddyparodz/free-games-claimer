import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import vm from 'node:vm';

// Execute the real entrypoint with inert boundaries: no browser, accounts or delivery.
const source = (await readFile(new URL('../gog.js', import.meta.url), 'utf8')).replace(/^import [^\r\n]*\r?\n/gm, '');

async function run(data, { user = 'account-a', title = 'Fixture game', message = 'Giveaway has ended' } = {}) {
  const calls = { claims: 0, notifications: [], writes: 0, closes: 0 };
  const locator = {
    first() {
      return this;
    },
    locator() {
      return this;
    },
    count: async () => 1,
    innerText: async () => `Claim ${title} and don't miss the`,
    getAttribute: async () => 'https://example.invalid/game',
    screenshot: async () => {},
  };
  const page = {
    locator: () => locator,
    goto: async url => {
      if (url.endsWith('/giveaway/claim')) calls.claims++;
      else assert.equal(url, 'https://www.gog.com/en');
    },
    innerText: async () => JSON.stringify({ message }),
  };
  const context = {
    addCookies: async () => {},
    setDefaultTimeout() {},
    close: async () => {
      calls.closes++;
    },
  };
  const sandbox = {
    initialBrowserPage: async () => page,
    logRecordedVideo: async () => {},
    firefox: {},
    chalk: { blue: value => value },
    resolve: (...parts) => parts.join('/'),
    jsonDb: async () => ({
      data,
      write: async () => {
        calls.writes++;
      },
    }),
    datetime: () => 'fixture-time',
    filenamify: value => value,
    prompt: async () => {
      throw new Error('Unexpected authentication');
    },
    notify: value => {
      calls.notifications.push(value);
    },
    html_game_list: games => JSON.stringify(games),
    handleSIGINT() {},
    cfg: { width: 1280, timeout: 100, dir: { screenshots: 'fixture', browser: 'fixture' } },
    withBrowser: async (_browser, _dir, _options, callback) => callback(context),
    getGogSession: async () => ({ isLoggedIn: true, username: user }),
    waitForGogSession: async () => {
      throw new Error('Unexpected login wait');
    },
    console: {
      log() {},
      error(error) {
        throw error;
      },
    },
    process: {
      exitCode: 0,
      exit() {
        throw new Error('Unexpected exit');
      },
    },
  };
  await vm.runInNewContext(`(async () => {\n${source}\n})()`, sandbox, { timeout: 1000 });
  assert.equal(calls.writes, 1);
  assert.equal(calls.closes, 1);
  return calls;
}

for (const status of ['claimed', 'existed']) {
  test(`${status} for this account/title skips claim and notification on repeated expired runs`, async () => {
    const data = { 'account-a': { 'Fixture game': { title: 'Fixture game', status, time: 'original' } } };
    const original = JSON.stringify(data);
    for (let i = 0; i < 2; i++) {
      const calls = await run(data);
      assert.equal(calls.claims, 0);
      assert.deepEqual(calls.notifications, []);
    }
    assert.equal(JSON.stringify(data), original);
  });
}

for (const status of [undefined, '', 'Giveaway has ended', 'Unauthorized', 'failed', 'pending']) {
  test(`non-acquired status ${String(status)} still processes and reports expiration`, async () => {
    const data = { 'account-a': { 'Fixture game': { status } } };
    const calls = await run(data);
    assert.equal(calls.claims, 1);
    assert.equal(calls.notifications.length, 1);
    assert.match(calls.notifications[0], /Giveaway has ended/);
  });
}

test('another account acquisition does not suppress the current account', async () => {
  const calls = await run({ 'account-b': { 'Fixture game': { status: 'claimed' } } });
  assert.equal(calls.claims, 1);
  assert.equal(calls.notifications.length, 1);
});

test('another game acquisition does not suppress the current giveaway', async () => {
  const calls = await run({ 'account-a': { 'Another game': { status: 'claimed' } } });
  assert.equal(calls.claims, 1);
  assert.equal(calls.notifications.length, 1);
});

test('Already claimed response persists trusted existed and suppresses later expiration', async () => {
  const data = {};
  const first = await run(data, { message: 'Already claimed' });
  assert.equal(first.claims, 1);
  assert.equal(first.notifications.length, 0);
  assert.equal(data['account-a']['Fixture game'].status, 'existed');
  const second = await run(data);
  assert.equal(second.claims, 0);
  assert.equal(second.notifications.length, 0);
});
