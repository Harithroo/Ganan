import { devices, expect, test } from '@playwright/test';

async function addPeople(page, names) {
  await page.evaluate((list) => list.forEach((name) => window.__gananApp.addPerson(name)), names);
}

async function addExpenses(page, items) {
  await page.evaluate((list) => {
    const app = window.__gananApp;
    list.forEach(([description, amount], index) => {
      app.expenses.push({
        id: `exp_${description}`,
        payer: 'Alice',
        amount,
        original: { amount, currency: 'LKR' },
        for: ['Alice', 'Bob'],
        description,
        createdAt: 1000 + index
      });
    });
    app.render();
  }, items);
}

const listedTitles = (page) => page.locator('#expenseListContainer .expense-card .expense-title').allTextContents();

test.beforeEach(async ({ page }) => {
  await page.goto('/');
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  await expect(page.locator('#home')).toBeVisible();
});

test.describe('reordering expenses', () => {
  test.beforeEach(async ({ page }) => {
    await addPeople(page, ['Alice', 'Bob']);
    await addExpenses(page, [
      ['Breakfast', 10],
      ['Lunch', 20],
      ['Dinner', 30]
    ]);
    await page.evaluate(() => window.showPage('expenses'));
    // Newest first.
    await expect.poll(() => listedTitles(page)).toEqual(['Dinner', 'Lunch', 'Breakfast']);
  });

  test('dragging a card with the mouse moves it, and the order survives a reload', async ({ page }) => {
    const handle = page.locator('#expenseListContainer .expense-card', { hasText: 'Breakfast' }).locator('[data-drag-handle]');
    const target = page.locator('#expenseListContainer .expense-card', { hasText: 'Dinner' });
    const from = await handle.boundingBox();
    const to = await target.boundingBox();

    await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
    await page.mouse.down();
    await page.mouse.move(from.x + from.width / 2, to.y + 5, { steps: 12 });
    await page.mouse.up();

    await expect.poll(() => listedTitles(page)).toEqual(['Breakfast', 'Dinner', 'Lunch']);
    expect(await page.evaluate(() => window.__gananApp.expenses.map((expense) => expense.description))).toEqual(['Lunch', 'Dinner', 'Breakfast']);

    await page.reload();
    await page.evaluate(() => window.showPage('expenses'));
    await expect.poll(() => listedTitles(page)).toEqual(['Breakfast', 'Dinner', 'Lunch']);
  });

  test('arrow keys on the handle move a card, and new expenses still go on top', async ({ page }) => {
    const handle = page.locator('#expenseListContainer .expense-card', { hasText: 'Dinner' }).locator('[data-drag-handle]');
    await handle.focus();
    await page.keyboard.press('ArrowDown');
    await expect.poll(() => listedTitles(page)).toEqual(['Lunch', 'Dinner', 'Breakfast']);
    // Focus stays on the moved card's handle, so it can keep moving.
    await page.keyboard.press('ArrowDown');
    await expect.poll(() => listedTitles(page)).toEqual(['Lunch', 'Breakfast', 'Dinner']);
    await page.keyboard.press('ArrowDown');
    await expect.poll(() => listedTitles(page)).toEqual(['Lunch', 'Breakfast', 'Dinner']);

    await page.evaluate(() => window.showPage('add-expense'));
    await page.selectOption('#payerSelect', 'Bob');
    await page.fill('#amountInput', '5');
    await page.fill('#descriptionInput', 'Snack');
    await page.click('#submitExpenseBtn');
    await page.evaluate(() => window.showPage('expenses'));
    await expect.poll(() => listedTitles(page)).toEqual(['Snack', 'Lunch', 'Breakfast', 'Dinner']);
  });

  test('editing an expense keeps its place', async ({ page }) => {
    await page.locator('#expenseListContainer .expense-card', { hasText: 'Lunch' }).locator('[data-drag-handle]').focus();
    await page.keyboard.press('ArrowUp');
    await expect.poll(() => listedTitles(page)).toEqual(['Lunch', 'Dinner', 'Breakfast']);

    await page.locator('#expenseListContainer .expense-card', { hasText: 'Dinner' }).locator('.btn-edit').click();
    await page.fill('#amountInput', '45');
    await page.click('#submitExpenseBtn');
    await expect.poll(() => listedTitles(page)).toEqual(['Lunch', 'Dinner', 'Breakfast']);
    expect(await page.evaluate(() => window.__gananApp.expenses.find((expense) => expense.description === 'Dinner').amount)).toBe(45);
  });

  test('handles are hidden while searching', async ({ page }) => {
    await expect(page.locator('[data-drag-handle]')).toHaveCount(3);
    await page.evaluate(() => {
      window.__gananApp.expenseSearch = 'lun';
      window.__gananApp.renderExpenseList();
    });
    await expect(page.locator('#expenseListContainer .expense-card')).toHaveCount(1);
    await expect(page.locator('[data-drag-handle]')).toHaveCount(0);
  });
});

test.describe('on a phone', () => {
  const { defaultBrowserType, ...pixel } = devices['Pixel 7'];
  test.use(pixel);

  test('dragging a card by touch reorders it', async ({ page }) => {
    await addPeople(page, ['Alice', 'Bob']);
    await addExpenses(page, [
      ['Breakfast', 10],
      ['Lunch', 20],
      ['Dinner', 30]
    ]);
    await page.evaluate(() => window.showPage('expenses'));
    await expect.poll(() => listedTitles(page)).toEqual(['Dinner', 'Lunch', 'Breakfast']);

    const handle = await page.locator('#expenseListContainer .expense-card', { hasText: 'Dinner' }).locator('[data-drag-handle]').boundingBox();
    const target = await page.locator('#expenseListContainer .expense-card', { hasText: 'Breakfast' }).boundingBox();
    const x = handle.x + handle.width / 2;
    const startY = handle.y + handle.height / 2;
    const endY = target.y + target.height - 5;

    const client = await page.context().newCDPSession(page);
    await client.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y: startY }] });
    for (let i = 1; i <= 12; i += 1) {
      await client.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: startY + ((endY - startY) * i) / 12 }] });
    }
    await client.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });

    await expect.poll(() => listedTitles(page)).toEqual(['Lunch', 'Breakfast', 'Dinner']);
  });

  test('the top-bar session chip opens a switcher', async ({ page }) => {
    await page.evaluate(async () => {
      const app = window.__gananApp;
      app.getActiveSession().name = 'Trip';
      await app.createSession('Office lunch');
      app.render();
    });
    await expect(page.locator('#sessionChipName')).toHaveText('Office lunch');

    await page.click('#sessionChip');
    const menu = page.locator('#sessionMenu');
    await expect(menu).toBeVisible();
    await expect(page.locator('#sessionChip')).toHaveAttribute('aria-expanded', 'true');
    await expect(menu.locator('[data-session-id]')).toHaveText(['Trip', 'Office lunch']);
    await expect(menu.locator('.session-menu-item.active')).toHaveText('Office lunch');
    const box = await menu.boundingBox();
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(page.viewportSize().width);

    await menu.locator('[data-session-id]', { hasText: 'Trip' }).click();
    await expect(menu).toBeHidden();
    await expect(page.locator('#sessionChipName')).toHaveText('Trip');
    await expect(page.locator('#homeTitle')).toHaveText('Trip');
    // The switch is remembered.
    await page.reload();
    await expect(page.locator('#sessionChipName')).toHaveText('Trip');

    // Escape and a tap outside both close it.
    await page.click('#sessionChip');
    await expect(menu).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(menu).toBeHidden();
    await page.click('#sessionChip');
    await page.locator('#home').click({ position: { x: 10, y: 200 } });
    await expect(menu).toBeHidden();

    // "Manage sessions" goes to the Sessions page.
    await page.click('#sessionChip');
    await menu.locator('[data-session-action="manage"]').click();
    await expect(page.locator('#sessions')).toBeVisible();
    await expect(menu).toBeHidden();
  });
});
