// Runs under `pnpm test:integration` — inside `firebase emulators:exec`.
// Exercises the Library selection best-effort helper against the real
// Firestore/Storage repositories: selected-Document move metadata writes, and
// deletion of PDFs plus Extraction state (issue #194).
import { doc, getDoc, setDoc } from 'firebase/firestore';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FirestoreDocumentRepository } from '../data/document-repository';
import { emulatorHost, type EmulatorHost } from '../data/testing';
import { UploadPipeline } from '../data/upload-pipeline';
import { runBestEffortDocumentOperation } from './selected-documents';

describe('Library selection Document operations (emulator)', () => {
  let host: EmulatorHost;
  let repo: FirestoreDocumentRepository;
  let pipeline: UploadPipeline;
  const created: string[] = [];

  beforeEach(async () => {
    host = await emulatorHost();
    repo = new FirestoreDocumentRepository(host.firestore, host.storage, host.uid);
    pipeline = new UploadPipeline(repo);
  });

  afterEach(async () => {
    for (const id of created) await repo.delete(id).catch(() => undefined);
    created.length = 0;
  });

  async function seedReady(title: string): Promise<string> {
    const record = await repo.create({
      title,
      originalFilename: `${title}.pdf`,
      sizeBytes: 4,
      folderId: null,
    });
    created.push(record.id);
    await repo.uploadBytes(record.id, pdfBlob()).result;
    await repo.setStatus(record.id, 'ready');
    return record.id;
  }

  function metadataRef(documentId: string) {
    return doc(host.firestore, 'users', host.uid, 'documents', documentId);
  }

  function extractionRef(documentId: string) {
    return doc(host.firestore, 'users', host.uid, 'documents', documentId, 'extractions', 'current');
  }

  async function seedExtraction(documentId: string): Promise<void> {
    await setDoc(extractionRef(documentId), {
      documentId,
      schemaVersion: 2,
      promptVersion: 'klartext-extraction-v2',
      model: 'integration-fixture',
      documentType: 'OTHER',
      sourceLanguage: 'de',
      plainEnglishSummary: 'Integration fixture.',
      extractionStatus: 'COMPLETE',
      actionItems: [],
      keyTakeaways: [],
    });
  }

  it('moves every selected Document with per-member metadata writes', async () => {
    const ids = [
      await seedReady('selection-move-one'),
      await seedReady('selection-move-two'),
      await seedReady('selection-move-three'),
    ];

    const outcome = await runBestEffortDocumentOperation(ids, (documentId) =>
      repo.setFolder(documentId, 'integration-target'),
    );

    expect(outcome).toEqual({ succeeded: ids, failed: [], total: 3 });
    const mine = (await repo.list()).filter((document) => ids.includes(document.id));
    expect(mine).toHaveLength(3);
    for (const document of mine) expect(document.folderId).toBe('integration-target');
  });

  it('deletes every selected Document\'s PDF, Extraction, and metadata', async () => {
    const ids = [await seedReady('selection-delete-one'), await seedReady('selection-delete-two')];
    for (const documentId of ids) await seedExtraction(documentId);

    const outcome = await runBestEffortDocumentOperation(ids, (documentId) =>
      pipeline.delete(documentId),
    );

    expect(outcome).toEqual({ succeeded: ids, failed: [], total: 2 });
    for (const documentId of ids) {
      await expect(repo.getBytes(documentId)).rejects.toMatchObject({
        code: 'storage/object-not-found',
      });
      expect((await getDoc(extractionRef(documentId))).exists()).toBe(false);
      expect((await getDoc(metadataRef(documentId))).exists()).toBe(false);
    }
  });
});

function pdfBlob(): Blob {
  return new Blob([new Uint8Array([0x25, 0x50, 0x44, 0x46])], { type: 'application/pdf' });
}
