import { test, expect, type Page } from '@playwright/test';
import { registerNewOrg, createRallye, createStation, addChallengeToRallye } from './helpers';

/** The rallye page shows its published state: the chip, the switch, no publish button. */
async function expectPublished(page: Page): Promise<void> {
  // The switch label has the same text as the chip, so look inside the chip.
  await expect(
    page.locator('.MuiChip-root').getByText('Veröffentlicht', { exact: true }),
  ).toBeVisible();
  await expect(page.getByRole('switch', { name: 'Veröffentlicht' })).toBeChecked();
  await expect(page.getByRole('button', { name: 'Speichern und veröffentlichen' })).toHaveCount(0);
}

test.describe('publish at the foot of the rallye page (creator+)', () => {
  test('a rallye is published right after the trip to create a task', async ({ page }) => {
    const org = await registerNewOrg(page, 'footpub');
    const ts = Date.now().toString(36);
    const rallyeId = await createRallye(page, `Foot-${ts}`);
    await createStation(page, rallyeId, `Foot-Stat-${ts}`);
    const taskTitle = `Foot-Task-${ts}`;
    await addChallengeToRallye(page, rallyeId, taskTitle);

    // Stay on the page that the trip returned to. The row of a task has its number first.
    await expect(page.getByText(`1. ${taskTitle}`, { exact: true })).toBeVisible();

    const published = page.waitForResponse(
      (r) =>
        r.request().method() === 'PUT' &&
        new URL(r.url()).pathname === `/api/orgs/${org.slug}/rallyes/${rallyeId}`,
    );
    await page.getByRole('button', { name: 'Speichern und veröffentlichen' }).click();
    const resp = await published;
    expect(resp.status(), `publish PUT failed: ${await resp.text()}`).toBe(200);
    expect(await resp.json()).toMatchObject({ is_published: true });
    await expectPublished(page);

    // After a reload the state comes from the server.
    await page.reload();
    await expectPublished(page);
  });
});
