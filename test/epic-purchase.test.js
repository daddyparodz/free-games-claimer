import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import { chromium } from 'patchright';

let browser;
let page;
let waitForPurchaseButton;
let waitForEpicCheckout;
test('finds current Checkout iframe outside the removed purchase container after manual CAPTCHA completion', async () => {
  await page.setContent(
    '<div id="h_captcha_challenge_egs_quick_purchase_prod"><iframe title="hCaptcha challenge"></iframe></div>',
  );
  await page.evaluate(() => {
    setTimeout(() => {
      document.querySelector('#h_captcha_challenge_egs_quick_purchase_prod').remove();
      document.body.insertAdjacentHTML('beforeend', '<iframe title="Checkout" src="/checkout"></iframe>');
    }, 150);
  });
  const { waitForEpicCheckout } = await import('../src/epic-purchase.js');
  assert.ok(await waitForEpicCheckout(page, 1000));
});

test('recognizes late ownership hydration instead of timing out waiting for nonexistent checkout', async () => {
  // Keep the setup control non-actionable: this test exercises ownership readback,
  // not pointer actionability. The fixture event must not depend on browser frames.
  await page.setContent('<button hidden>Get</button>');
  await page.evaluate(() => {
    document.querySelector('button').onclick = event => {
      event.target.hidden = false;
      event.target.textContent = 'In Library';
      event.target.disabled = true;
    };
  });
  await page.getByRole('button', { name: /^Get$/, includeHidden: true }).dispatchEvent('click');
  assert.equal(await page.getByRole('button', { name: /^In Library$/ }).isDisabled(), true);
  const { waitForEpicCheckout } = await import('../src/epic-purchase.js');
  assert.equal(await waitForEpicCheckout(page, 500), null);
});

test('refuses checkout unless every displayed monetary amount is zero', async () => {
  const { verifyEpicZeroTotal } = await import('../src/epic-purchase.js');
  for (const text of [
    'Checkout Bad Cheese €0.00 This is free. Add to library',
    'Order Total $0.00',
    'Total 0.00 EUR',
    'Total 0,00\u00a0€',
    'Total 0,00\u202f€',
    'Total 0.00\tGBP',
  ]) {
    await page.setContent(`<main>${text}</main>`);
    assert.equal(await verifyEpicZeroTotal(page), true);
  }
  for (const text of ['Checkout Add to library', 'Total €9.99', 'Subtotal €0.00 Total €1.00']) {
    await page.setContent(`<main>${text}</main>`);
    await assert.rejects(verifyEpicZeroTotal(page), /zero/);
  }
});

test('reads checkout prices without treating a title number on the previous line as an amount', async () => {
  const { verifyEpicZeroTotal } = await import('../src/epic-purchase.js');
  await page.setContent('<main><h1>Monument Valley 3</h1><p>€0.00</p><p>This is free.</p></main>');
  assert.equal(await verifyEpicZeroTotal(page), true);
});

test('refuses a paid checkout even when its title ends in zero on the previous line', async () => {
  const { verifyEpicZeroTotal } = await import('../src/epic-purchase.js');
  await page.setContent('<main><h1>Game 0</h1><p>€9.99</p><p>Add to library</p></main>');
  await assert.rejects(verifyEpicZeroTotal(page), /zero/);
});

test('waits for user-completed CAPTCHA without interacting with the challenge', async () => {
  const { waitForEpicManualChallenge } = await import('../src/epic-purchase.js');
  await page.setContent('<iframe title="hCaptcha challenge"></iframe>');
  let notified = 0;
  await waitForEpicManualChallenge(page, 1000, async () => {
    notified++;
    await page.locator('iframe[title="hCaptcha challenge"]').evaluate(frame => frame.remove());
  });
  assert.equal(notified, 1);
});

test('waits for a manual challenge nested inside the checkout frame', async () => {
  const { waitForEpicManualChallenge } = await import('../src/epic-purchase.js');
  await page.setContent('<iframe title="Checkout"></iframe>');
  // Populate the ready same-origin frame directly: challenge detection is the
  // subject of this test, rather than asynchronous srcdoc navigation.
  await page.locator('iframe[title="Checkout"]').evaluate(frame => {
    frame.contentDocument.body.innerHTML = '<iframe title="hCaptcha challenge"></iframe>';
  });
  const nested = page.frameLocator('iframe[title="Checkout"]').locator('iframe[title="hCaptcha challenge"]');
  await nested.waitFor();
  let notified = 0;
  await waitForEpicManualChallenge(page, 1000, async () => {
    notified++;
    await nested.evaluate(frame => frame.remove());
  });
  assert.equal(notified, 1);
});

test('ignores a detached challenge frame but preserves other visibility errors', async () => {
  const { waitForEpicManualChallenge } = await import('../src/epic-purchase.js');
  const failure = new Error('Frame was detached');
  const candidate = {
    filter() {
      return this;
    },
    first() {
      return this;
    },
    async isVisible() {
      throw failure;
    },
  };
  const frame = detached => ({ locator: () => candidate, isDetached: () => detached });
  await waitForEpicManualChallenge({ frames: () => [frame(true)] });
  await assert.rejects(waitForEpicManualChallenge({ frames: () => [frame(false)] }), error => error === failure);
});

test('fresh ownership readback tolerates duplicated In Library controls', async () => {
  await page.setContent(
    '<button disabled>In Library</button><button disabled>In Library</button><button disabled>In Library</button>',
  );
  const { waitForEpicLibraryOwnership } = await import('../src/epic-purchase.js');
  await waitForEpicLibraryOwnership(page, 500);
});

test('fresh ownership readback rejects unavailable ownership', async () => {
  await page.setContent('<button disabled>Get</button>');
  const { waitForEpicLibraryOwnership } = await import('../src/epic-purchase.js');
  await assert.rejects(waitForEpicLibraryOwnership(page, 100), /Timeout/);
});

test('fresh ownership readback rejects hidden ownership controls', async () => {
  await page.setContent('<button hidden>In Library</button><button disabled>Get</button>');
  const { waitForEpicLibraryOwnership } = await import('../src/epic-purchase.js');
  await assert.rejects(waitForEpicLibraryOwnership(page, 100), /Timeout/);
});

test('claim records require fresh independent library readback', async () => {
  const source = await readFile(new URL('../epic-games.js', import.meta.url), 'utf8');
  const paths = [
    `await page.goto(url);
     await ensureEpicProductAccount(page, { displayName: user, loginTimeout: cfg.login_timeout });
     await waitForEpicLibraryOwnership(page, cfg.timeout);
     console.log('  Already in library! Nothing to claim.');
     notify_game.status = 'existed';
     db.data[user][game_id].status ||= 'existed';`,
    `await page.goto(url);
     await waitForEpicLibraryOwnership(page, cfg.timeout);
     db.data[user][game_id].status = 'claimed';`,
  ];
  const normalize = value => value.replace(/\s+/g, ' ').trim();
  for (const path of paths) {
    const requiresFreshReadback = value => normalize(value).includes(normalize(path));
    assert.ok(requiresFreshReadback(source));
    for (const statement of ['await page.goto(url);', 'await waitForEpicLibraryOwnership(page, cfg.timeout);']) {
      assert.equal(requiresFreshReadback(path.replace(statement, '')), false);
    }
    const assignment = path.match(/db\.data\[user\]\[game_id\]\.status[^;]+;/)[0];
    assert.equal(requiresFreshReadback(`${assignment}\n${path.replace(assignment, '')}`), false);
  }
});

test('allows a transient Epic SSO redirect to settle into checkout', async () => {
  await page.route('https://www.epicgames.com/id/redirect**', route => {
    return route.fulfill({
      body: '<script>setTimeout(() => { document.body.innerHTML = \'<div id="webPurchaseContainer"><iframe></iframe></div>\'; history.replaceState(null, "", "/purchase"); }, 150)</script>',
    });
  });
  await page.goto('https://www.epicgames.com/id/redirect');
  const { waitForEpicCheckout } = await import('../src/epic-purchase.js');
  assert.ok(await waitForEpicCheckout(page, 1000));
});
test('reports checkout sign-in redirect instead of timing out on missing iframe', async () => {
  await page.route('https://www.epicgames.com/id/login**', route => {
    return route.fulfill({ body: '<h1>Sign in to Epic Games</h1>' });
  });
  await page.goto('https://www.epicgames.com/id/login');
  const helper = await import('../src/epic-purchase.js');
  waitForEpicCheckout = helper.waitForEpicCheckout;
  assert.equal(typeof waitForEpicCheckout, 'function');
  await assert.rejects(waitForEpicCheckout(page, 500), /Complete Epic sign-in in the browser/);
});
before(async () => {
  browser = await chromium.launch({ headless: true });
  page = await browser.newPage();
  page.setDefaultTimeout(500);
  // Exercise the current production implementation without starting the claimer.
  const source = await readFile(new URL('../epic-games.js', import.meta.url), 'utf8');
  ({ waitForPurchaseButton } = await import('../src/epic-purchase.js'));
  assert.match(source, /import \{[^}]*waitForPurchaseButton[^}]*\} from '\.\/src\/epic-purchase.js'/);
});
after(async () => {
  await browser?.close();
});

for (const state of [
  'In Library',
  'Requires Base Game',
  'Buy Now',
  'Pre-Purchase',
  'Coming Soon',
  'Unavailable',
  'Not Available',
]) {
  test(`recognizes ${state} even when disabled`, async () => {
    await page.setContent(`<button>Add to Cart</button><button disabled>${state}</button>`);
    assert.equal(await (await waitForPurchaseButton(page)).innerText(), state);
  });
}

test('waits through Loading until the CTA hydrates', async () => {
  const hydrationPage = await browser.newPage();
  hydrationPage.setDefaultTimeout(500);
  try {
    // Isolate fixture time from the shared page and the real locator deadline.
    await hydrationPage.clock.install({ time: 0 });
    await hydrationPage.clock.pauseAt(60000);
    await hydrationPage.setContent('<button disabled>Loading</button>');
    await assert.rejects(waitForPurchaseButton(hydrationPage), /Timeout/);
    await hydrationPage.evaluate(() => {
      setTimeout(() => {
        document.querySelector('button').textContent = 'Get';
      }, 100);
    });
    const [purchase] = await Promise.all([waitForPurchaseButton(hydrationPage), hydrationPage.clock.runFor(100)]);
    assert.equal(await purchase.innerText(), 'Get');
  } finally {
    await hydrationPage.close();
  }
});

test('does not accept secondary cart controls or partial names', async () => {
  await page.setContent('<button>Add to Cart</button><button>Get Help</button>');
  await assert.rejects(waitForPurchaseButton(page), /Timeout/);
});

test('bundle title extraction no longer depends on the removed purchase test id', async () => {
  const source = await readFile(new URL('../epic-games.js', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /purchase-cta-button/);
});

test('finds the visible semantic Get CTA without a test id, not DLC Add to Cart', async () => {
  await page.setContent(
    '<button style="display:none">Get</button><button>Add to Cart</button><button class="_sidebarBuyButton_96vuv_33"><span>Get</span></button>',
  );
  const button = await waitForPurchaseButton(page);
  assert.equal(await button.innerText(), 'Get');
  assert.equal(await button.isVisible(), true);
});
