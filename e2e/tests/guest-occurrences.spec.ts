import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { getApps, initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { expect, test } from '@playwright/test';
import { guestPanel, SEED_USER, signedInPage } from './support';

const page = signedInPage();

// Direct emulator access only restores the shared seed if the journey fails
// halfway. As in action-item-done.spec.ts, standalone iteration falls back to
// firebase.json's Firestore port.
const firebaseJson = JSON.parse(
  readFileSync(fileURLToPath(new URL('../../firebase.json', import.meta.url)), 'utf8'),
) as { emulators: { firestore: { port: number } } };
process.env.FIRESTORE_EMULATOR_HOST ??= `localhost:${firebaseJson.emulators.firestore.port}`;
const app = getApps()[0] ?? initializeApp({ projectId: 'klartext-b836c' });
const db = getFirestore(app);
const rentDocumentRef = db.doc(`users/${SEED_USER.uid}/documents/doc-mietvertrag`);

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

// Journey (issue #190, ADR 0013): the seeded rent Action Item remains one
// aggregate row. Its Occurrence detail starts collapsed, Mark done names and
// targets the oldest unfinished Occurrence, and that visible Done Occurrence
// then carries its own Undo. The original seed state is restored even if a
// step fails.
test('the Guest expands a recurring item, marks its oldest Occurrence done, and undoes it', async () => {
  const originalActionItemStates = (await rentDocumentRef.get()).data()?.['actionItemStates'] ?? {};
  const oldestOccurrence = previousMonthlyOccurrenceIso(3, new Date());
  const oldestLabel = fullDate(oldestOccurrence);

  try {
    await page().goto('/folder/wohnung/doc/doc-mietvertrag');
    const panel = guestPanel(page());
    const row = panel
      .locator('[data-section="attention"] li')
      .filter({ hasText: 'Rent is due by the third working day' });
    await expect(row).toBeVisible();

    const detailToggle = row.getByRole('button', { name: 'Occurrence detail' });
    await expect(detailToggle).toHaveAttribute('aria-expanded', 'false');
    await expect(row.locator('[data-occurrence-row]')).toHaveCount(0);
    await detailToggle.click();
    await expect(detailToggle).toHaveAttribute('aria-expanded', 'true');

    const markOldest = row.getByRole('button', { name: `Mark ${oldestLabel} done` });
    await expect(markOldest).toBeVisible();
    await expect(row.locator('time', { hasText: oldestLabel })).toBeVisible();
    await markOldest.click();

    const undoOldest = row.getByRole('button', { name: `Undo ${oldestLabel}` });
    await expect(undoOldest).toBeVisible();
    await undoOldest.click();

    // The targeted Undo reopens that Occurrence: it is actionable again as the
    // oldest unfinished Occurrence, while later Occurrences remain display-only.
    await expect(markOldest).toBeVisible();
    await expect(
      row.locator('[data-occurrence-row]').getByText('Missed', { exact: true }).first(),
    ).toBeVisible();
  } finally {
    await rentDocumentRef.update({ actionItemStates: originalActionItemStates });
  }
});
