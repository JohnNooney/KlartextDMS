import { expect, test } from '@playwright/test';
import {
  browseRoot,
  createFolder,
  SEED_USER,
  seededPdf,
  signedInPage,
  tile,
  toast,
  unique,
  uploadViaDialog,
} from './support';

const page = signedInPage();
const pill = () => page().getByTestId('selection-pill');
const batchDialog = () => page().getByRole('dialog', { name: 'Re-analyze documents' });
const strip = () => page().locator('app-batch-progress-strip [role="status"]');

// Journey (issue #193): hand-pick only the Documents visible in the current
// grid, keep the pick through a cancelled confirmation, then run the eligible
// subset as an ordinary Batch re-analysis. The members are uploaded in this
// test so the shared seed's Outdated Extractions remain intact for the other specs.
test('current-grid selection excludes hidden and in-flight members, survives dialog Cancel, and runs a hand-picked batch', async () => {
  const parent = unique('E2E selection parent');
  const child = unique('E2E selection child');
  const nested = unique('E2E nested pick');
  const first = unique('E2E picked one');
  const second = unique('E2E picked two');
  const inflight = unique('E2E in-flight pick');

  await browseRoot(page());
  await createFolder(page(), parent);
  await tile(page(), parent).click();
  await createFolder(page(), child);
  await tile(page(), child).click();
  await uploadViaDialog(page(), [{ name: `${nested}.pdf`, buffer: seededPdf('brief-finanzamt.pdf') }]);
  await expect(tile(page(), nested)).toBeVisible();
  await expect(toast(page(), `"${nested}" is ready`)).toBeVisible();

  // Back in the parent, the nested Document is not part of the current grid.
  await browseRoot(page());
  await tile(page(), parent).click();
  await expect(tile(page(), nested)).toBeHidden();
  await uploadViaDialog(page(), [
    { name: `${first}.pdf`, buffer: seededPdf('brief-finanzamt.pdf') },
    { name: `${second}.pdf`, buffer: seededPdf('versicherungsschein-tk.pdf') },
  ]);
  await expect(toast(page(), `"${first}" is ready`)).toBeVisible();
  await expect(toast(page(), `"${second}" is ready`)).toBeVisible();

  // Hold Document byte reads long enough for the third upload's first analysis
  // to be in flight while the selection confirmation is open.
  const bytesRoute = `**/o/users%2F${SEED_USER.uid}%2Fdocuments%2F*.pdf?*`;
  const holdBytes = async (route: import('@playwright/test').Route) => {
    await new Promise((resolve) => setTimeout(resolve, 5_000));
    await route.fallback();
  };
  await page().route(bytesRoute, holdBytes);
  try {
    await uploadViaDialog(page(), [{ name: `${inflight}.pdf`, buffer: seededPdf('brief-finanzamt.pdf') }]);
    await expect(tile(page(), inflight)).toBeVisible();

    await page().getByRole('button', { name: 'More', exact: true }).click();
    await page().getByRole('menuitem', { name: 'Select documents' }).click();
    await expect(pill()).toContainText('0 selected');
    await pill().getByRole('button', { name: 'Select all in this view' }).click();

    // Three direct ready Documents join; the nested fourth cannot because it is
    // not visible in this grid. The in-flight one joins the pick but is excluded
    // from Batch re-analysis by the shared eligibility rules.
    await expect(pill()).toContainText('3 selected');
    await expect(tile(page(), nested)).toBeHidden();

    await pill().getByRole('button', { name: 'Re-analyze', exact: true }).click();
    const dialog = batchDialog();
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText('3 documents hand-picked in this view.');
    await expect(dialog).toContainText("One selected document can't be re-analyzed");
    await expect(dialog.getByRole('radio')).toHaveCount(0);
    await expect(dialog.getByRole('button', { name: 'Show 2 documents' })).toBeVisible();

    // Cancelling the confirmation is not Cancelling selection mode: the pick survives.
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(dialog).toBeHidden();
    await expect(pill()).toContainText('3 selected');

    await pill().getByRole('button', { name: 'Re-analyze', exact: true }).click();
    await batchDialog().getByRole('button', { name: 'Re-analyze 2 documents' }).click();
    await expect(pill()).toBeHidden();
    await expect(strip()).toContainText('Re-analyzing 1 of 2');
    await expect(toast(page(), 'Re-analyzed 2 documents')).toBeVisible({ timeout: 30_000 });
  } finally {
    await page().unroute(bytesRoute, holdBytes);
  }
});

// Phone presentation (issue #193): the desktop pill is replaced by the compact
// chip, which expands into the bottom sheet carrying helpers and the action.
test('phone selection uses the collapsed chip and expanding bottom sheet', async () => {
  await page().setViewportSize({ width: 390, height: 844 });
  try {
    await page().goto('/folder/versicherungen');
    await expect(tile(page(), 'Haftpflichtversicherung')).toBeVisible();
    await page().getByRole('button', { name: 'More actions for Haftpflichtversicherung', exact: true }).click();
    await page().getByRole('menuitem', { name: 'Select', exact: true }).click();

    await expect(page().getByTestId('selection-pill')).toBeHidden();
    const chip = page().getByTestId('selection-chip');
    await expect(chip).toBeVisible();
    await expect(chip).toContainText('1 selected');
    await expect(chip).toContainText('Cancel');

    await chip.getByRole('button', { name: 'Show selection actions' }).click();
    const sheet = page().getByTestId('selection-sheet');
    await expect(sheet).toBeVisible();
    await expect(sheet.getByRole('button', { name: 'Select all in this view' })).toBeEnabled();
    await expect(sheet.getByRole('button', { name: 'Select outdated' })).toBeEnabled();
    await expect(sheet.getByRole('button', { name: 'Re-analyze' })).toBeEnabled();

    await sheet.getByRole('button', { name: 'Hide selection actions' }).click();
    await expect(sheet).toBeHidden();
    await chip.getByRole('button', { name: 'Cancel' }).click();
    await expect(page().getByTestId('selection-chip')).toBeHidden();
  } finally {
    await page().setViewportSize({ width: 1280, height: 720 });
  }
});
