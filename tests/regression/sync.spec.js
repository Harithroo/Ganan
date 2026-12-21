import { expect, test } from '@playwright/test';
import { installFakeFirebase } from './support/fake-firebase.js';

const USER = { uid: 'u1', email: 'alice@example.com', displayName: 'Alice' };

function expense(id, payer, amount, forPeople, description, createdAt) {
  return { id, payer, amount, original: { amount, currency: 'LKR' }, for: forPeople, description, createdAt };
}

function sessionDoc({ name = 'Trip', expenses = [], people = ['Alice', 'Bob'], memberIds = ['u1'], memberProfiles = { u1: 'Alice' } } = {}) {
  return {
    name,
    ownerId: 'u1',
    memberIds,
    memberProfiles,
    createdAt: 1,
    updatedAt: 1,
    data: { people, expenses, conversions: [], smartSettlement: true, collectorPerson: 'Alice' }
  };
}

/** Open the app signed in against the fake backend. `store` seeds it (only on the first load). */
async function openSignedIn(page, { store, options = {} } = {}) {
  await page.route('https://www.gstatic.com/**', (route) => route.abort());
  await page.addInitScript(
    ({ seed, fakeOptions }) => {
      if (!sessionStorage.getItem('__fake_seeded')) {
        localStorage.clear();
        if (seed) localStorage.setItem('__fake_firestore', JSON.stringify(seed));
        sessionStorage.setItem('__fake_seeded', '1');
      }
      const current = JSON.parse(localStorage.getItem('__fake_firebase_options') || '{}');
      localStorage.setItem('__fake_firebase_options', JSON.stringify({ ...current, ...fakeOptions }));
    },
    { seed: store || null, fakeOptions: { user: USER, ...options } }
  );
  await page.addInitScript(installFakeFirebase);
  await page.goto('/');
}

async function setFakeOptions(page, options) {
  await page.evaluate((next) => {
    const current = JSON.parse(localStorage.getItem('__fake_firebase_options') || '{}');
    localStorage.setItem('__fake_firebase_options', JSON.stringify({ ...current, ...next }));
  }, options);
}

const storedSession = (page, id = 'sess_1') => page.evaluate((path) => window.__fakeFirebase.store[path], `sessions/${id}`);

test('edits made while a collaborator change arrives are merged instead of lost', async ({ page }) => {
  await openSignedIn(page, {
    store: {
      'sessions/sess_1': sessionDoc({
        expenses: [expense('e1', 'Alice', 100, ['Alice', 'Bob'], 'Lunch', 1), expense('e2', 'Bob', 50, ['Alice', 'Bob'], 'Coffee', 2)]
      })
    }
  });
  await expect(page.locator('#storageModeBadge')).toHaveText('Synced');

  await page.evaluate(() => {
    const app = window.__gananApp;
    // Edit the amount of "Lunch" and save...
    app.editExpense('e1');
    app.elements.amountInput.value = '300';
    app.elements.expenseForm.requestSubmit();
    // ...and before that edit is written, a collaborator (who hasn't seen it) adds an expense.
    const stored = window.__fakeFirebase.store['sessions/sess_1'];
    const collaboratorExpenses = stored.data.expenses.concat([
      { id: 'e3', payer: 'Bob', amount: 30, original: { amount: 30, currency: 'LKR' }, for: ['Alice', 'Bob'], description: 'Taxi', createdAt: 3 }
    ]);
    window.__fakeFirebase.remoteSet('sessions/sess_1', { updatedAt: 2, data: { expenses: collaboratorExpenses } });
  });

  const amounts = (list) => Object.fromEntries(list.map((item) => [item.id, item.amount]));
  await expect.poll(async () => amounts((await storedSession(page)).data.expenses)).toEqual({ e1: 300, e2: 50, e3: 30 });
  expect(await page.evaluate(() => Object.fromEntries(window.__gananApp.expenses.map((item) => [item.id, item.amount])))).toEqual({
    e1: 300,
    e2: 50,
    e3: 30
  });

  // Alice paid 300, Bob 80; each owes half of 380.
  await page.evaluate(() => window.showPage('balances'));
  await expect(page.locator('.balance-item[data-person="Alice"] .balance-amount')).toContainText('110.00');
  await expect(page.locator('.balance-item[data-person="Bob"] .balance-amount')).toContainText('110.00');
});

test('editing an amount back and forth on a slow connection always saves the latest value', async ({ page }) => {
  await openSignedIn(page, {
    store: { 'sessions/sess_1': sessionDoc({ expenses: [expense('e1', 'Alice', 100, ['Alice', 'Bob'], 'Lunch', 1)] }) },
    options: { writeAckDelayMs: 2000 }
  });
  await expect(page.locator('#storageModeBadge')).toHaveText('Synced');

  const editAmount = (amount) =>
    page.evaluate((value) => {
      const app = window.__gananApp;
      app.editExpense('e1');
      app.elements.amountInput.value = String(value);
      app.elements.expenseForm.requestSubmit();
      // Push the save out now instead of waiting for the timer (the server is slow to answer).
      app.flushPendingRemoteSave();
    }, amount);

  await editAmount(200);
  await editAmount(100);
  await expect.poll(async () => (await storedSession(page)).data.expenses[0].amount).toBe(100);
  await editAmount(200);
  await expect.poll(async () => (await storedSession(page)).data.expenses[0].amount).toBe(200);
});

test('saving session data does not rewrite members, name or owner', async ({ page }) => {
  await openSignedIn(page, {
    store: { 'sessions/sess_1': sessionDoc({ expenses: [expense('e1', 'Alice', 100, ['Alice', 'Bob'], 'Lunch', 1)] }) }
  });
  await expect(page.locator('#storageModeBadge')).toHaveText('Synced');

  await page.evaluate(() => {
    // Someone joins and the host renames the session elsewhere; this device hasn't heard yet...
    window.__fakeFirebase.listeners.length = 0;
    const stored = window.__fakeFirebase.store['sessions/sess_1'];
    stored.memberIds = ['u1', 'u2'];
    stored.memberProfiles = { u1: 'Alice', u2: 'Bob' };
    stored.name = 'Renamed trip';
    // ...when it saves an edit.
    window.__gananApp.addPerson('Carol');
    return window.__gananApp.flushPendingRemoteSave();
  });

  await expect.poll(async () => (await storedSession(page)).data.people).toEqual(['Alice', 'Bob', 'Carol']);
  const stored = await storedSession(page);
  expect(stored.memberIds).toEqual(['u1', 'u2']);
  expect(stored.name).toBe('Renamed trip');
  expect(stored.ownerId).toBe('u1');
  expect(stored.memberProfiles).toEqual({ u1: 'Alice', u2: 'Bob' });
});

test('after the first save, only changed expenses are written to the expenses collection', async ({ page }) => {
  await openSignedIn(page, {
    store: {
      'sessions/sess_1': sessionDoc({
        expenses: [expense('e1', 'Alice', 100, ['Alice', 'Bob'], 'Lunch', 1), expense('e2', 'Bob', 50, ['Alice', 'Bob'], 'Coffee', 2)]
      })
    }
  });
  await expect(page.locator('#storageModeBadge')).toHaveText('Synced');

  const edit = (id, amount) =>
    page.evaluate(
      async ({ expenseId, value }) => {
        const app = window.__gananApp;
        app.editExpense(expenseId);
        app.elements.amountInput.value = String(value);
        app.elements.expenseForm.requestSubmit();
        await app.flushPendingRemoteSave();
        await app.mirrorSyncChain;
      },
      { expenseId: id, value: amount }
    );

  // First save reconciles the whole mirror (both expenses are missing from it).
  await edit('e1', 120);
  const firstWrites = await page.evaluate(() => window.__fakeFirebase.writes.filter((write) => write.path.startsWith('expenses/')).map((write) => write.path));
  expect(firstWrites.sort()).toEqual(['expenses/e1', 'expenses/e2']);

  // Later saves write only what changed.
  await page.evaluate(() => {
    window.__fakeFirebase.writes.length = 0;
  });
  await edit('e2', 60);
  const laterWrites = await page.evaluate(() => window.__fakeFirebase.writes.filter((write) => !write.path.startsWith('sessions/')).map((write) => write.path));
  expect(laterWrites).toEqual(['expenses/e2']);
  expect(await page.evaluate(() => window.__fakeFirebase.store['expenses/e2'].amount)).toBe(60);
});

test('a reload shows the synced sessions right away and keeps edits made while reconnecting', async ({ page }) => {
  await openSignedIn(page, {
    store: { 'sessions/sess_1': sessionDoc({ name: 'Synced trip', expenses: [expense('e1', 'Alice', 100, ['Alice', 'Bob'], 'Lunch', 1)] }) }
  });
  await expect(page.locator('#storageModeBadge')).toHaveText('Synced');
  await expect(page.locator('#homeTitle')).toHaveText('Synced trip');

  // This device also has a local (signed-out) session that must not flash up on reload.
  await page.evaluate(() => {
    localStorage.setItem(
      'ganan_sessions',
      JSON.stringify({ version: 1, sessions: [{ id: 'local_1', name: 'Local only', createdAt: 1, updatedAt: 1, data: { people: [], expenses: [] } }] })
    );
  });

  // Reload with sign-in taking a while to be restored.
  await setFakeOptions(page, { authDelayMs: 1500 });
  await page.reload();
  await expect(page.locator('#homeTitle')).toHaveText('Synced trip');
  await expect(page.locator('#storageModeBadge')).toHaveText('Syncing');
  await expect(page.locator('#statExpenses')).toHaveText('1');

  // Add a person before the connection is back.
  await page.evaluate(() => window.__gananApp.addPerson('Carol'));

  await expect(page.locator('#storageModeBadge')).toHaveText('Synced');
  await expect.poll(async () => (await storedSession(page)).data.people).toEqual(['Alice', 'Bob', 'Carol']);
  expect(await page.evaluate(() => window.__gananApp.people)).toEqual(['Alice', 'Bob', 'Carol']);
  // Local-mode sessions were left alone.
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('ganan_sessions')).sessions[0].name)).toBe('Local only');
});

test('logging out clears the on-device copy of synced sessions', async ({ page }) => {
  await openSignedIn(page, { store: { 'sessions/sess_1': sessionDoc() } });
  await expect(page.locator('#storageModeBadge')).toHaveText('Synced');
  expect(await page.evaluate(() => !!localStorage.getItem('ganan_remote_cache'))).toBe(true);

  await page.evaluate(() => window.__gananApp.logout());
  await expect(page.locator('#storageModeBadge')).toHaveText('Local');
  expect(await page.evaluate(() => localStorage.getItem('ganan_remote_cache'))).toBeNull();
});

test('loading sessions does not wait for the profile write to reach the server', async ({ page }) => {
  await openSignedIn(page, { store: { 'sessions/sess_1': sessionDoc({ name: 'Synced trip' }) }, options: { profileWriteHangs: true } });
  await expect(page.locator('#storageModeBadge')).toHaveText('Synced');
  await expect(page.locator('#homeTitle')).toHaveText('Synced trip');
});

test('an empty offline-cache result does not create an extra session', async ({ page }) => {
  await openSignedIn(page, { store: { 'sessions/sess_1': sessionDoc({ name: 'Synced trip' }) }, options: { firstSnapshotEmptyFromCache: true } });
  await expect(page.locator('#homeTitle')).toHaveText('Synced trip');
  const sessionPaths = await page.evaluate(() => Object.keys(window.__fakeFirebase.store).filter((path) => path.startsWith('sessions/')));
  expect(sessionPaths).toEqual(['sessions/sess_1']);
  // Nothing was written to sessions (no default session created, the existing one untouched).
  const sessionWrites = await page.evaluate(() => window.__fakeFirebase.writes.filter((write) => write.path.startsWith('sessions/')).length);
  expect(sessionWrites).toBe(0);
  expect((await storedSession(page)).name).toBe('Synced trip');
});

test('a reorder and a concurrent change on another device are both kept', async ({ page }) => {
  await openSignedIn(page, {
    store: {
      'sessions/sess_1': sessionDoc({
        expenses: [
          expense('e1', 'Alice', 10, ['Alice', 'Bob'], 'Breakfast', 1),
          expense('e2', 'Alice', 20, ['Alice', 'Bob'], 'Lunch', 2),
          expense('e3', 'Alice', 30, ['Alice', 'Bob'], 'Dinner', 3)
        ]
      })
    }
  });
  await expect(page.locator('#storageModeBadge')).toHaveText('Synced');
  const storedIds = async () => (await storedSession(page)).data.expenses.map((item) => item.id);
  const localIds = () => page.evaluate(() => window.__gananApp.expenses.map((item) => item.id));

  // Local reorder pending while a collaborator adds an expense: our order stays, theirs is added on top.
  await page.evaluate(() => {
    window.__gananApp.moveExpenseInDisplayOrder('e1', 0);
    const stored = window.__fakeFirebase.store['sessions/sess_1'];
    window.__fakeFirebase.remoteSet('sessions/sess_1', {
      updatedAt: 2,
      data: { expenses: stored.data.expenses.concat([{ id: 'e4', payer: 'Bob', amount: 5, original: { amount: 5, currency: 'LKR' }, for: ['Bob'], description: 'Snack', createdAt: 4 }]) }
    });
  });
  await expect.poll(storedIds).toEqual(['e2', 'e3', 'e1', 'e4']);
  expect(await localIds()).toEqual(['e2', 'e3', 'e1', 'e4']);

  // A collaborator reorders while we have an unrelated edit pending: their order stays, our edit too.
  await page.evaluate(() => {
    window.__gananApp.addPerson('Carol');
    const stored = window.__fakeFirebase.store['sessions/sess_1'];
    const byId = Object.fromEntries(stored.data.expenses.map((item) => [item.id, item]));
    window.__fakeFirebase.remoteSet('sessions/sess_1', { updatedAt: 3, data: { expenses: ['e4', 'e3', 'e2', 'e1'].map((id) => byId[id]) } });
  });
  await expect.poll(async () => (await storedSession(page)).data.people).toEqual(['Alice', 'Bob', 'Carol']);
  expect(await storedIds()).toEqual(['e4', 'e3', 'e2', 'e1']);
  expect(await localIds()).toEqual(['e4', 'e3', 'e2', 'e1']);
});
