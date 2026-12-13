import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { getApps, initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { expect, test, type Page } from '@playwright/test';
import { browseRoot, expectNoHorizontalOverflow, SEED_USER, signedInPage } from './support';

const page = signedInPage();

// Direct emulator access only restores the shared seed if the journey fails
// halfway. As in the other Done/Occurrence journeys, standalone iteration
// falls back to firebase.json's Firestore port.
const firebaseJson = JSON.parse(
  readFileSync(fileURLToPath(new URL('../../firebase.json', import.meta.url)), 'utf8'),
) as { emulators: { firestore: { port: number } } };
process.env.FIRESTORE_EMULATOR_HOST ??= `localhost:${firebaseJson.emulators.firestore.port}`;
const app = getApps()[0] ?? initializeApp({ projectId: 'klartext-b836c' });
const db = getFirestore(app);
const rentDocumentRef = db.doc(`users/${SEED_USER.uid}/documents/doc-mietvertrag`);

const RENT_TEXT = 'Rent is due by the third working day';
let originalActionItemStates: unknown = {};

test.beforeEach(async () => {
  originalActionItemStates = (await rentDocumentRef.get()).data()?.['actionItemStates'] ?? {};
});

test.afterEach(async () => {
  await rentDocumentRef.update({ actionItemStates: originalActionItemStates });
});

function previousMonthlyOccurrenceIso(dayOfMonth: number, now: Date): string {
  const monthStart = new Date(now.getFullYear(), now.getMonth() - 1, 1);
  const year = monthStart.getFullYear();
  const month = monthStart.getMonth() + 1;
  const day = Math.min(dayOfMonth, new Date(year, month, 0).getDate());
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function fullDate(iso: string): string {
  return new Intl.DateTimeFormat('en-GB', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(new Date(`${iso}T00:00:00Z`));
}

async function exerciseSeeAllOccurrenceJourney(
  page: Page,
  options: { checkOverflow?: boolean } = {},
): Promise<void> {
  const overview = page.getByRole('region', { name: 'Needs your attention' });
  await overview.getByRole('button', { name: /See All/ }).click();
  const sheet = page.getByRole('dialog', { name: 'Needs your attention' });
  await expect(sheet).toBeVisible();

  const row = sheet.locator('.sheet-list > li').filter({ hasText: RENT_TEXT }).first();
  await expect(row).toBeVisible();
  const detailToggle = row.getByRole('button', { name: 'Occurrence detail' });
  await expect(detailToggle).toHaveAttribute('aria-expanded', 'false');
  await expect(row.locator('[data-occurrence-row]')).toHaveCount(0);

  await detailToggle.click();
  await expect(detailToggle).toHaveAttribute('aria-expanded', 'true');
  const oldestOccurrence = previousMonthlyOccurrenceIso(3, new Date());
  const oldestLabel = fullDate(oldestOccurrence);
  const markOldest = row.getByRole('button', { name: `Mark ${oldestLabel} done` });
  await expect(markOldest).toBeVisible();

  // Non-oldest unfinished Occurrences are display-only: exactly this one Mark
  // action is visible even though later tracked Occurrences are listed.
  await expect(row.locator('[data-occurrence-row] button', { hasText: 'Mark ' })).toHaveCount(1);
  await markOldest.click();

  const undoOldest = row.getByRole('button', { name: `Undo ${oldestLabel}` });
  await expect(undoOldest).toBeVisible();
  await undoOldest.click();
  await expect(markOldest).toBeVisible();
  await expect(row.locator('[data-occurrence-row]').getByText('Missed', { exact: true }).first()).toBeVisible();

  // Measure while the expanded leading-action row is still on screen; once
  // the sheet closes there is nothing left for this check to prove.
  if (options.checkOverflow) await expectNoHorizontalOverflow(page);

  await sheet.getByRole('button', { name: 'Close' }).click();
  await expect(sheet).toBeHidden();
}

// Journey (issue #191, ADR 0013): on desktop the library card stays an
// aggregate summary; only the See All sheet discloses tracked Occurrences.
test('the Host desktop card summarizes occurrences and See All marks and undoes the oldest one', async () => {
  await page().setViewportSize({ width: 1280, height: 900 });
  await browseRoot(page());

  const overview = page().getByRole('region', { name: 'Needs your attention' });
  const cardRow = overview.locator('.attention-row', { hasText: RENT_TEXT }).first();
  await expect(cardRow).toBeVisible();
  await expect(cardRow.locator('.attention-subline')).toContainText('Monthly by the 3rd working day');
  await expect(cardRow.locator('.attention-when')).toHaveText(/^(Overdue|\d+ missed)$/);
  await expect(overview.locator('[data-occurrence-detail]')).toHaveCount(0);

  await exerciseSeeAllOccurrenceJourney(page());
});

// Journey (issue #191/#182): the phone Count banner is the See All entry —
// there are no card rows — and the same aggregate occurrence journey fits a
// phone-width leading-action row without sideways scrolling.
test('the Host phone Count banner opens See All occurrence detail without horizontal overflow', async () => {
  await page().setViewportSize({ width: 390, height: 844 });
  await browseRoot(page());

  const overview = page().getByRole('region', { name: 'Needs your attention' });
  await expect(overview.locator('.attention-row')).toHaveCount(0);
  const banner = overview.getByRole('button', { name: /See All/ });
  await expect(banner).toContainText(/\d+ items need your attention/);

  await exerciseSeeAllOccurrenceJourney(page(), { checkOverflow: true });
});
