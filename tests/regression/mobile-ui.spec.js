import { devices, expect, test } from '@playwright/test';

test.beforeEach(async ({ page }) => {
  await page.goto('/');
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  await expect(page.locator('#home')).toBeVisible();
});

test('signed-out account page shows login actions but never Log out', async ({ page }) => {
  await page.locator('button[data-page="account"]').click();

  await expect(page.locator('#loginBtn')).toBeVisible();
  await expect(page.locator('#signupBtn')).toBeVisible();
  await expect(page.locator('#logoutBtn')).toBeHidden();
  await expect(page.locator('#uploadLocalSessionsBtn')).toBeHidden();
});

test('new expenses are split between everyone by default and survive a re-render', async ({ page }) => {
  await page.locator('button[data-page="people"]').click();
  for (const name of ['Alice', 'Bob', 'Charlie']) {
    await page.fill('#personInput', name);
    await page.click('#addPersonBtn');
  }

  await page.locator('button[data-page="add-expense"]').click();
  await expect(page.locator('.beneficiary-checkbox:checked')).toHaveCount(3);

  await page.fill('#amountInput', '90');
  await expect(page.locator('#splitPreview')).toContainText('30.00');

  await page.locator('.beneficiary-checkbox[value="Bob"]').setChecked(false);
  await expect(page.locator('#splitPreview')).toContainText('45.00');

  // Simulate a sync update re-rendering the app while the form is being filled.
  await page.evaluate(() => window.__gananApp.render());
  await expect(page.locator('.beneficiary-checkbox[value="Bob"]')).not.toBeChecked();
  await expect(page.locator('.beneficiary-checkbox[value="Alice"]')).toBeChecked();
  await expect(page.locator('#amountInput')).toHaveValue('90');
});

test('re-renders (e.g. sync updates) leave the open payer dropdown alone unless the people change', async ({ page }) => {
  await page.locator('button[data-page="people"]').click();
  for (const name of ['Alice', 'Bob']) {
    await page.fill('#personInput', name);
    await page.click('#addPersonBtn');
  }

  await page.locator('button[data-page="add-expense"]').click();
  await page.selectOption('#payerSelect', 'Bob');
  await page.locator('.beneficiary-checkbox[value="Alice"]').setChecked(false);

  // Rebuilding the <option>s of an open select closes its picker on phones.
  const optionsSurvive = await page.evaluate(() => {
    const app = window.__gananApp;
    const select = app.elements.payerSelect;
    const before = Array.from(select.options);
    const chipsBefore = Array.from(app.elements.beneficiariesContainer.querySelectorAll('.beneficiary-checkbox'));
    app.render();
    app.render();
    const after = Array.from(select.options);
    const chipsAfter = Array.from(app.elements.beneficiariesContainer.querySelectorAll('.beneficiary-checkbox'));
    return before.length === after.length && before.every((option, i) => option === after[i]) && chipsBefore.every((chip, i) => chip === chipsAfter[i]);
  });
  expect(optionsSurvive).toBe(true);
  await expect(page.locator('#payerSelect')).toHaveValue('Bob');
  await expect(page.locator('.beneficiary-checkbox[value="Alice"]')).not.toBeChecked();

  // A new person does rebuild the options, keeping the current choices.
  await page.evaluate(() => window.__gananApp.addPerson('Charlie'));
  await expect(page.locator('#payerSelect option')).toHaveCount(4);
  await expect(page.locator('#payerSelect')).toHaveValue('Bob');
  await expect(page.locator('.beneficiary-checkbox[value="Alice"]')).not.toBeChecked();
  await expect(page.locator('.beneficiary-checkbox[value="Charlie"]')).toBeChecked();
});

test('editing an expense updates the right one even after the list order changes', async ({ page }) => {
  await page.locator('button[data-page="people"]').click();
  for (const name of ['Alice', 'Bob']) {
    await page.fill('#personInput', name);
    await page.click('#addPersonBtn');
  }

  await page.locator('button[data-page="add-expense"]').click();
  for (const [payer, amount, description] of [
    ['Alice', 100, 'Lunch'],
    ['Bob', 50, 'Coffee']
  ]) {
    await page.selectOption('#payerSelect', payer);
    await page.fill('#amountInput', String(amount));
    await page.fill('#descriptionInput', description);
    await page.click('#submitExpenseBtn');
  }

  await page.locator('button[data-page="expenses"]').click();
  await page.locator('.expense-card', { hasText: 'Lunch' }).locator('.btn-edit').click();
  await expect(page.locator('#add-expense')).toBeVisible();
  await expect(page.locator('#descriptionInput')).toHaveValue('Lunch');

  // Another expense arrives (e.g. from a collaborator) while editing.
  await page.evaluate(() => {
    const app = window.__gananApp;
    app.expenses.unshift({
      id: 'exp_remote',
      payer: 'Bob',
      amount: 10,
      original: { amount: 10, currency: 'LKR' },
      for: ['Alice', 'Bob'],
      description: 'Remote',
      createdAt: 1
    });
    app.render();
  });

  await page.fill('#amountInput', '120');
  await page.click('#submitExpenseBtn');

  const expenses = await page.evaluate(() => window.__gananApp.expenses.map((e) => [e.description, e.amount]));
  expect(expenses).toEqual([
    ['Remote', 10],
    ['Lunch', 120],
    ['Coffee', 50]
  ]);
});

test.describe('on a phone', () => {
  const { defaultBrowserType, ...pixel } = devices['Pixel 7'];
  test.use(pixel);

  test('bottom tab bar and More sheet navigate between pages, and Back works', async ({ page }) => {
    await expect(page.locator('#appNav')).toBeVisible();
    await expect(page.locator('#moreSheet [data-page="people"]')).toBeHidden();

    await page.click('#moreBtn');
    await expect(page.locator('#moreSheet [data-page="people"]')).toBeVisible();
    await page.locator('#moreSheet [data-page="people"]').click();

    await expect(page.locator('#people')).toBeVisible();
    await expect(page.locator('#moreSheet [data-page="people"]')).toBeHidden();

    await page.locator('#appNav [data-page="expenses"]').click();
    await expect(page.locator('#expenses')).toBeVisible();

    await page.goBack();
    await expect(page.locator('#people')).toBeVisible();

    const hasHorizontalOverflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
    expect(hasHorizontalOverflow).toBe(false);
  });
});
