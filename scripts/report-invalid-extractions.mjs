#!/usr/bin/env node
/**
 * Report recorded INVALID_EXTRACTION failures across every user's Documents.
 *
 * This is a manual, on-demand admin report: it exits 0 whether records are
 * found or not, so a recurrence never reads as an operational failure. Query
 * or credential errors still exit non-zero.
 *
 * Production credentials use Application Default Credentials — either:
 *   GOOGLE_APPLICATION_CREDENTIALS=/path/to/service-account.json node scripts/report-invalid-extractions.mjs
 * or, after `gcloud auth application-default login`:
 *   node scripts/report-invalid-extractions.mjs
 *
 * Emulator smoke test (the Admin SDK follows FIRESTORE_EMULATOR_HOST):
 *   firebase emulators:exec --only firestore "node scripts/report-invalid-extractions.mjs"
 * or set FIRESTORE_EMULATOR_HOST explicitly before the node command.
 */
import { initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';

const PROJECT_ID = 'klartext-b836c';

const asSingleLineJson = (value) => JSON.stringify(value ?? '');

const asIsoTimestamp = (value) => {
  if (!value) return 'unknown';
  if (typeof value.toDate === 'function') return value.toDate().toISOString();
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'string') return value;
  return asSingleLineJson(value);
};

// Document metadata lives at users/{uid}/documents/{documentId}; the owner is
// deliberately read from the path rather than copied mutable record data.
const ownerFromPath = (path) => {
  const match = /^users\/([^/]+)\/documents\/[^/]+$/.exec(path);
  return match?.[1] ?? 'unknown';
};

try {
  const app = initializeApp({ projectId: PROJECT_ID });
  const db = getFirestore(app);
  const snapshot = await db
    .collectionGroup('documents')
    .where('extractionFailure.code', '==', 'INVALID_EXTRACTION')
    .get();

  // Firestore does not guarantee collection-group order; sort paths so repeat
  // reports diff cleanly.
  const records = snapshot.docs.sort((a, b) => a.ref.path.localeCompare(b.ref.path));

  for (const record of records) {
    const failure = record.get('extractionFailure') ?? {};
    const documentId = record.ref.id;
    const owner = ownerFromPath(record.ref.path);
    const code = failure.code ?? 'INVALID_EXTRACTION';
    const failedAt = asIsoTimestamp(failure.failedAt);
    const message = asSingleLineJson(failure.message);
    console.log(
      `document=${documentId} owner=${owner} code=${code} failedAt=${failedAt} message=${message}`,
    );
  }

  if (records.length === 0) {
    console.log('No INVALID_EXTRACTION failures found. Total: 0');
  } else {
    console.log(`Total INVALID_EXTRACTION failures: ${records.length}`);
  }
} catch (error) {
  console.error('INVALID_EXTRACTION report failed:', error);
  process.exitCode = 1;
}
