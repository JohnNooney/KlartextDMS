import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { getApps, initializeApp } from 'firebase-admin/app';
import { FieldValue, getFirestore } from 'firebase-admin/firestore';
import { getStorage } from 'firebase-admin/storage';
import { expect, test } from '@playwright/test';
import {
  expectInsideViewport,
  seededPdf,
  SEED_USER,
  signedInPage,
  tile,
  toast,
} from './support';

// Journey (issue #194): hand-picked Documents move and delete together. The
// fixture is local to every test and removed in `finally`, including its PDFs,
// Extraction records, metadata, and Folders.
const page = signedInPage();
const pill = () => page().getByTestId('selection-pill');

const PROJECT_ID = 'klartext-b836c';
const STORAGE_BUCKET = 'klartext-b836c.firebasestorage.app';

// Standalone Playwright iteration against already-running emulators gets the
// same ports as scripts/seed.mjs; emulators:exec already provides both.
const firebaseJson = JSON.parse(
  readFileSync(fileURLToPath(new URL('../../firebase.json', import.meta.url)), 'utf8'),
) as { emulators: { firestore: { port: number }; storage: { port: number } } };
process.env.FIRESTORE_EMULATOR_HOST ??= `localhost:${firebaseJson.emulators.firestore.port}`;
process.env.FIREBASE_STORAGE_EMULATOR_HOST ??= `localhost:${firebaseJson.emulators.storage.port}`;

const app =
  getApps().find((candidate) => candidate.name === 'e2e-selection-move-delete') ??
  initializeApp(
    { projectId: PROJECT_ID, storageBucket: STORAGE_BUCKET },
    'e2e-selection-move-delete',
  );
const db = getFirestore(app);
const bucket = getStorage(app).bucket();
const userPath = `users/${SEED_USER.uid}`;

interface FixtureFolder {
  id: string;
  name: string;
}

interface FixtureDocument {
  id: string;
  title: string;
  storagePath: string;
}

interface SelectionFixture {
  home: FixtureFolder;
  target: FixtureFolder;
  documents: FixtureDocument[];
}

function plannedFixture(kind: string, count: number): SelectionFixture {
  const run = `${kind}-${Date.now().toString(36)}`;
  return {
    home: { id: `m194-home-${run}`, name: `M194 home ${run}` },
    target: { id: `m194-target-${run}`, name: `M194 target ${run}` },
    documents: Array.from({ length: count }, (_, index) => {
      const id = `m194-doc-${index}-${run}`;
      return {
        id,
        title: `M194 ${kind} ${index + 1} ${run}`,
        storagePath: `${userPath}/documents/${id}.pdf`,
      };
    }),
  };
}

const folderRef = (id: string) => db.doc(`${userPath}/folders/${id}`);
const documentRef = (id: string) => db.doc(`${userPath}/documents/${id}`);
const extractionRef = (id: string) =>
  db.doc(`${userPath}/documents/${id}/extractions/current`);

async function writeFixture(fixture: SelectionFixture): Promise<void> {
  const bytes = seededPdf('brief-finanzamt.pdf');
  await Promise.all(
    fixture.documents.map((document) =>
      bucket.file(document.storagePath).save(bytes, { contentType: 'application/pdf' }),
    ),
  );

  const batch = db.batch();
  for (const folder of [fixture.home, fixture.target]) {
    batch.set(folderRef(folder.id), {
      id: folder.id,
      name: folder.name,
      parentId: null,
      status: 'ready',
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });
  }
  for (const document of fixture.documents) {
    batch.set(documentRef(document.id), {
      id: document.id,
      ownerId: SEED_USER.uid,
      title: document.title,
      originalFilename: `${document.title}.pdf`,
      contentType: 'application/pdf',
      sizeBytes: bytes.length,
      storagePath: document.storagePath,
      status: 'ready',
      folderId: fixture.home.id,
      extractionFailure: null,
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });
    batch.set(extractionRef(document.id), {
      documentId: document.id,
      schemaVersion: 2,
      promptVersion: 'klartext-extraction-v2',
      model: 'e2e-selection-move-delete-fixture',
      documentType: 'OTHER',
      documentTypeLabel: 'Letter',
      sourceLanguage: 'de',
      plainEnglishSummary: 'A selection move/delete fixture.',
      extractionStatus: 'COMPLETE',
      actionItems: [],
      keyTakeaways: [],
      createdAt: FieldValue.serverTimestamp(),
    });
  }
  await batch.commit();
}

async function cleanupFixture(fixture: SelectionFixture): Promise<void> {
  const batch = db.batch();
  for (const document of fixture.documents) {
    batch.delete(extractionRef(document.id));
    batch.delete(documentRef(document.id));
  }
  batch.delete(folderRef(fixture.home.id));
  batch.delete(folderRef(fixture.target.id));
  await batch.commit().catch(() => undefined);
  await Promise.all(
    fixture.documents.map((document) =>
      bucket.file(document.storagePath).delete().catch(() => undefined),
    ),
  );
}

async function openFixtureFolder(fixture: SelectionFixture): Promise<void> {
  await page().goto(`/folder/${fixture.home.id}`);
  await expect(page().locator('.library-toolbar')).toBeVisible();
  for (const document of fixture.documents) await expect(tile(page(), document.title)).toBeVisible();
}

async function selectEveryVisibleDocument(): Promise<void> {
  await page().getByRole('button', { name: 'More', exact: true }).click();
  await page().getByRole('menuitem', { name: 'Select documents' }).click();
  await pill().getByRole('button', { name: 'Select all in this view' }).click();
}

test('moves several selected Documents with the picker as the only confirmation', async () => {
  const fixture = plannedFixture('move', 2);
  try {
    await writeFixture(fixture);
    await openFixtureFolder(fixture);
    await selectEveryVisibleDocument();
    await expect(pill()).toContainText('2 selected');

    await pill().getByRole('button', { name: 'Move', exact: true }).click();
    const dialog = page().getByRole('dialog', { name: 'Move “2 documents”' });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole('option', { name: fixture.home.name })).toBeDisabled();
    await dialog.getByRole('option', { name: fixture.target.name }).click();
    await dialog.getByRole('button', { name: 'Move 2 documents' }).click();

    await expect(toast(page(), 'Moved 2 documents')).toBeVisible();
    await expect(pill()).toBeHidden();
    for (const document of fixture.documents) await expect(tile(page(), document.title)).toBeHidden();

    await page().goto(`/folder/${fixture.target.id}`);
    for (const document of fixture.documents) await expect(tile(page(), document.title)).toBeVisible();
  } finally {
    await cleanupFixture(fixture);
  }
});

test('deletes several selected Documents through one collective confirmation', async () => {
  const fixture = plannedFixture('delete', 3);
  try {
    await writeFixture(fixture);
    await openFixtureFolder(fixture);
    await selectEveryVisibleDocument();
    await expect(pill()).toContainText('3 selected');

    await pill().getByRole('button', { name: 'Delete', exact: true }).click();
    const dialog = page().getByRole('alertdialog', { name: 'Delete 3 documents' });
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText('Delete 3 documents');
    await expect(dialog).toContainText('permanently deletes the PDFs and Extractions');
    await dialog.locator('summary').click();
    for (const document of fixture.documents) {
      await expect(dialog.locator('li', { hasText: document.title })).toBeVisible();
    }

    // Cancel is not a commit: the same hand-picked set is still there.
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(dialog).toBeHidden();
    await expect(pill()).toContainText('3 selected');

    await pill().getByRole('button', { name: 'Delete', exact: true }).click();
    await page()
      .getByRole('alertdialog', { name: 'Delete 3 documents' })
      .getByRole('button', { name: 'Delete 3 documents' })
      .click();

    await expect(toast(page(), 'Deleted 3 documents')).toBeVisible();
    await expect(pill()).toBeHidden();
    for (const document of fixture.documents) await expect(tile(page(), document.title)).toBeHidden();
  } finally {
    await cleanupFixture(fixture);
  }
});

test('reports one aggregate outcome when one selected Move member fails', async () => {
  const fixture = plannedFixture('partial-move', 3);
  try {
    await writeFixture(fixture);
    await openFixtureFolder(fixture);
    await selectEveryVisibleDocument();
    await pill().getByRole('button', { name: 'Move', exact: true }).click();
    const dialog = page().getByRole('dialog', { name: 'Move “3 documents”' });
    await expect(dialog).toBeVisible();

    // Simulate a transient/missing-member failure after the confirmation has
    // captured its snapshot: the other members must still move best-effort.
    await documentRef(fixture.documents[1]!.id).delete();
    await dialog.getByRole('option', { name: fixture.target.name }).click();
    await dialog.getByRole('button', { name: 'Move 3 documents' }).click();

    const outcome = toast(page(), 'Move partially completed');
    await expect(outcome).toBeVisible();
    await expect(outcome).toContainText('2 documents succeeded; 1 document needs retry.');
    await expect(outcome.getByRole('button', { name: 'Retry failed' })).toBeVisible();
    await expect(pill()).toBeHidden();

    await page().goto(`/folder/${fixture.target.id}`);
    await expect(tile(page(), fixture.documents[0]!.title)).toBeVisible();
    await expect(tile(page(), fixture.documents[1]!.title)).toBeHidden();
    await expect(tile(page(), fixture.documents[2]!.title)).toBeVisible();
  } finally {
    await cleanupFixture(fixture);
  }
});

test('phone selection sheet presents Move and Delete alongside Re-analyze', async () => {
  await page().setViewportSize({ width: 390, height: 844 });
  try {
    await page().goto('/folder/versicherungen');
    await expect(tile(page(), 'Haftpflichtversicherung')).toBeVisible();
    await page()
      .getByRole('button', { name: 'More actions for Haftpflichtversicherung', exact: true })
      .click();
    await page().getByRole('menuitem', { name: 'Select', exact: true }).click();
    await page().getByTestId('selection-chip').getByRole('button', { name: 'Show selection actions' }).click();

    const sheet = page().getByTestId('selection-sheet');
    await expect(sheet).toBeVisible();
    await expect(sheet.getByRole('button', { name: 'Move', exact: true })).toBeEnabled();
    await expect(sheet.getByRole('button', { name: 'Delete', exact: true })).toBeEnabled();
    await expect(sheet.getByRole('button', { name: 'Re-analyze', exact: true })).toBeEnabled();
    await expectInsideViewport(page(), sheet);
  } finally {
    await page().keyboard.press('Escape').catch(() => undefined);
    await page().setViewportSize({ width: 1280, height: 720 });
  }
});
