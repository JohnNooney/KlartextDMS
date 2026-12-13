import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { getApps, initializeApp } from 'firebase-admin/app';
import { FieldValue, getFirestore } from 'firebase-admin/firestore';
import { expect, test } from '@playwright/test';
import { browseRoot, guestPanel, SEED_USER, signedInPage, toast } from './support';

const page = signedInPage();

// Direct emulator access verifies the targeted sparse write and restores the
// shared seed afterwards. As in mobile-attention.spec.ts, standalone
// iteration falls back to firebase.json's Firestore port.
const firebaseJson = JSON.parse(
  readFileSync(fileURLToPath(new URL('../../firebase.json', import.meta.url)), 'utf8'),
) as { emulators: { firestore: { port: number } } };
process.env.FIRESTORE_EMULATOR_HOST ??= `localhost:${firebaseJson.emulators.firestore.port}`;
const app = getApps()[0] ?? initializeApp({ projectId: 'klartext-b836c' });
const db = getFirestore(app);
const userPath = `users/${SEED_USER.uid}`;

const extractionFixtures = JSON.parse(
  readFileSync(
    fileURLToPath(
      new URL('../../packages/bus-contract/src/fixtures/extractions.json', import.meta.url),
    ),
  ).toString('utf8'),
) as Record<
  string,
  { actionItems: { text: string; sourceQuote: string; timing: { kind: string; dayOfMonth?: number } }[] }
>;
const rentItem = extractionFixtures['doc-mietvertrag']!.actionItems.find(
  (item) => item.timing.kind === 'RECURRING',
)!;
const rentItemId = actionItemId(rentItem);
const rentDocumentRef = db.doc(`${userPath}/documents/doc-mietvertrag`);
const taxItem = extractionFixtures['doc-finanzamt']!.actionItems.find((item) =>
  item.text.startsWith('File your 2023 tax return'),
)!;
const taxDocumentRef = db.doc(`${userPath}/documents/doc-finanzamt`);

function hashHex(input: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < input.length; i++) {
    const ch = input.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16).padStart(14, '0');
}

function actionItemId(item: { sourceQuote: string; timing: { kind: string } }): string {
  return `ai_${hashHex(`${item.sourceQuote}\u0000${item.timing.kind}`)}`;
}

function iso(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function previousMonthlyOccurrenceIso(dayOfMonth: number, now: Date): string {
  const monthStart = new Date(now.getFullYear(), now.getMonth() - 1, 1);
  const year = monthStart.getFullYear();
  const month = monthStart.getMonth() + 1;
  const day = Math.min(dayOfMonth, new Date(year, month, 0).getDate());
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function seededRentState() {
  const trackingFrom = previousMonthlyOccurrenceIso(rentItem.timing.dayOfMonth!, new Date());
  return {
    [rentItemId]: {
      trackingFrom,
      scheduleFingerprint: `RECURRING:MONTHLY:dayOfMonth=${rentItem.timing.dayOfMonth}`,
      doneOccurrences: {},
    },
  };
}

async function resetSeededRentState(): Promise<void> {
  await rentDocumentRef.update({ actionItemStates: seededRentState() });
}

async function clearSeededTaxState(): Promise<void> {
  await taxDocumentRef.update({ actionItemStates: FieldValue.delete() });
}

// Journey (issue #144, ADR 0013): "Mark done" hides an Action Item in the
// Host's attention overview — out of the card and its count, into the See
// All sheet's collapsed Done group — with an Undo toast. Every simple mark
// this file makes is un-marked again so the shared seeded state stays clean.
// The tax-office Document is analyzed after load and its Overdue item can
// re-sort the card when it lands, so every mark targets that item by text,
// never "the first row", which can change under the click (#179).
test('the Host hides a Done item and its Undo toast brings it back', async () => {
  await clearSeededTaxState();
  try {
    await browseRoot(page());
    const overview = page().getByRole('region', { name: 'Needs your attention' });
    await expect(overview).toBeVisible();

    // The card shows only its three most urgent rows. The tax item is the
    // oldest Overdue row, so it stays in the card after Undo even once the
    // seeded rent item's monthly Occurrence is also Overdue (issue #188).
    const firstRow = overview.locator('.attention-row', { hasText: taxItem.text });
    const target = (await firstRow.locator('.attention-text').textContent())!.trim();
    await expect(firstRow).toBeVisible();
    await firstRow.getByRole('button', { name: 'Mark done' }).click();

    // Hidden from the card; the toast offers Undo.
    await expect(toast(page(), 'Marked done')).toBeVisible();
    await expect(overview.locator('.attention-row', { hasText: target })).toHaveCount(0);

    await toast(page(), 'Marked done').getByRole('button', { name: 'Undo' }).click();
    await expect(overview.locator('.attention-row', { hasText: target })).toHaveCount(1);
  } finally {
    await clearSeededTaxState();
  }
});

test('the Host’s See All sheet keeps Done items in a collapsed group with un-mark', async () => {
  await clearSeededTaxState();
  try {
    await browseRoot(page());
    const overview = page().getByRole('region', { name: 'Needs your attention' });

    const firstRow = overview.locator('.attention-row', { hasText: taxItem.text });
    const target = (await firstRow.locator('.attention-text').textContent())!.trim();
    await expect(firstRow).toBeVisible();
    await firstRow.getByRole('button', { name: 'Mark done' }).click();
    await expect(toast(page(), 'Marked done')).toBeVisible();
    await expect(overview.locator('.attention-row', { hasText: target })).toHaveCount(0);

    await overview.getByRole('button', { name: 'See All' }).click();
    const sheet = page().getByRole('dialog', { name: 'Needs your attention' });
    // The item is out of the Urgency groups; the Done group sits collapsed at the bottom.
    await expect(sheet.getByRole('button', { name: new RegExp(escapeRegExp(target)) })).toHaveCount(0);
    // The seed already marks one Hausratversicherung item Done (issue #159).
    const doneToggle = sheet.getByRole('button', { name: 'Done (2)' });
    await expect(doneToggle).toHaveAttribute('aria-expanded', 'false');

    await doneToggle.click();
    await expect(doneToggle).toHaveAttribute('aria-expanded', 'true');
    const doneRow = sheet
      .getByRole('listitem')
      .filter({ has: page().getByRole('button', { name: 'Mark not done' }) })
      .filter({ hasText: target });
    await expect(doneRow).toBeVisible();
    await doneRow.getByRole('button', { name: 'Mark not done' }).click();

    // Un-marked: the group shrinks back and the item is in its Urgency group.
    await expect(sheet.getByRole('button', { name: 'Done (1)' })).toBeVisible();
    await expect(
      sheet.getByRole('button', { name: new RegExp(escapeRegExp(target)) }),
    ).toBeVisible();
    await sheet.getByRole('button', { name: 'Close' }).click();
  } finally {
    await clearSeededTaxState();
  }
});

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Journey (issue #188, ADR 0013): the seeded rent Action Item starts last
// month unfinished, so it is genuinely Overdue. Aggregate Mark done must
// target that oldest unfinished Occurrence — because the current horizon
// remains unfinished, the aggregate row stays pending and its due date moves
// forward rather than being hidden prematurely.
test('the Guest marks a monthly item’s oldest unfinished Occurrence done', async () => {
  await resetSeededRentState();
  try {
    await page().goto('/folder/wohnung/doc/doc-mietvertrag');
    const panel = guestPanel(page());
    const attention = panel.locator('[data-section="attention"]');
    const rentRow = attention.locator('li', { hasText: 'Rent is due by the third working day' });
    await expect(rentRow).toBeVisible();
    const chip = rentRow.locator('[data-timing-chip]');
    await expect(chip).toHaveAttribute('data-urgency', 'overdue');
    const beforeLabel = (await chip.textContent())!.trim();

    await rentRow.getByRole('checkbox', { name: 'Mark done' }).click();

    // The write is sparse and targeted: exactly last month's Occurrence is Done.
    const oldest = previousMonthlyOccurrenceIso(rentItem.timing.dayOfMonth!, new Date());
    await expect
      .poll(async () => {
        const snapshot = await rentDocumentRef.get();
        const state = snapshot.data()?.['actionItemStates']?.[rentItemId];
        return Object.keys(state?.doneOccurrences ?? {});
      })
      .toEqual([oldest]);

    // Later tracked Occurrences are still unfinished, so the aggregate row does
    // not disappear; it is now driven by the next oldest Occurrence.
    await expect(rentRow).toBeVisible();
    await expect(chip).not.toHaveText(beforeLabel);
  } finally {
    await resetSeededRentState();
  }
});

// Automatic return (issue #188): this local fixture's only tracked Occurrence
// is tomorrow. Marking it Done completes the aggregate row; when the browser
// clock moves beyond that Occurrence, the next cycle enters the projection
// and the row returns without another user action.
test('a Done monthly item returns automatically in the next cycle', async () => {
  const run = Date.now().toString(36);
  const documentId = `monthly-return-${run}`;
  const tomorrow = new Date();
  tomorrow.setDate(tomorrow.getDate() + 1);
  const occurrence = iso(tomorrow);
  const sourceQuote = `Nebenkosten sind monatlich zu zahlen ${run}`;
  const item = {
    text: 'Pay the test utility charge',
    sourceQuote,
    page: 1,
    timing: {
      kind: 'RECURRING',
      cadence: 'MONTHLY',
      dayOfMonth: tomorrow.getDate(),
      scheduleLabel: 'Monthly utility charge',
    },
  };
  const itemId = actionItemId(item);
  const documentRef = db.doc(`${userPath}/documents/${documentId}`);
  const extractionRef = db.doc(`${userPath}/documents/${documentId}/extractions/current`);
  const batch = db.batch();
  batch.set(documentRef, {
    id: documentId,
    ownerId: SEED_USER.uid,
    title: `Monthly return ${run}`,
    originalFilename: `monthly-return-${run}.pdf`,
    contentType: 'application/pdf',
    sizeBytes: 4,
    storagePath: `${userPath}/documents/${documentId}.pdf`,
    status: 'ready',
    folderId: null,
    extractionFailure: null,
    actionItemStates: {
      [itemId]: {
        trackingFrom: occurrence,
        scheduleFingerprint: `RECURRING:MONTHLY:dayOfMonth=${tomorrow.getDate()}`,
        doneOccurrences: {},
      },
    },
    createdAt: FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp(),
  });
  batch.set(extractionRef, {
    documentId,
    schemaVersion: 2,
    promptVersion: 'klartext-extraction-v2',
    model: 'monthly-occurrence-e2e-fixture',
    documentType: 'OTHER',
    documentTypeLabel: 'Utility letter',
    sourceLanguage: 'de',
    plainEnglishSummary: 'A monthly Occurrence test fixture.',
    extractionStatus: 'COMPLETE',
    actionItems: [item],
    keyTakeaways: [],
    createdAt: FieldValue.serverTimestamp(),
  });
  await batch.commit();

  try {
    await page().clock.install({ time: new Date() });
    await page().goto(`/folder/root/doc/${documentId}`);
    const panel = guestPanel(page());
    const attention = panel.locator('[data-section="attention"]');
    const row = attention.locator('li', { hasText: 'Pay the test utility charge' });
    await expect(row).toBeVisible();

    await row.getByRole('checkbox', { name: 'Mark done' }).click();
    await expect(attention.locator('li', { hasText: 'Pay the test utility charge' })).toHaveCount(0);
    await expect(attention.getByRole('button', { name: 'Done (1)' })).toBeVisible();

    const afterOccurrence = new Date();
    afterOccurrence.setDate(afterOccurrence.getDate() + 2);
    await page().clock.setFixedTime(afterOccurrence);
    await page().goto('/folder/root');
    await page().goto(`/folder/root/doc/${documentId}`);

    await expect(attention.locator('li', { hasText: 'Pay the test utility charge' })).toHaveCount(1);
    await expect(attention.getByRole('button', { name: /Done \(/ })).toHaveCount(0);
  } finally {
    const cleanup = db.batch();
    cleanup.delete(extractionRef);
    cleanup.delete(documentRef);
    await cleanup.commit();
  }
});
