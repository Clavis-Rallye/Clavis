import { test, expect } from '@playwright/test';
import { addChallengeToRallye, createRallye, createStation, registerNewOrg } from './helpers';

// A creator exports a rallye with one station and one task as one file, a second organization imports it, and the new draft opens with
// its station and its task.

test('a rallye exported from one organization arrives in another as a new draft', async ({
  page,
  browser,
}, testInfo) => {
  // The first organization exports.
  await registerNewOrg(page, 'export');
  const rallyeId = await createRallye(page, 'Export-Rallye');
  await createStation(page, rallyeId, 'Export-Station');
  await addChallengeToRallye(page, rallyeId, 'Export-Aufgabe');

  await page.goto(`/rallyes/${rallyeId}`);
  const downloadPromise = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Exportieren' }).click();
  const download = await downloadPromise;
  // The file carries the name the API sends.
  expect(download.suggestedFilename()).toMatch(/\.zip$/);
  const filePath = testInfo.outputPath(download.suggestedFilename());
  await download.saveAs(filePath);

  // The second organization, a fresh browser session, imports the file.
  const otherContext = await browser.newContext();
  const otherPage = await otherContext.newPage();
  try {
    await registerNewOrg(otherPage, 'import');
    await otherPage.goto('/rallyes');
    await otherPage.getByRole('button', { name: 'Importieren' }).click();
    const dialog = otherPage.getByRole('dialog');
    await otherPage.locator('input[type="file"]').setInputFiles(filePath);

    // The preview says what the file holds: the kind, the title and the numbers.
    await expect(dialog.getByText('Rallye', { exact: true })).toBeVisible();
    await expect(dialog.getByText('Export-Rallye')).toBeVisible();
    const row = (label: string) => dialog.getByText(label, { exact: true }).locator('..');
    await expect(row('Stationen')).toContainText('1');
    await expect(row('Aufgaben')).toContainText('1');

    await dialog.getByRole('button', { name: 'Importieren' }).click();

    // The page of the new content opens and says that it is a draft.
    await expect(otherPage).toHaveURL(/\/rallyes\/[0-9a-f-]+$/);
    await expect(otherPage.getByText('Inhalt importiert. Die Rallye ist ein Entwurf.')).toBeVisible();
    // The first station is open on arrival, so the task is in view.
    await expect(otherPage.getByText('Export-Station').first()).toBeVisible();
    await expect(otherPage.getByText('Export-Aufgabe').first()).toBeVisible();
    // The rallye arrived as a draft.
    await expect(otherPage.getByText('Entwurf', { exact: true }).first()).toBeVisible();
  } finally {
    await otherContext.close();
  }
});

test('a file that is no content file shows its message and the dialog stays open', async ({
  page,
}) => {
  await registerNewOrg(page, 'broken');
  await page.goto('/rallyes');
  await page.getByRole('button', { name: 'Importieren' }).click();
  await page.locator('input[type="file"]').setInputFiles({
    name: 'broken.zip',
    mimeType: 'application/zip',
    buffer: Buffer.from('this is not a zip archive'),
  });

  await expect(page.getByText('Die Datei ist kein ZIP-Archiv.')).toBeVisible();
  // Another file can be picked at once.
  await expect(page.getByRole('dialog')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Datei auswählen' })).toBeEnabled();
});
