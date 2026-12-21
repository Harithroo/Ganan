import { expect, test } from '@playwright/test';
import { installFakeFirebase } from './support/fake-firebase.js';

const USER = { uid: 'u1', email: 'alice@example.com', displayName: 'Alice' };
const TOKEN = '0123456789abcdef0123456789abcdef';

function expense(id, payer, amount, forPeople, description, createdAt) {
  return { id, payer, amount, original: { amount, currency: 'LKR' }, for: forPeople, description, createdAt };
}

const TRIP_DATA = {
  people: ['Alice', 'Bob', 'Cara'],
  expenses: [expense('e1', 'Alice', 300, ['Alice', 'Bob', 'Cara'], 'Hotel', 1), expense('e2', 'Bob', 90, ['Alice', 'Bob', 'Cara'], 'Dinner', 2)],
  conversions: [],
  smartSettlement: true,
  collectorPerson: 'Alice'
};

function sessionDoc(extra = {}) {
  return {
    name: 'Trip',
    ownerId: 'u1',
    memberIds: ['u1'],
    memberProfiles: { u1: 'Alice' },
    createdAt: 1,
    updatedAt: 1,
    data: JSON.parse(JSON.stringify(TRIP_DATA)),
    ...extra
  };
}

function shareDoc(extra = {}) {
  return { name: 'Trip', data: JSON.parse(JSON.stringify(TRIP_DATA)), signature: 'old', updatedAt: 1, ...extra };
}

/** Open the app against the fake backend. `store` seeds it and `local` seeds this device's local sessions (first load only). */
async function openApp(page, { path = '/', store, user = USER, local } = {}) {
  await page.route('https://www.gstatic.com/**', (route) => route.abort());
  await page.addInitScript(
    ({ seed, localSessions, fakeOptions }) => {
      if (!sessionStorage.getItem('__fake_seeded')) {
        localStorage.clear();
        if (seed) localStorage.setItem('__fake_firestore', JSON.stringify(seed));
        if (localSessions) {
          localStorage.setItem('ganan_sessions', JSON.stringify({ version: 1, sessions: localSessions }));
          localStorage.setItem('ganan_local_activeSessionId', localSessions[0].id);
        }
        sessionStorage.setItem('__fake_seeded', '1');
      }
      localStorage.setItem('__fake_firebase_options', JSON.stringify(fakeOptions));
    },
    { seed: store || null, localSessions: local || null, fakeOptions: { user } }
  );
  await page.addInitScript(installFakeFirebase);
  await page.goto(path);
}

const storeDoc = (page, path) => page.evaluate((docPath) => window.__fakeFirebase.store[docPath], path);
const storePaths = (page, prefix) => page.evaluate((p) => Object.keys(window.__fakeFirebase.store).filter((key) => key.startsWith(p)), prefix);

test.describe('view-only links: members', () => {
  test('a member can create a view-only link that publishes only what the session shows', async ({ page }) => {
    await openApp(page, { store: { 'sessions/sess_1': sessionDoc() } });
    await expect(page.locator('#storageModeBadge')).toHaveText('Synced');

    await page.evaluate(() => window.showPage('sessions'));
    await expect(page.locator('#createViewShareBtn')).toBeVisible();
    await expect(page.locator('#viewShareLinkGroup')).toBeHidden();
    await page.locator('#createViewShareBtn').click();

    await expect(page.locator('#viewShareLinkGroup')).toBeVisible();
    await expect(page.locator('#createViewShareBtn')).toBeHidden();

    const session = await storeDoc(page, 'sessions/sess_1');
    const token = session.viewShareId;
    expect(token).toMatch(/^[0-9a-f]{32}$/);
    await expect(page.locator('#viewShareLinkInput')).toHaveValue(new RegExp(`\\?view=${token}$`));
    // The invite link is unchanged and different from the view link.
    await expect(page.locator('#inviteLinkInput')).toHaveValue(/\?session=sess_1/);

    expect(await storeDoc(page, `shareKeys/${token}`)).toEqual({ sessionId: 'sess_1' });
    const share = await storeDoc(page, `shares/${token}`);
    expect(Object.keys(share).sort()).toEqual(['data', 'name', 'signature', 'updatedAt']);
    expect(share.name).toBe('Trip');
    expect(share.data.people).toEqual(['Alice', 'Bob', 'Cara']);
    expect(share.data.expenses.map((item) => item.id)).toEqual(['e1', 'e2']);
    // Nothing that identifies the session or its accounts.
    expect(JSON.stringify(share)).not.toContain('sess_1');
    expect(JSON.stringify(share)).not.toContain('u1');
  });

  test("members' changes keep the view-only copy up to date", async ({ page }) => {
    await openApp(page, { store: { 'sessions/sess_1': sessionDoc({ viewShareId: TOKEN }), [`shareKeys/${TOKEN}`]: { sessionId: 'sess_1' }, [`shares/${TOKEN}`]: shareDoc() } });
    await expect(page.locator('#storageModeBadge')).toHaveText('Synced');

    // Opening the session brings a stale copy up to date.
    await expect.poll(async () => (await storeDoc(page, `shares/${TOKEN}`)).signature).not.toBe('old');

    await page.evaluate(() => {
      const app = window.__gananApp;
      app.upsertExpense({ id: 'e3', payer: 'Cara', amount: 60, original: { amount: 60, currency: 'LKR' }, for: ['Alice', 'Cara'], description: 'Taxi', createdAt: 3 });
    });
    await expect.poll(async () => (await storeDoc(page, `shares/${TOKEN}`)).data.expenses.map((item) => item.id)).toEqual(['e1', 'e2', 'e3']);

    // Another member's change (arriving through sync) is published too.
    await page.evaluate(() => {
      const stored = window.__fakeFirebase.store['sessions/sess_1'];
      window.__fakeFirebase.remoteSet('sessions/sess_1', { updatedAt: 5, data: { expenses: stored.data.expenses.filter((item) => item.id !== 'e1') } });
    });
    await expect.poll(async () => (await storeDoc(page, `shares/${TOKEN}`)).data.expenses.map((item) => item.id)).toEqual(['e2', 'e3']);

    await page.evaluate(() => window.__gananApp.renameActiveSession('Lisbon trip'));
    await expect.poll(async () => (await storeDoc(page, `shares/${TOKEN}`)).name).toBe('Lisbon trip');
  });

  test('a copy that was taken down is not brought back by a member who has not caught up yet', async ({ page }) => {
    await openApp(page, { store: { 'sessions/sess_1': sessionDoc({ viewShareId: TOKEN }) } });
    await expect(page.locator('#storageModeBadge')).toHaveText('Synced');
    await page.evaluate(() => {
      window.__gananApp.upsertExpense({ id: 'e3', payer: 'Cara', amount: 60, original: { amount: 60, currency: 'LKR' }, for: ['Alice', 'Cara'], description: 'Taxi', createdAt: 3 });
    });
    await expect.poll(async () => (await storeDoc(page, 'sessions/sess_1')).data.expenses.length).toBe(3);
    await page.waitForTimeout(1500);
    expect(await storePaths(page, 'shares/')).toEqual([]);
  });

  test('turning the link off removes the copy, and a new link gets a new token', async ({ page }) => {
    await openApp(page, { store: { 'sessions/sess_1': sessionDoc({ viewShareId: TOKEN }), [`shareKeys/${TOKEN}`]: { sessionId: 'sess_1' }, [`shares/${TOKEN}`]: shareDoc() } });
    await expect(page.locator('#storageModeBadge')).toHaveText('Synced');
    await page.evaluate(() => window.showPage('sessions'));
    await expect(page.locator('#viewShareLinkInput')).toHaveValue(new RegExp(`\\?view=${TOKEN}$`));

    page.once('dialog', (dialog) => dialog.accept());
    await page.locator('#revokeViewShareBtn').click();
    await expect(page.locator('#createViewShareBtn')).toBeVisible();
    await expect.poll(() => storePaths(page, 'share')).toEqual([]);
    expect((await storeDoc(page, 'sessions/sess_1')).viewShareId).toBeNull();

    await page.locator('#createViewShareBtn').click();
    await expect(page.locator('#viewShareLinkGroup')).toBeVisible();
    const token = (await storeDoc(page, 'sessions/sess_1')).viewShareId;
    expect(token).toBeTruthy();
    expect(token).not.toBe(TOKEN);
    expect(await storePaths(page, 'shares/')).toEqual([`shares/${token}`]);
  });

  test('deleting a session also removes its view-only copy', async ({ page }) => {
    await openApp(page, {
      store: {
        'sessions/sess_1': sessionDoc({ viewShareId: TOKEN, updatedAt: 9 }),
        'sessions/sess_2': sessionDoc({ name: 'Other', updatedAt: 2 }),
        [`shareKeys/${TOKEN}`]: { sessionId: 'sess_1' },
        [`shares/${TOKEN}`]: shareDoc()
      }
    });
    await expect(page.locator('#storageModeBadge')).toHaveText('Synced');
    await expect(page.locator('#sessionChipName')).toHaveText('Trip');
    page.once('dialog', (dialog) => dialog.accept());
    await page.evaluate(() => window.__gananApp.deleteActiveSession());
    await expect.poll(() => storePaths(page, 'share')).toEqual([]);
    expect(await storeDoc(page, 'sessions/sess_1')).toBeUndefined();
  });
});

test.describe('view-only links: visitors', () => {
  // A phone, where the share link is most likely to be opened.
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test('a visitor without an account sees the whole session, read-only', async ({ page }) => {
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await openApp(page, { path: `/?view=${TOKEN}`, user: null, store: { [`shares/${TOKEN}`]: shareDoc() } });

    await expect(page.locator('#viewBanner')).toBeVisible();
    await expect(page.locator('#viewBannerTitle')).toHaveText('Viewing "Trip"');
    await expect(page.locator('#storageModeBadge')).toHaveText('View only');
    await expect(page.locator('#sessionChipName')).toHaveText('Trip');
    await expect(page.locator('#homeTitle')).toHaveText('Trip');
    await expect(page.locator('#statTotal')).toContainText('390.00');
    await expect(page.locator('#statPeople')).toHaveText('3');

    // No way to edit, sign in or manage sessions.
    await expect(page.locator('.nav-add')).toBeHidden();
    await expect(page.locator('#accountBtn')).toBeHidden();
    await expect(page.locator('#syncBanner')).toBeHidden();
    await expect(page.locator('#onboardingCard')).toBeHidden();

    // Expenses: listed, with no edit, delete or drag controls.
    await page.locator('.nav-btn[data-page="expenses"]').click();
    const cards = page.locator('#expenseListContainer .expense-card');
    await expect(cards).toHaveCount(2);
    await expect(cards.first()).toContainText('Dinner');
    await expect(page.locator('#expenseListContainer [data-action], #expenseListContainer [data-drag-handle]')).toHaveCount(0);
    await expect(page.locator('#expenses .page-head [data-goto="add-expense"]')).toBeHidden();

    // Balances and settlements.
    await page.locator('.nav-btn[data-page="balances"]').click();
    await expect(page.locator('#balancesContainer')).toContainText('Alice');
    await page.locator('#moreBtn').click();
    await expect(page.locator('#moreSheet .nav-btn[data-page="sessions"]')).toBeHidden();
    await expect(page.locator('#moreSheet .nav-btn[data-page="account"]')).toBeHidden();
    await page.locator('#moreSheet .nav-btn[data-page="settlements"]').click();
    await expect(page.locator('#settlementsContainer')).toContainText('Cara');
    await expect(page.locator('#smartSettlementToggle')).toBeDisabled();

    // People: listed, no add / rename / remove.
    await page.locator('#moreBtn').click();
    await page.locator('#moreSheet .nav-btn[data-page="people"]').click();
    await expect(page.locator('#peopleList .list-item')).toHaveCount(3);
    await expect(page.locator('#peopleList [data-action]')).toHaveCount(0);
    await expect(page.locator('#personInput')).toBeHidden();

    // Conversions: no form.
    await page.locator('#moreBtn').click();
    await page.locator('#moreSheet .nav-btn[data-page="conversions"]').click();
    await expect(page.locator('#conversionForm')).toBeHidden();

    // Pages for editing can't be reached, and the session chip opens nothing.
    await page.evaluate(() => window.showPage('add-expense'));
    await expect(page.locator('#add-expense')).toBeHidden();
    await expect(page.locator('#home')).toBeVisible();
    await page.locator('#sessionChip').click();
    await expect(page.locator('#sessionMenu')).toBeHidden();

    // Changes attempted through the app's own functions are refused and nothing is written.
    const result = await page.evaluate(() => {
      const app = window.__gananApp;
      return [
        app.addPerson('Mallory'),
        app.upsertExpense({ id: 'x', payer: 'Alice', amount: 1, original: { amount: 1, currency: 'LKR' }, for: ['Alice'], description: 'x', createdAt: 9 })
      ];
    });
    expect(result).toEqual([false, false]);
    await page.waitForTimeout(500);
    expect(await page.evaluate(() => window.__fakeFirebase.writes)).toEqual([]);
    expect(await page.evaluate(() => window.__gananApp.people)).toEqual(['Alice', 'Bob', 'Cara']);
    expect(errors).toEqual([]);
  });

  test("the visitor's view follows changes and shows when the link is turned off", async ({ page }) => {
    await openApp(page, { path: `/?view=${TOKEN}`, user: null, store: { [`shares/${TOKEN}`]: shareDoc() } });
    await expect(page.locator('#statExpenses')).toHaveText('2');

    await page.evaluate(
      ({ token, data }) => {
        data.expenses.push({ id: 'e3', payer: 'Cara', amount: 60, original: { amount: 60, currency: 'LKR' }, for: ['Alice', 'Cara'], description: 'Taxi', createdAt: 3 });
        window.__fakeFirebase.remoteSet(`shares/${token}`, { name: 'Lisbon trip', data, signature: 'new', updatedAt: 2 }, { merge: false });
      },
      { token: TOKEN, data: JSON.parse(JSON.stringify(TRIP_DATA)) }
    );
    await expect(page.locator('#statExpenses')).toHaveText('3');
    await expect(page.locator('#viewBannerTitle')).toHaveText('Viewing "Lisbon trip"');

    await page.evaluate((token) => window.__fakeFirebase.remoteDelete(`shares/${token}`), TOKEN);
    await expect(page.locator('#viewBannerTitle')).toHaveText('This link is no longer active');
    await expect(page.locator('#statExpenses')).toHaveText('0');
  });

  test('a view link shows only the shared session, even on a device with its own sessions, and changes none of them', async ({ page }) => {
    const local = [{ id: 'local_1', name: 'My local', createdAt: 1, updatedAt: 1, data: { people: ['Zed'], expenses: [], conversions: [] } }];
    await openApp(page, {
      path: `/?view=${TOKEN}`,
      user: USER,
      local,
      store: { 'sessions/sess_9': sessionDoc({ name: 'Mine' }), [`shares/${TOKEN}`]: shareDoc() }
    });
    await expect(page.locator('#viewBannerTitle')).toHaveText('Viewing "Trip"');
    await expect(page.locator('#sessionChipName')).toHaveText('Trip');
    await page.waitForTimeout(500);

    const state = await page.evaluate(() => ({
      writes: window.__fakeFirebase.writes,
      sessions: window.__gananApp.sessions.map((session) => session.name),
      local: localStorage.getItem('ganan_sessions'),
      cache: localStorage.getItem('ganan_remote_cache')
    }));
    expect(state.writes).toEqual([]);
    expect(state.sessions).toEqual(['Trip']);
    expect(JSON.parse(state.local).sessions).toEqual(local);
    expect(state.cache).toBeNull();
  });

  test('an unknown link says so', async ({ page }) => {
    await openApp(page, { path: `/?view=${TOKEN}`, user: null, store: {} });
    await expect(page.locator('#viewBannerTitle')).toHaveText('This link is no longer active');
    await expect(page.locator('#viewBanner')).toHaveClass(/is-problem/);
  });
});
