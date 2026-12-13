import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { getApps, initializeApp } from 'firebase-admin/app';
import { FieldValue, getFirestore } from 'firebase-admin/firestore';
import { devices, expect, test, type Locator } from '@playwright/test';
import {
  browseRoot,
  expectInsideViewport,
  expectNoHorizontalOverflow,
  SEED_USER,
  signedInPage,
  toast,
} from './support';

// Journey (issue #182): the phone Count banner opens the only detailed
// attention list. Inside the sheet, leading Mark done / Add reminder actions
// leave enough shrinking room for a long recurring label, long German item
// text, and a deep unbroken Folder path. The fixture is written directly to
// the emulator so the layout stress data stays local to this journey.
const page = signedInPage({ ...devices['iPhone 13'] });

const PROJECT_ID = 'klartext-b836c';
const run = Date.now().toString(36);
const ids = {
  outer: `m182-outer-${run}`,
  middle: `m182-middle-${run}`,
  leaf: `m182-leaf-${run}`,
  document: `m182-document-${run}`,
};
const folderNames = [
  `Mietunterlagen_${run}`,
  `Wohnanlage_Gartenstrasse_Neubau_${run}`,
  `Nebenkostenbelege_Abrechnungszeitraum_${run}`,
];
const documentTitle = `Betriebskostenabrechnung_Wohnanlage_Gartenstrasse_${run}`;
const longActionText =
  'Die Kautionszahlungsverpflichtungsbestätigung ist unverzüglich beim ' +
  'Immobilienverwaltungsgesellschaftsbuchungsstellenverantwortlichen einzureichen, ' +
  'damit die Nebenkostenabrechnungsnachzahlungsfrist nicht versäumt wird.';
const longScheduleLabel = 'Monthly by the 3rd working day until the next rental invoice';

// As in scripts/seed.mjs, standalone Playwright iteration against already
// running emulators gets the suite's Firestore port; emulators:exec already
// provides the variable to its child process.
const firebaseJson = JSON.parse(
  readFileSync(fileURLToPath(new URL('../../firebase.json', import.meta.url)), 'utf8'),
) as { emulators: { firestore: { port: number } } };
process.env.FIRESTORE_EMULATOR_HOST ??= `localhost:${firebaseJson.emulators.firestore.port}`;

const app = getApps()[0] ?? initializeApp({ projectId: PROJECT_ID });
const db = getFirestore(app);
const userPath = `users/${SEED_USER.uid}`;
const folderIds = [ids.outer, ids.middle, ids.leaf];
const folderRefs = folderIds.map((id) => db.doc(`${userPath}/folders/${id}`));
const documentRef = db.doc(`${userPath}/documents/${ids.document}`);
const extractionRef = db.doc(`${userPath}/documents/${ids.document}/extractions/current`);

// `overflow: hidden` ancestors can mask a sideways spill, so the long-content
// assertions measure the row parts themselves rather than only the document.
async function expectContentFits(locator: Locator): Promise<void> {
  const fits = await locator.evaluate((el) => el.scrollWidth <= el.clientWidth + 1);
  expect(fits).toBe(true);
}

test.beforeAll(async () => {
  const batch = db.batch();
  folderRefs.forEach((ref, index) => {
    batch.set(ref, {
      id: folderIds[index],
      name: folderNames[index],
      parentId: index === 0 ? null : folderIds[index - 1],
      status: 'ready',
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });
  });
  batch.set(documentRef, {
    id: ids.document,
    ownerId: SEED_USER.uid,
    title: documentTitle,
    originalFilename: `${documentTitle}.pdf`,
    contentType: 'application/pdf',
    sizeBytes: 4,
    storagePath: `${userPath}/documents/${ids.document}.pdf`,
    status: 'ready',
    folderId: ids.leaf,
    extractionFailure: null,
    createdAt: FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp(),
  });
  batch.set(extractionRef, {
    documentId: ids.document,
    schemaVersion: 2,
    promptVersion: 'klartext-extraction-v2',
    model: 'mobile-attention-layout-fixture',
    documentType: 'OTHER',
    documentTypeLabel: 'Rental statement',
    sourceLanguage: 'de',
    plainEnglishSummary: 'A layout stress fixture for long mobile attention rows.',
    extractionStatus: 'COMPLETE',
    actionItems: [
      {
        text: longActionText,
        sourceQuote: longActionText,
        page: 4,
        timing: {
          kind: 'RECURRING',
          cadence: 'MONTHLY',
          dayOfMonth: 3,
          scheduleLabel: longScheduleLabel,
        },
      },
    ],
    keyTakeaways: [],
    createdAt: FieldValue.serverTimestamp(),
  });
  await batch.commit();
});

test.afterAll(async () => {
  const batch = db.batch();
  batch.delete(extractionRef);
  batch.delete(documentRef);
  for (const ref of [...folderRefs].reverse()) batch.delete(ref);
  await batch.commit();
});

test('long leading-action rows wrap safely and both leading actions work on a phone', async () => {
  await browseRoot(page());

  const overview = page().getByRole('region', { name: 'Needs your attention' });
  const banner = overview.getByRole('button', { name: /See All/ });
  await expect(banner).toBeVisible();
  await expect(banner).toContainText(/\d+ items need your attention/);
  await expect(overview.locator('.attention-row')).toHaveCount(0);

  // Activate near the edge: the whole banner is the See All control.
  await banner.tap({ position: { x: 8, y: 8 } });
  const sheet = page().getByRole('dialog', { name: 'Needs your attention' });
  await expect(sheet).toBeVisible();

  const listItem = sheet.getByRole('listitem').filter({ hasText: 'Kautionszahlungsverpflichtungsbestätigung' });
  await listItem.scrollIntoViewIfNeeded();
  const openRow = listItem.locator('.sheet-row');
  const markDone = listItem.getByRole('button', { name: 'Mark done' });
  const addReminder = listItem.getByRole('button', { name: 'Add reminder' });

  // Leading actions: Mark done first, Add reminder second, content after both.
  const [doneBox, reminderBox, rowBox] = await Promise.all([
    markDone.boundingBox(),
    addReminder.boundingBox(),
    openRow.boundingBox(),
  ]);
  expect(doneBox).not.toBeNull();
  expect(reminderBox).not.toBeNull();
  expect(rowBox).not.toBeNull();
  expect(reminderBox!.x).toBeGreaterThan(doneBox!.x);
  expect(rowBox!.x).toBeGreaterThan(reminderBox!.x);

  const chip = openRow.locator('.sheet-chip');
  await expect(chip).toContainText(longScheduleLabel);
  const chipBox = await chip.boundingBox();
  expect(chipBox).not.toBeNull();
  // One pill line is about 18px high; this 60-character recurring label wraps.
  expect(chipBox!.height).toBeGreaterThan(24);

  const expectedPath = folderNames.join(' / ');
  await expect(openRow.locator('.sheet-doc')).toHaveText(`${documentTitle} · ${expectedPath} · p. 4`);
  await expectContentFits(openRow);
  await expectContentFits(openRow.locator('.sheet-text'));
  await expectContentFits(chip);
  await expectContentFits(openRow.locator('.sheet-doc'));
  await expectInsideViewport(page(), markDone);
  await expectInsideViewport(page(), addReminder);
  await expectInsideViewport(page(), openRow);
  await expectInsideViewport(page(), chip);
  await expectInsideViewport(page(), openRow.locator('.sheet-doc'));
  await expectNoHorizontalOverflow(page());

  // Add reminder remains a sheet-closing leading action.
  await addReminder.tap();
  await expect(sheet).toBeHidden();
  const reminder = page().getByRole('dialog', { name: 'Add reminder' });
  await expect(reminder).toBeVisible();
  await expect(reminder).toContainText('Kautionszahlungsverpflichtungsbestätigung');
  await expect(reminder).toContainText(documentTitle);
  await reminder.getByRole('button', { name: 'Cancel' }).tap();
  await expect(reminder).toBeHidden();

  // Mark done keeps the established Done / Undo flow: the row leaves the
  // pending list, and Undo brings it back without leaving the sheet.
  await banner.tap();
  await expect(sheet).toBeVisible();
  await markDone.tap();
  await expect(toast(page(), 'Marked done')).toBeVisible();
  await expect(listItem).toHaveCount(0);
  await toast(page(), 'Marked done').getByRole('button', { name: 'Undo' }).tap();
  await expect(listItem).toHaveCount(1);
  await expect(sheet).toBeVisible();
});

test('a settled scope with zero pending Action Items renders no phone attention banner', async () => {
  await page().goto('/folder/internet');
  await expect(page().getByRole('heading', { level: 1, name: 'Internet & Mobilfunk' })).toBeVisible();
  // The scope is not empty: its ready Document is visible, yet there is no banner.
  await expect(page().getByRole('button', { name: /Kündigungsbestätigung Mobilfunk/ })).toBeVisible();
  await expect(page().getByRole('region', { name: 'Needs your attention' })).toHaveCount(0);
});
