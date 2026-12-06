import { expect, test } from '@playwright/test';

async function setupMemberRenameScenario(page) {
  await page.evaluate(() => {
    const app = window.__gananApp;

    app.db = {
      collection: () => ({
        doc: () => ({
          set: async () => {}
        })
      })
    };
    app.syncSessionScopedCollections = async () => {};
    app.currentUser = { uid: 'owner', email: 'owner@example.com' };
    app.activeSessionId = 'sess1';
    app.sessions = [
      {
        id: 'sess1',
        ownerId: 'owner',
        memberIds: ['owner', 'u2'],
        memberProfiles: { owner: 'Host', u2: 'Alice' },
        data: {
          people: ['Alice', 'Bob'],
          expenses: [
            {
              id: 'exp1',
              payer: 'Alice',
              amount: 100,
              original: { amount: 100, currency: 'LKR' },
              for: ['Alice', 'Bob'],
              description: 'Test',
              createdAt: Date.now()
            }
          ],
          conversions: [],
          smartSettlement: true,
          collectorPerson: null
        }
      }
    ];
    app.loadActiveSessionData();
  });
}

test.beforeEach(async ({ page }) => {
  await page.goto('/');
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  await expect(page.locator('#home')).toBeVisible();
});

test('renaming a session member to an existing person confirms and merges', async ({ page }) => {
  await setupMemberRenameScenario(page);

  const result = await page.evaluate(async () => {
    const app = window.__gananApp;
    window.prompt = () => 'Bob';
    window.confirm = () => true;
    window.alert = () => {};

    await app.renameSessionMember('u2');

    return {
      people: app.people,
      memberName: app.getActiveSession().memberProfiles.u2,
      payer: app.expenses[0]?.payer,
      beneficiaries: app.expenses[0]?.for || []
    };
  });

  expect(result.people).toEqual(['Bob']);
  expect(result.memberName).toBe('Bob');
  expect(result.payer).toBe('Bob');
  expect(result.beneficiaries).toEqual(['Bob']);
});

test('renaming a session member to existing person keeps data when merge is cancelled', async ({ page }) => {
  await setupMemberRenameScenario(page);

  const result = await page.evaluate(async () => {
    const app = window.__gananApp;
    window.prompt = () => 'Bob';
    window.confirm = () => false;
    window.alert = () => {};

    await app.renameSessionMember('u2');

    return {
      people: app.people,
      memberName: app.getActiveSession().memberProfiles.u2,
      payer: app.expenses[0]?.payer,
      beneficiaries: app.expenses[0]?.for || []
    };
  });

  expect(result.people).toEqual(['Alice', 'Bob']);
  expect(result.memberName).toBe('Alice');
  expect(result.payer).toBe('Alice');
  expect(result.beneficiaries).toEqual(['Alice', 'Bob']);
});

test('renaming a member strips undefined fields before writing to Firestore', async ({ page }) => {
  await setupMemberRenameScenario(page);

  const result = await page.evaluate(async () => {
    const app = window.__gananApp;
    const writes = [];
    const hasUndefined = (value) => {
      if (value === undefined) return true;
      if (Array.isArray(value)) return value.some(hasUndefined);
      if (value && typeof value === 'object') return Object.values(value).some(hasUndefined);
      return false;
    };
    app.db = {
      collection: () => ({
        doc: () => ({
          set: async (payload) => {
            if (hasUndefined(payload)) throw new Error('Unsupported field value: undefined');
            writes.push(payload);
          }
        })
      })
    };
    app.expenses[0].note = undefined;
    window.prompt = () => 'Alicia';
    window.confirm = () => true;

    await app.renameSessionMember('u2');
    return { writes: writes.length, people: app.people, memberName: app.getActiveSession().memberProfiles.u2 };
  });

  expect(result.writes).toBe(1);
  expect(result.people).toEqual(['Alicia', 'Bob']);
  expect(result.memberName).toBe('Alicia');
});

test('renaming an unlinked host lets them pick their existing person', async ({ page }) => {
  await setupMemberRenameScenario(page);

  await page.evaluate(() => {
    const app = window.__gananApp;
    app.getActiveSession().memberProfiles = { u2: 'Alice' };
    window.__renamePromise = app.renameSessionMember('owner');
  });

  await expect(page.locator('#invitePersonModal')).toBeVisible();
  await expect(page.locator('#invitePersonModalTitle')).toHaveText('Which person are you?');
  // Alice is already linked to u2, so only Bob is offered.
  await expect(page.locator('input[name="invitePersonExisting"]')).toHaveCount(1);
  await page.check('input[name="invitePersonExisting"][value="Bob"]');
  await page.click('#invitePersonConfirmBtn');

  const result = await page.evaluate(async () => {
    await window.__renamePromise;
    const app = window.__gananApp;
    return { people: app.people, profiles: app.getActiveSession().memberProfiles };
  });

  expect(result.people).toEqual(['Alice', 'Bob']);
  expect(result.profiles).toEqual({ u2: 'Alice', owner: 'Bob' });
});
