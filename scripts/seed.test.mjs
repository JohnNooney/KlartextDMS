import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore } from 'firebase-admin/firestore';
import { getStorage } from 'firebase-admin/storage';

const PROJECT_ID = 'klartext-b836c';
const STORAGE_BUCKET = 'klartext-b836c.firebasestorage.app';
const USER_ID = 'seed-test-user';

const app = initializeApp({ projectId: PROJECT_ID, storageBucket: STORAGE_BUCKET });
const auth = getAuth(app);
const db = getFirestore(app);
const bucket = getStorage(app).bucket();

function runSeed() {
  const seedPath = fileURLToPath(new URL('./seed.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [seedPath], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr || result.stdout);
}

test('re-running the seed restores the exact seeded emulator state', async () => {
  runSeed();

  const finanzamtExtraction = db.doc(
    `users/${USER_ID}/documents/doc-finanzamt/extractions/current`,
  );
  const versicherungsscheinExtraction = db.doc(
    `users/${USER_ID}/documents/doc-versicherungsschein/extractions/current`,
  );
  const extraDocument = db.doc(`users/${USER_ID}/documents/e2e-leftover`);
  const extraFile = bucket.file(`users/${USER_ID}/documents/e2e-leftover.pdf`);

  await finanzamtExtraction.set({ documentId: 'doc-finanzamt', schemaVersion: 2 });
  await versicherungsscheinExtraction.set({ documentId: 'doc-versicherungsschein', schemaVersion: 99 });
  await extraDocument.set({ id: 'e2e-leftover', ownerId: USER_ID });
  await extraFile.save(Buffer.from('%PDF-1.4\nleftover\n'), { contentType: 'application/pdf' });
  try {
    await auth.getUser('e2e-leftover-user');
  } catch {
    await auth.createUser({ uid: 'e2e-leftover-user', email: 'e2e-leftover@test.com' });
  }

  runSeed();

  assert.equal((await finanzamtExtraction.get()).exists, false);
  const restored = (await versicherungsscheinExtraction.get()).data();
  assert.equal(restored?.documentId, 'doc-versicherungsschein');
  assert.equal(restored?.schemaVersion, 1);
  assert.equal((await extraDocument.get()).exists, false);
  assert.equal((await extraFile.exists())[0], false);
  const [mietvertragBytes] = await bucket.file(`users/${USER_ID}/documents/doc-mietvertrag.pdf`).download();
  assert.deepEqual(mietvertragBytes, readFileSync(new URL('./fixtures/mietvertrag-2024.pdf', import.meta.url)));
  await assert.rejects(auth.getUser('e2e-leftover-user'));

  assert.deepEqual((await auth.listUsers()).users.map((user) => user.uid), [USER_ID]);
  assert.equal((await db.collection(`users/${USER_ID}/folders`).get()).size, 6);
  assert.equal((await db.collection(`users/${USER_ID}/documents`).get()).size, 7);
  assert.equal((await bucket.getFiles())[0].length, 7);
});
