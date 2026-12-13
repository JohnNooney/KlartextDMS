import type { ExtractionRecord } from '@klartext/bus-contract';
import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import type { ComponentFixture } from '@angular/core/testing';
import { describe, expect, it, vi } from 'vitest';
import type { DocumentRecord, DocumentStatus } from '../data/document';
import type { FolderRecord } from '../data/folder';
import { buildFolderTree, type FolderTree } from '../data/folder-tree';
import {
  BatchReanalysis,
  type BatchCandidates,
  type BatchProgress,
  type BatchSelectionEligibility,
} from '../bus/batch-reanalysis';
import { ExtractionFlow } from '../bus/extraction-flow';
import { DOCUMENT_REPOSITORY } from '../data/providers';
import { OpenDocument } from '../open-document';
import { PDF_ENGINE } from '../reader/pdf-engine';
import { Reminders } from '../reminders/reminders';
import { Library } from './library';
import { LibraryStore } from './library.store';
import { menuOverflowingViewport } from '../menu-viewport.spec-support';
import { sheetPointer } from '../sheet.spec-support';

function record(status: DocumentStatus, overrides: Partial<DocumentRecord> = {}): DocumentRecord {
  return {
    id: 'doc-1',
    ownerId: 'owner',
    title: 'Mietvertrag 2024',
    originalFilename: 'mietvertrag-2024.pdf',
    contentType: 'application/pdf',
    sizeBytes: 1234,
    storagePath: 'users/owner/documents/doc-1.pdf',
    status,
    folderId: null,
    createdAt: { seconds: 1_700_000_000, nanoseconds: 0 },
    updatedAt: { seconds: 1_700_000_000, nanoseconds: 0 },
    ...overrides,
  };
}

function folder(id: string, name: string, parentId: string | null): FolderRecord {
  return {
    id,
    name,
    parentId,
    status: 'ready',
    createdAt: { seconds: 1_700_000_000, nanoseconds: 0 },
    updatedAt: { seconds: 1_700_000_000, nanoseconds: 0 },
  };
}

class FakeStore {
  readonly documents = signal<DocumentRecord[] | null>([]);
  readonly folders = signal<FolderRecord[]>([]);
  readonly visible = signal<DocumentRecord[] | null>([]);
  readonly deepDocumentCount = signal(0);
  readonly visibleFolders = signal<never[]>([]);
  readonly failedFolderDeletes = signal<ReadonlySet<string>>(new Set());
  readonly tree = signal<FolderTree>({ folders: [], documents: [] });
  folderNode = vi.fn(() => undefined);
  nameTaken = vi.fn(() => false);
  moveBlockedIds = vi.fn(() => new Set<string>());
  dropItem = vi.fn(async () => {});
  createFolder = vi.fn(async () => true);
  renameFolder = vi.fn(async () => true);
  moveFolder = vi.fn(async () => true);
  deleteFolder = vi.fn(async () => {});
  retryFolderDelete = vi.fn(async () => {});
  readonly progress = signal<ReadonlyMap<string, number>>(new Map());
  readonly failedDeletes = signal<ReadonlySet<string>>(new Set());
  readonly extractionJobs = signal<ReadonlyMap<string, 'queued' | 'running' | 'failed'>>(new Map());
  readonly extractionsByDocId = signal<ReadonlyMap<string, ExtractionRecord>>(new Map());
  readonly extractionsLoaded = signal(true);
  readonly openDoc = signal<DocumentRecord | null>(null);
  folderById = vi.fn(
    (id: string | null): FolderRecord | undefined =>
      this.folders().find((f) => f.id === id),
  );
  ancestryOf = vi.fn(() => []);
  uploadFiles = vi.fn();
  cancelUpload = vi.fn();
  canRetryUpload = vi.fn(() => false);
  retryUpload = vi.fn();
  retryWithFile = vi.fn();
  removeFailed = vi.fn(async () => {});
  rename = vi.fn(async () => {});
  move = vi.fn(async () => {});
  moveDocuments = vi.fn(async () => ({ succeeded: [], failed: [], total: 0 }));
  download = vi.fn(async () => {});
  confirmDelete = vi.fn(async () => {});
  deleteDocuments = vi.fn(async () => ({ succeeded: [], failed: [], total: 0 }));
  retryDelete = vi.fn(async () => {});
  open = vi.fn();
  openAt = vi.fn();
  close = vi.fn();
}

class FakeOpenDocument {
  readonly docId = signal<string | null>(null);
  readonly folderId = signal<string | null>(null);
  readonly insightsLaneHidden = signal(false);
  readonly query = signal<string | null>(null);
  readonly searchScope = signal<'folder' | 'all'>('folder');
  readonly deepLink = signal<{ documentId: string; page: number | null; item: string | null } | null>(null);
  landDeepLink = vi.fn();
  deepLinkMissed = vi.fn();
  open = vi.fn();
  openFolder = vi.fn();
  close = vi.fn();
  toggleInsightsLane = vi.fn();
  search = vi.fn((q: string) => {
    this.query.set(q.trim() || null);
  });
  setSearchScope = vi.fn((scope: 'folder' | 'all') => {
    this.searchScope.set(scope);
  });
}

const fakePdfEngine = {
  load: vi.fn(async () => ({
    numPages: 1,
    page: async () => ({ width: 100, height: 100, render: async () => {} }),
    destroy: () => {},
  })),
};

const fakeRepository = { getBytes: vi.fn(async () => new ArrayBuffer(4)) };

class FakeBatch {
  readonly progress = signal<BatchProgress>({ running: false, done: 0, total: 0 });
  readonly finishing = signal(false);
  readonly scoped = signal<BatchCandidates | null>({ outdated: [], failed: [], all: [] });
  candidates = vi.fn((_scope: string | null) => this.scoped);
  selectionEligibility = vi.fn(
    (documentIds: readonly string[]): BatchSelectionEligibility => ({
      eligible: documentIds.map((id) => record('ready', { id, title: id })),
      excluded: [],
    }),
  );
  start = vi.fn(() => true);
  startSelected = vi.fn(() => true);
  cancel = vi.fn();
}

async function setup() {
  const store = new FakeStore();
  const openDocument = new FakeOpenDocument();
  const flow = { retryRequested: vi.fn(() => true), setActionItemDone: vi.fn(async () => {}) };
  const reminders = { draft: signal(null), open: vi.fn(), close: vi.fn() };
  const batch = new FakeBatch();
  Object.assign(URL, {
    createObjectURL: vi.fn(() => 'blob:fake'),
    revokeObjectURL: vi.fn(),
  });
  await TestBed.configureTestingModule({
    imports: [Library],
    providers: [
      { provide: OpenDocument, useValue: openDocument },
      { provide: PDF_ENGINE, useValue: fakePdfEngine },
      { provide: DOCUMENT_REPOSITORY, useValue: fakeRepository },
    ],
  })
    .overrideComponent(Library, {
      set: {
        providers: [
          { provide: LibraryStore, useValue: store },
          { provide: ExtractionFlow, useValue: flow },
          { provide: Reminders, useValue: reminders },
          { provide: BatchReanalysis, useValue: batch },
        ],
      },
    })
    .compileComponents();
  const fixture = TestBed.createComponent(Library);
  fixture.detectChanges();
  return {
    fixture,
    store,
    openDocument,
    flow,
    reminders,
    batch,
    el: fixture.nativeElement as HTMLElement,
  };
}

function dropFiles(el: Element, files: File[]): void {
  const event = new Event('drop', { bubbles: true, cancelable: true });
  Object.assign(event, { dataTransfer: { files } });
  el.dispatchEvent(event);
}

function tileAction(
  fixture: ComponentFixture<Library>,
  tile: Element,
  label: string,
): void {
  (tile.querySelector('.tile-more') as HTMLButtonElement).click();
  fixture.detectChanges();
  const item = [...tile.querySelectorAll<HTMLButtonElement>('.menu-item')].find((b) =>
    b.textContent!.includes(label),
  )!;
  item.click();
  fixture.detectChanges();
}

describe('Library', () => {
  it('shows the empty library state with an upload affordance and drop hint', async () => {
    const { el } = await setup();
    expect(el.textContent).toContain('No documents yet');
    expect(el.textContent).toContain('Upload your first document');
    expect(el.textContent).toContain('drop');
    expect(el.querySelector('.grid')).toBeNull();
  });

  it('shows a spinner until the first snapshot lands', async () => {
    const { fixture, store, el } = await setup();
    store.documents.set(null);
    store.visible.set(null);
    fixture.detectChanges();
    expect(el.querySelector('[role="status"]')).toBeTruthy();
    expect(el.textContent).not.toContain('No documents yet');
  });

  it('renders a tile per Document', async () => {
    const { fixture, store, el } = await setup();
    const docs = [record('ready'), record('failed', { id: 'doc-2', title: 'Scan' })];
    store.documents.set(docs);
    store.visible.set(docs);
    store.deepDocumentCount.set(2);
    fixture.detectChanges();
    expect(el.querySelectorAll('app-document-tile')).toHaveLength(2);
    expect(el.querySelector('.meta-line')?.textContent).toContain('2 documents');
  });

  // The meta-line's count is the scope's deep count (issue #64): Documents
  // nested inside the listed Folders count, not just the direct ones.
  it('the meta-line counts Documents nested inside Folders too', async () => {
    const { fixture, store, el } = await setup();
    store.visible.set([record('ready')]);
    store.deepDocumentCount.set(4);
    fixture.detectChanges();
    expect(el.querySelector('.meta-line')?.textContent).toContain('4 documents');
  });

  it('opens the upload dialog; picking files uploads and closes it', async () => {
    const { fixture, store, el } = await setup();
    const upload = [...el.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent!.includes('Upload'),
    )!;
    upload.click();
    fixture.detectChanges();
    expect(el.querySelector('app-upload-dialog')).toBeTruthy();

    const file = new File([new Uint8Array(4)], 'a.pdf', { type: 'application/pdf' });
    dropFiles(el.querySelector('.drop-zone')!, [file]);
    fixture.detectChanges();

    expect(store.uploadFiles).toHaveBeenCalledWith([file], null);
    expect(el.querySelector('app-upload-dialog')).toBeNull();
  });

  it('files dropped on the grid upload into the library', async () => {
    const { fixture, store, el } = await setup();
    const docs = [record('ready')];
    store.documents.set(docs);
    store.visible.set(docs);
    fixture.detectChanges();
    const file = new File([new Uint8Array(4)], 'a.pdf', { type: 'application/pdf' });

    dropFiles(el.querySelector('.library-drop')!, [file]);
    expect(store.uploadFiles).toHaveBeenCalledWith([file]);
  });

  it('⋮ → Rename opens the dialog; saving renames via the store', async () => {
    const { fixture, store, el } = await setup();
    const docs = [record('ready')];
    store.documents.set(docs);
    store.visible.set(docs);
    fixture.detectChanges();
    tileAction(fixture, el.querySelector('app-document-tile')!, 'Rename');

    const input = el.querySelector<HTMLInputElement>('[data-testid="rename-input"]')!;
    expect(input.value).toBe('Mietvertrag 2024');
    input.value = 'New name';
    input.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    (el.querySelector('app-rename-dialog .btn-primary') as HTMLButtonElement).click();
    fixture.detectChanges();

    expect(store.rename).toHaveBeenCalledWith('doc-1', 'New name');
    expect(el.querySelector('app-rename-dialog')).toBeNull();
  });

  it('⋮ → Delete confirms with the decided copy, then tears down via the store', async () => {
    const { fixture, store, el } = await setup();
    const docs = [record('ready')];
    store.documents.set(docs);
    store.visible.set(docs);
    fixture.detectChanges();
    tileAction(fixture, el.querySelector('app-document-tile')!, 'Delete');

    expect(el.querySelector('app-delete-dialog')?.textContent).toContain(
      'Delete Mietvertrag 2024? This permanently removes the PDF and its plain-English summary.',
    );

    (el.querySelector('app-delete-dialog .btn-danger') as HTMLButtonElement).click();
    fixture.detectChanges();
    expect(store.confirmDelete).toHaveBeenCalledWith('doc-1');
    expect(el.querySelector('app-delete-dialog')).toBeNull();
  });

  it('⋮ → Move to… opens the tree picker and moves via the store', async () => {
    const { fixture, store, el } = await setup();
    const docs = [record('ready')];
    store.documents.set(docs);
    store.visible.set(docs);
    fixture.detectChanges();
    tileAction(fixture, el.querySelector('app-document-tile')!, 'Move to…');

    expect(el.querySelector('app-move-dialog [data-testid="folder-picker"]')?.textContent).toContain(
      'Documents',
    );

    (el.querySelector('app-move-dialog .btn-primary') as HTMLButtonElement).click();
    expect(store.move).toHaveBeenCalledWith('doc-1', null);
  });

  it('routes tile actions to the store and drop-to-retry to retryWithFile', async () => {
    const { fixture, store, el } = await setup();
    const docs = [
      record('failed', { id: 'doc-2', title: 'Scan' }),
      record('uploading', { id: 'doc-3', title: 'Incoming' }),
    ];
    store.documents.set(docs);
    store.visible.set(docs);
    fixture.detectChanges();

    const tiles = el.querySelectorAll('app-document-tile');
    tileAction(fixture, tiles[0]!, 'Remove');
    expect(store.removeFailed).toHaveBeenCalledWith('doc-2');

    const file = new File([new Uint8Array(4)], 'x.pdf', { type: 'application/pdf' });
    dropFiles(tiles[0]!, [file]);
    expect(store.retryWithFile).toHaveBeenCalledWith('doc-2', file);

    tileAction(fixture, tiles[1]!, 'Cancel upload');
    expect(store.cancelUpload).toHaveBeenCalledWith('doc-3');
  });

  it('an open Document swaps to the reader with a way back', async () => {
    const { fixture, store, openDocument, el } = await setup();
    const doc = record('ready');
    store.documents.set([doc]);
    store.visible.set([doc]);
    store.openDoc.set(doc);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

    expect(el.querySelector('app-reader .reader')).toBeTruthy();
    expect(el.querySelector('.title-doc')?.textContent).toContain('Mietvertrag 2024');
    expect(el.querySelector('app-pdf-viewer')).toBeTruthy();
    expect(el.querySelector('.grid')).toBeNull();

    (el.querySelector('.back-btn') as HTMLButtonElement).click();
    expect(openDocument.close).toHaveBeenCalledWith(null);
  });

  it('makes room for the floating insights lane only while it shows', async () => {
    const { fixture, openDocument, el } = await setup();
    expect(el.classList.contains('reading')).toBe(false);
    expect(el.classList.contains('lane-open')).toBe(false);

    openDocument.docId.set('ready');
    fixture.detectChanges();
    expect(el.classList.contains('reading')).toBe(true);
    expect(el.classList.contains('lane-open')).toBe(true);

    openDocument.insightsLaneHidden.set(true);
    fixture.detectChanges();
    expect(el.classList.contains('reading')).toBe(true);
    expect(el.classList.contains('lane-open')).toBe(false);
  });

  it('clicking a ready tile opens the Document', async () => {
    const { fixture, store, el } = await setup();
    const docs = [record('ready')];
    store.documents.set(docs);
    store.visible.set(docs);
    fixture.detectChanges();
    (el.querySelector('app-document-tile') as HTMLElement).click();
    expect(store.open).toHaveBeenCalledWith('doc-1');
  });

  // The extraction chip wiring (issue #32): the store's job state and stored
  // ids reach the tiles, and ⋮ Retry analysis routes to the flow's retry.

  it('renders the store job state as the tile chip and routes Retry analysis to the flow', async () => {
    const { fixture, store, flow, el } = await setup();
    const docs = [record('ready')];
    store.documents.set(docs);
    store.visible.set(docs);
    store.extractionJobs.set(new Map([['doc-1', 'failed']]));
    fixture.detectChanges();

    const tile = el.querySelector('app-document-tile')!;
    expect(tile.textContent).toContain("Couldn't analyze");

    tileAction(fixture, tile, 'Retry analysis');
    expect(flow.retryRequested).toHaveBeenCalledWith('doc-1');
  });

  it('renders no failure chip for a Document with a stored Extraction and a failed job', async () => {
    const { fixture, store, el } = await setup();
    const docs = [record('ready')];
    store.documents.set(docs);
    store.visible.set(docs);
    store.extractionJobs.set(new Map([['doc-1', 'failed']]));
    store.extractionsByDocId.set(new Map([['doc-1', {} as ExtractionRecord]]));
    fixture.detectChanges();

    const tile = el.querySelector('app-document-tile')!;
    expect(tile.textContent).not.toContain("Couldn't analyze");
    expect(tile.querySelector('.tile-chip')).toBeNull();
  });

  // Mobile push nav (issue #55): inside a Folder the toolbar offers ‹ parent —
  // the sidebar tree that desktop navigates with is hidden there.

  it('inside a nested Folder the back button names its parent and taps up to it', async () => {
    const { fixture, store, openDocument, el } = await setup();
    store.folders.set([
      folder('vertraege', 'Verträge', null),
      folder('wohnung', 'Wohnung', 'vertraege'),
    ]);
    openDocument.folderId.set('wohnung');
    fixture.detectChanges();

    const back = el.querySelector<HTMLButtonElement>('.back-btn')!;
    expect(back).toBeTruthy();
    expect(back.textContent).toContain('Verträge');
    expect(back.getAttribute('aria-label')).toContain('Verträge');

    back.click();
    expect(openDocument.openFolder).toHaveBeenCalledWith('vertraege');
  });

  it('inside a top-level Folder the back button goes up to Documents', async () => {
    const { fixture, store, openDocument, el } = await setup();
    store.folders.set([folder('vertraege', 'Verträge', null)]);
    openDocument.folderId.set('vertraege');
    fixture.detectChanges();

    const back = el.querySelector<HTMLButtonElement>('.back-btn')!;
    expect(back.textContent).toContain('Documents');

    back.click();
    expect(openDocument.openFolder).toHaveBeenCalledWith(null);
  });

  it('at root there is no back affordance', async () => {
    const { el } = await setup();
    expect(el.querySelector('.back-btn')).toBeNull();
  });

  it('shows no back affordance until the browsed Folder resolves', async () => {
    const { fixture, store, openDocument, el } = await setup();
    openDocument.folderId.set('late-folder');
    fixture.detectChanges();

    // folderById still returns undefined — offering ‹ Documents here would
    // skip a level once the real parent lands.
    expect(el.querySelector('.back-btn')).toBeNull();

    store.folders.set([folder('late-folder', 'Late', null)]);
    fixture.detectChanges();
    expect(el.querySelector('.back-btn')).toBeTruthy();
  });

  // The + affordance's add menu (issue #59): on phone widths the toolbar's two
  // creation verbs collapse into a single + that opens a menu — the standalone
  // New folder pill is desktop-only now.

  it('+ opens a menu offering Upload document and New folder', async () => {
    const { fixture, el } = await setup();
    (el.querySelector('.btn-add') as HTMLButtonElement).click();
    fixture.detectChanges();

    const items = [...el.querySelectorAll<HTMLElement>('.library-toolbar [role="menuitem"]')].map((i) =>
      i.textContent!.trim(),
    );
    expect(items).toEqual(['Upload document', 'New folder']);
  });

  it('add menu → Upload document opens the upload dialog and closes the menu', async () => {
    const { fixture, el } = await setup();
    (el.querySelector('.btn-add') as HTMLButtonElement).click();
    fixture.detectChanges();

    const item = [...el.querySelectorAll<HTMLElement>('.library-toolbar [role="menuitem"]')].find((i) =>
      i.textContent!.includes('Upload document'),
    )!;
    item.click();
    fixture.detectChanges();

    expect(el.querySelector('app-upload-dialog')).toBeTruthy();
    expect(el.querySelector('.library-toolbar [role="menu"]')).toBeNull();
  });

  it('add menu → New folder opens the folder-name dialog and closes the menu', async () => {
    const { fixture, el } = await setup();
    (el.querySelector('.btn-add') as HTMLButtonElement).click();
    fixture.detectChanges();

    const item = [...el.querySelectorAll<HTMLElement>('.library-toolbar [role="menuitem"]')].find((i) =>
      i.textContent!.includes('New folder'),
    )!;
    item.click();
    fixture.detectChanges();

    const dialog = el.querySelector('app-folder-name-dialog');
    expect(dialog?.textContent).toContain('New folder');
    expect(el.querySelector('.library-toolbar [role="menu"]')).toBeNull();
  });

  it('Escape and the shield dismiss the add menu without acting', async () => {
    const { fixture, el } = await setup();
    (el.querySelector('.btn-add') as HTMLButtonElement).click();
    fixture.detectChanges();
    expect(el.querySelector('.library-toolbar [role="menu"]')).toBeTruthy();

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    fixture.detectChanges();
    expect(el.querySelector('.library-toolbar [role="menu"]')).toBeNull();
    expect(el.querySelector('app-upload-dialog')).toBeNull();

    (el.querySelector('.btn-add') as HTMLButtonElement).click();
    fixture.detectChanges();
    (el.querySelector('.menu-shield') as HTMLButtonElement).click();
    fixture.detectChanges();
    expect(el.querySelector('.library-toolbar [role="menu"]')).toBeNull();
  });

  it('flips the add menu up when it would run off the visual viewport (issue #149)', async () => {
    const rectSpy = menuOverflowingViewport();
    try {
      const { fixture, el } = await setup();
      (el.querySelector('.btn-add') as HTMLButtonElement).click();
      fixture.detectChanges();
      const menu = el.querySelector('.library-toolbar [role="menu"]') as HTMLElement;
      expect(menu.classList.contains('is-up')).toBe(true);
    } finally {
      rectSpy.mockRestore();
    }
  });

  // Issue #159: Batch re-analysis — the ⋯ entry, the meta-line nudge, the
  // dialog and the progress strip.
  describe('Batch re-analysis', () => {
    const outdated = (n: number) =>
      Array.from({ length: n }, (_, i) => record('ready', { id: `old-${i}`, title: `Old ${i}` }));

    async function browsing(outdatedCount = 0) {
      const h = await setup();
      const docs = [record('ready'), ...outdated(outdatedCount)];
      h.store.documents.set(docs);
      h.store.visible.set(docs);
      h.store.deepDocumentCount.set(docs.length);
      h.batch.scoped.set({ outdated: docs.slice(1), failed: [], all: docs });
      h.fixture.detectChanges();
      return h;
    }

    const moreItem = (el: HTMLElement) =>
      el.querySelector<HTMLButtonElement>('.more-wrap [role="menuitem"]');

    function openMore(h: Awaited<ReturnType<typeof setup>>): HTMLButtonElement {
      h.el.querySelector<HTMLButtonElement>('.btn-more')!.click();
      h.fixture.detectChanges();
      return moreItem(h.el)!;
    }

    it('⋯ offers "Re-analyze documents", which opens the dialog over the browsed scope', async () => {
      const h = await browsing(2);
      h.openDocument.folderId.set('f-1');
      h.fixture.detectChanges();
      const item = openMore(h);
      expect(item.textContent!.trim()).toBe('Re-analyze documents');
      expect(item.disabled).toBe(false);

      item.click();
      h.fixture.detectChanges();

      expect(h.batch.candidates).toHaveBeenLastCalledWith('f-1');
      expect(h.el.querySelector('app-batch-reanalysis-dialog')).toBeTruthy();
      expect(moreItem(h.el)).toBeNull();
    });

    it('⋯ item is disabled and reads "Re-analyzing documents" while a batch runs', async () => {
      const h = await browsing(2);
      h.batch.progress.set({ running: true, done: 1, total: 3 });
      h.fixture.detectChanges();
      const item = openMore(h);
      expect(item.textContent!.trim()).toBe('Re-analyzing documents');
      expect(item.disabled).toBe(true);
    });

    it('Escape dismisses the ⋯ menu', async () => {
      const h = await browsing();
      openMore(h);
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
      h.fixture.detectChanges();
      expect(moreItem(h.el)).toBeNull();
    });

    it('the meta line nudges when the scope has Outdated Extractions — desktop and phone copy', async () => {
      const h = await browsing(22);
      const text = (id: string) =>
        h.el.querySelector(`[data-testid="${id}"]`)!.textContent!.replace(/\s+/g, ' ').trim();
      expect(text('nudge-wide')).toBe('· 22 use an earlier analysis format — Re-analyze');
      expect(text('nudge-narrow')).toBe('· Re-analyze 22 outdated');
      expect(h.el.querySelector('.meta-line')!.textContent).toContain('23 documents');

      h.el.querySelector<HTMLButtonElement>('[data-testid="nudge-narrow"] button')!.click();
      h.fixture.detectChanges();
      const dialog = h.el.querySelector('app-batch-reanalysis-dialog')!;
      expect(dialog.querySelector<HTMLInputElement>('[data-criterion="outdated"] input')!.checked).toBe(true);
    });

    it('a single Outdated Extraction reads "uses"', async () => {
      const h = await browsing(1);
      expect(h.el.querySelector('[data-testid="nudge-wide"]')!.textContent).toContain(
        '1 uses an earlier analysis format',
      );
    });

    it('no nudge without Outdated Extractions, or while a batch runs', async () => {
      const none = await browsing(0);
      expect(none.el.querySelector('.nudge')).toBeNull();
      TestBed.resetTestingModule();

      const running = await browsing(3);
      running.batch.progress.set({ running: true, done: 0, total: 3 });
      running.fixture.detectChanges();
      expect(running.el.querySelector('.nudge')).toBeNull();
    });

    it('starting from the dialog runs the batch over the scope and closes it', async () => {
      const h = await browsing(2);
      h.openDocument.folderId.set('f-1');
      h.fixture.detectChanges();
      h.el.querySelector<HTMLButtonElement>('[data-testid="nudge-wide"] button')!.click();
      h.fixture.detectChanges();

      h.el.querySelector<HTMLButtonElement>('app-batch-reanalysis-dialog .btn-primary')!.click();
      h.fixture.detectChanges();

      expect(h.batch.start).toHaveBeenCalledWith('f-1', 'outdated');
      expect(h.el.querySelector('app-batch-reanalysis-dialog')).toBeNull();
    });

    it('shows the progress strip below the toolbar; Cancel cancels the batch', async () => {
      const h = await browsing(2);
      expect(h.el.querySelector('.strip')).toBeNull();
      h.batch.progress.set({ running: true, done: 2, total: 14 });
      h.fixture.detectChanges();

      const strip = h.el.querySelector('.strip')!;
      expect(strip.textContent!.replace(/\s+/g, ' ').trim()).toBe('Re-analyzing 3 of 14 ·Cancel');
      strip.querySelector<HTMLButtonElement>('.strip-cancel')!.click();
      expect(h.batch.cancel).toHaveBeenCalled();
    });

    it('never shows the strip in the reader', async () => {
      const h = await browsing(2);
      h.batch.progress.set({ running: true, done: 0, total: 2 });
      h.store.openDoc.set(record('ready'));
      h.openDocument.docId.set('doc-1');
      h.fixture.detectChanges();
      expect(h.el.querySelector('app-reader')).toBeTruthy();
      expect(h.el.querySelector('.strip')).toBeNull();
    });
  });

  // Issue #193: explicit Library selection mode and hand-picked Batch re-analysis.
  describe('Library selection mode', () => {
    const docs3 = () => [
      record('ready', { id: 'd-a', title: 'Alpha' }),
      record('ready', { id: 'd-b', title: 'Beta' }),
      record('ready', { id: 'd-c', title: 'Gamma' }),
    ];

    const treeWith = (...records: FolderRecord[]): FolderTree => buildFolderTree(records, []);

    async function browsing(docs: DocumentRecord[]) {
      const h = await setup();
      h.store.documents.set(docs);
      h.store.visible.set(docs);
      h.store.deepDocumentCount.set(docs.length);
      h.fixture.detectChanges();
      return h;
    }

    function menuItem(h: Awaited<ReturnType<typeof setup>>, label: string): HTMLButtonElement {
      return [...h.el.querySelectorAll<HTMLButtonElement>('.more-wrap [role="menuitem"]')].find((b) =>
        b.textContent!.includes(label),
      )!;
    }

    function enterFromToolbar(h: Awaited<ReturnType<typeof setup>>): void {
      h.el.querySelector<HTMLButtonElement>('.btn-more')!.click();
      h.fixture.detectChanges();
      menuItem(h, 'Select documents').click();
      h.fixture.detectChanges();
    }

    const tileAt = (h: Awaited<ReturnType<typeof setup>>, index: number) =>
      h.el.querySelectorAll<HTMLElement>('app-document-tile')[index]!;
    const pill = (h: Awaited<ReturnType<typeof setup>>) =>
      h.el.querySelector<HTMLElement>('[data-testid="selection-pill"]');

    function selectAll(h: Awaited<ReturnType<typeof setup>>): void {
      [...pill(h)!.querySelectorAll<HTMLButtonElement>('.selection-helpers button')]
        .find((b) => b.textContent!.includes('Select all in this view'))!
        .click();
      h.fixture.detectChanges();
    }

    function pillAction(h: Awaited<ReturnType<typeof setup>>, label: string): HTMLButtonElement {
      return [...pill(h)!.querySelectorAll<HTMLButtonElement>('button')].find(
        (b) => b.textContent!.trim() === label,
      )!;
    }

    it('⋯ → Select documents enters the mode; tile clicks toggle instead of opening and ⋯/drag are suspended', async () => {
      const h = await browsing(docs3());
      enterFromToolbar(h);

      expect(pill(h)?.textContent).toContain('0 selected');
      const tile = tileAt(h, 0);
      expect(tile.getAttribute('draggable')).toBeNull();
      expect(tile.querySelector('.tile-more')).toBeNull();
      expect(tile.querySelector('.tile-select')).toBeTruthy();

      tile.click();
      h.fixture.detectChanges();
      expect(h.store.open).not.toHaveBeenCalled();
      expect(pill(h)?.textContent).toContain('1 selected');
      expect(tile.getAttribute('aria-pressed')).toBe('true');

      tile.click();
      h.fixture.detectChanges();
      expect(pill(h)?.textContent).toContain('0 selected');
      expect(tile.getAttribute('aria-pressed')).toBe('false');
    });

    it('selection mode suspends drop-to-upload on the grid', async () => {
      const h = await browsing(docs3());
      enterFromToolbar(h);
      const file = new File([new Uint8Array(4)], 'a.pdf', { type: 'application/pdf' });
      dropFiles(h.el.querySelector('.library-drop')!, [file]);
      expect(h.store.uploadFiles).not.toHaveBeenCalled();
    });

    it('the toolbar entry is disabled with no selectable current-grid Documents or active search results', async () => {
      const h = await browsing([]);
      h.el.querySelector<HTMLButtonElement>('.btn-more')!.click();
      h.fixture.detectChanges();
      expect(menuItem(h, 'Select documents').disabled).toBe(true);

      h.store.visible.set(docs3());
      h.openDocument.query.set('alp');
      h.fixture.detectChanges();
      expect(menuItem(h, 'Select documents').disabled).toBe(true);
    });

    it('a Document tile ⋯ → Select enters the mode with that Document pre-picked', async () => {
      const h = await browsing(docs3());
      const tile = tileAt(h, 1);
      tileAction(h.fixture, tile, 'Select');

      expect(pill(h)?.textContent).toContain('1 selected');
      expect(tile.getAttribute('aria-pressed')).toBe('true');
      expect(tile.textContent).toContain('Beta');
    });

    it('Cancel exits and clears; the next tile click opens the Document again', async () => {
      const h = await browsing(docs3());
      enterFromToolbar(h);
      tileAt(h, 0).click();
      h.fixture.detectChanges();

      pill(h)!.querySelector<HTMLButtonElement>('.selection-cancel')!.click();
      h.fixture.detectChanges();

      expect(pill(h)).toBeNull();
      tileAt(h, 0).click();
      expect(h.store.open).toHaveBeenCalledWith('d-a');
    });

    it('Escape exits the mode', async () => {
      const h = await browsing(docs3());
      enterFromToolbar(h);
      expect(pill(h)).toBeTruthy();

      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
      h.fixture.detectChanges();
      expect(pill(h)).toBeNull();
    });

    it('Folder navigation exits and clears the transient pick', async () => {
      const h = await browsing(docs3());
      enterFromToolbar(h);
      tileAt(h, 0).click();
      h.fixture.detectChanges();
      expect(pill(h)?.textContent).toContain('1 selected');

      h.openDocument.folderId.set('folder-1');
      h.fixture.detectChanges();
      expect(pill(h)).toBeNull();
    });

    it('opening a Document exits and clears the transient pick', async () => {
      const h = await browsing(docs3());
      enterFromToolbar(h);
      tileAt(h, 0).click();
      h.fixture.detectChanges();

      h.openDocument.docId.set('d-a');
      h.fixture.detectChanges();
      expect(pill(h)).toBeNull();
    });

    it('typing a search exits and clears the transient pick', async () => {
      const h = await browsing(docs3());
      enterFromToolbar(h);
      tileAt(h, 0).click();
      h.fixture.detectChanges();

      const input = h.el.querySelector<HTMLInputElement>('.search-input')!;
      input.value = 'alp';
      input.dispatchEvent(new Event('input'));
      h.fixture.detectChanges();
      expect(pill(h)).toBeNull();
    });

    it('live updates prune disappeared or non-ready members and never add them back silently', async () => {
      const docs = docs3();
      const h = await browsing(docs);
      enterFromToolbar(h);
      tileAt(h, 0).click();
      h.fixture.detectChanges();
      expect(pill(h)?.textContent).toContain('1 selected');

      h.store.visible.set([{ ...docs[0]!, status: 'uploading' }, docs[1]!, docs[2]!]);
      h.fixture.detectChanges();
      expect(pill(h)?.textContent).toContain('0 selected');

      h.store.visible.set(docs);
      h.fixture.detectChanges();
      expect(pill(h)?.textContent).toContain('0 selected');
    });

    it('Select all in this view joins only ready Documents, never uploading or failed tiles', async () => {
      const docs = [
        ...docs3(),
        record('uploading', { id: 'd-uploading', title: 'Uploading' }),
        record('failed', { id: 'd-failed', title: 'Failed' }),
      ];
      const h = await browsing(docs);
      enterFromToolbar(h);
      [...pill(h)!.querySelectorAll<HTMLButtonElement>('.selection-helpers button')]
        .find((b) => b.textContent!.includes('Select all in this view'))!
        .click();
      h.fixture.detectChanges();

      expect(pill(h)?.textContent).toContain('3 selected');
      expect(tileAt(h, 3).getAttribute('aria-pressed')).toBeNull();
      expect(tileAt(h, 4).getAttribute('aria-pressed')).toBeNull();
    });

    it('Select all in this view and Select outdated replace the pick', async () => {
      const docs = docs3();
      const h = await browsing(docs);
      h.batch.scoped.set({ outdated: [docs[1]!, docs[2]!], failed: [], all: docs });
      h.fixture.detectChanges();
      enterFromToolbar(h);

      tileAt(h, 0).click();
      h.fixture.detectChanges();
      expect(pill(h)?.textContent).toContain('1 selected');

      const helpers = [...pill(h)!.querySelectorAll<HTMLButtonElement>('.selection-helpers button')];
      helpers.find((b) => b.textContent!.includes('Select all in this view'))!.click();
      h.fixture.detectChanges();
      expect(pill(h)?.textContent).toContain('3 selected');

      [...pill(h)!.querySelectorAll<HTMLButtonElement>('.selection-helpers button')]
        .find((b) => b.textContent!.includes('Select outdated'))!
        .click();
      h.fixture.detectChanges();
      expect(pill(h)?.textContent).toContain('2 selected');
      expect(tileAt(h, 0).getAttribute('aria-pressed')).toBe('false');
      expect(tileAt(h, 1).getAttribute('aria-pressed')).toBe('true');
      expect(tileAt(h, 2).getAttribute('aria-pressed')).toBe('true');
    });

    it('empty or unavailable helpers are disabled', async () => {
      const docs = docs3();
      const h = await browsing(docs);
      h.batch.scoped.set({ outdated: [], failed: [], all: docs });
      h.fixture.detectChanges();
      enterFromToolbar(h);

      const helpers = () => [...pill(h)!.querySelectorAll<HTMLButtonElement>('.selection-helpers button')];
      expect(helpers().find((b) => b.textContent!.includes('Select all in this view'))!.disabled).toBe(false);
      expect(helpers().find((b) => b.textContent!.includes('Select outdated'))!.disabled).toBe(true);

      h.store.visible.set([]);
      h.fixture.detectChanges();
      expect(helpers().find((b) => b.textContent!.includes('Select all in this view'))!.disabled).toBe(true);
    });

    it('the desktop count opens the picked-set popover with per-item remove and Clear', async () => {
      const h = await browsing(docs3());
      enterFromToolbar(h);
      [...pill(h)!.querySelectorAll<HTMLButtonElement>('.selection-helpers button')]
        .find((b) => b.textContent!.includes('Select all in this view'))!
        .click();
      h.fixture.detectChanges();

      pill(h)!.querySelector<HTMLButtonElement>('.selection-count')!.click();
      h.fixture.detectChanges();
      const popover = h.el.querySelector<HTMLElement>('[data-testid="selection-popover"]')!;
      expect(popover).toBeTruthy();
      expect(popover.querySelectorAll('li')).toHaveLength(3);

      popover.querySelector<HTMLButtonElement>('[aria-label="Remove Alpha"]')!.click();
      h.fixture.detectChanges();
      expect(pill(h)?.textContent).toContain('2 selected');
      expect(h.el.querySelector('[aria-label="Remove Alpha"]')).toBeNull();

      [...h.el.querySelectorAll<HTMLButtonElement>('[data-testid="selection-popover"] button')]
        .find((b) => b.textContent!.trim() === 'Clear')!
        .click();
      h.fixture.detectChanges();
      expect(pill(h)?.textContent).toContain('0 selected');
    });

    it('the phone chip expands into a sheet carrying the helpers and Re-analyze action', async () => {
      const h = await browsing(docs3());
      enterFromToolbar(h);
      tileAt(h, 0).click();
      h.fixture.detectChanges();

      const chip = h.el.querySelector<HTMLElement>('[data-testid="selection-chip"]')!;
      expect(chip.textContent).toContain('1 selected');
      expect(chip.textContent).toContain('Cancel');
      expect(chip.querySelector('.selection-chip-chev')).toBeTruthy();
      chip.querySelector<HTMLButtonElement>('.selection-chip-count')!.click();
      h.fixture.detectChanges();

      const sheet = h.el.querySelector<HTMLElement>('[data-testid="selection-sheet"]')!;
      expect(sheet.textContent).toContain('Select all in this view');
      expect(sheet.textContent).toContain('Select outdated');
      const actions = [...sheet.querySelectorAll<HTMLButtonElement>('.selection-sheet-foot .btn')].map(
        (button) => button.textContent!.trim(),
      );
      expect(actions).toEqual(['Move', 'Delete', 'Re-analyze']);
    });

    it('selection Move labels the shared Folder picker for N Documents and disables the current root', async () => {
      const h = await browsing(docs3());
      h.store.tree.set(treeWith(folder('f-target', 'Target', null)));
      h.fixture.detectChanges();
      enterFromToolbar(h);
      selectAll(h);

      pillAction(h, 'Move').click();
      h.fixture.detectChanges();

      const dialog = h.el.querySelector<HTMLElement>('app-move-dialog')!;
      expect(dialog.querySelector('h2')?.textContent).toContain('Move “3 documents”');
      const root = [...dialog.querySelectorAll<HTMLButtonElement>('[role="option"]')].find((row) =>
        row.textContent!.includes('Documents'),
      )!;
      expect(root.disabled).toBe(true);
      const commit = dialog.querySelector<HTMLButtonElement>('.dialog-foot .btn-primary')!;
      expect(commit.textContent).toContain('Move 3 documents');
      expect(commit.disabled).toBe(true);
    });

    it('selection Move disables the current Folder, then accepted moves exit the mode', async () => {
      const h = await browsing(docs3());
      h.openDocument.folderId.set('f-current');
      h.store.tree.set(
        treeWith(
          folder('f-current', 'Current', null),
          folder('f-child', 'Child', 'f-current'),
          folder('f-target', 'Target', null),
        ),
      );
      h.fixture.detectChanges();
      enterFromToolbar(h);
      selectAll(h);
      pillAction(h, 'Move').click();
      h.fixture.detectChanges();

      const dialog = h.el.querySelector<HTMLElement>('app-move-dialog')!;
      const rows = [...dialog.querySelectorAll<HTMLButtonElement>('[role="option"]')];
      const current = rows.find((row) => row.textContent!.includes('Current'))!;
      const child = rows.find((row) => row.textContent!.includes('Child'))!;
      const target = rows.find((row) => row.textContent!.includes('Target'))!;
      const commit = () => dialog.querySelector<HTMLButtonElement>('.dialog-foot .btn-primary')!;
      expect(current.disabled).toBe(true);
      // Only the current Folder itself is unavailable — its descendants are valid Document destinations.
      expect(child.disabled).toBe(false);
      expect(target.disabled).toBe(false);
      expect(commit().disabled).toBe(true);

      target.click();
      h.fixture.detectChanges();
      expect(commit().disabled).toBe(false);
      commit().click();
      h.fixture.detectChanges();

      expect(h.store.moveDocuments).toHaveBeenCalledWith(['d-a', 'd-b', 'd-c'], 'f-target');
      expect(h.el.querySelector('app-move-dialog')).toBeNull();
      expect(pill(h)).toBeNull();
    });

    it('the collective Delete confirmation shows count, expandable titles, permanent PDFs and Extractions, and one action', async () => {
      const h = await browsing(docs3());
      enterFromToolbar(h);
      selectAll(h);
      pillAction(h, 'Delete').click();
      h.fixture.detectChanges();

      const dialog = h.el.querySelector<HTMLElement>('app-selection-delete-dialog')!;
      expect(dialog.querySelector('h2')?.textContent).toContain('Delete 3 documents');
      expect(dialog.textContent).toContain(
        'This permanently deletes the PDFs and Extractions of 3 documents.',
      );
      const list = dialog.querySelector<HTMLDetailsElement>('[data-testid="selection-delete-list"]')!;
      expect(list.querySelector('summary')?.textContent).toContain('Show 3 document titles');
      expect(list.open).toBe(false);
      list.querySelector('summary')!.click();
      h.fixture.detectChanges();
      expect(list.open).toBe(true);
      expect([...list.querySelectorAll('li')].map((li) => li.textContent)).toEqual([
        'Alpha',
        'Beta',
        'Gamma',
      ]);
      expect(dialog.querySelector('input')).toBeNull();
      expect(dialog.querySelector<HTMLButtonElement>('.btn-danger')?.textContent).toContain(
        'Delete 3 documents',
      );
    });

    it('cancelling selection Move or Delete preserves the pick', async () => {
      const h = await browsing(docs3());
      enterFromToolbar(h);
      selectAll(h);

      for (const action of ['Move', 'Delete']) {
        pillAction(h, action).click();
        h.fixture.detectChanges();
        const selector = action === 'Move' ? 'app-move-dialog' : 'app-selection-delete-dialog';
        expect(h.el.querySelector(selector)).toBeTruthy();
        h.el.querySelector<HTMLButtonElement>(`${selector} .dialog-foot .btn-secondary`)!.click();
        h.fixture.detectChanges();
        expect(h.el.querySelector(selector)).toBeNull();
        expect(pill(h)?.textContent).toContain('3 selected');
      }
    });

    it('accepted selection Delete calls the collective store operation, exits, and clears', async () => {
      const h = await browsing(docs3());
      enterFromToolbar(h);
      selectAll(h);
      pillAction(h, 'Delete').click();
      h.fixture.detectChanges();

      h.el.querySelector<HTMLButtonElement>('app-selection-delete-dialog .btn-danger')!.click();
      h.fixture.detectChanges();

      expect(h.store.deleteDocuments).toHaveBeenCalledWith(['d-a', 'd-b', 'd-c']);
      expect(h.el.querySelector('app-selection-delete-dialog')).toBeNull();
      expect(pill(h)).toBeNull();
    });

    async function openSelectedDialog(h: Awaited<ReturnType<typeof setup>>, docs: DocumentRecord[]) {
      h.batch.selectionEligibility.mockReturnValue({
        eligible: [docs[0]!, docs[1]!],
        excluded: [docs[2]!],
      });
      enterFromToolbar(h);
      [...pill(h)!.querySelectorAll<HTMLButtonElement>('.selection-helpers button')]
        .find((b) => b.textContent!.includes('Select all in this view'))!
        .click();
      h.fixture.detectChanges();
      [...pill(h)!.querySelectorAll<HTMLButtonElement>('button')]
        .find((b) => b.textContent!.trim() === 'Re-analyze')!
        .click();
      h.fixture.detectChanges();
      return h.el.querySelector<HTMLElement>('app-batch-reanalysis-dialog')!;
    }

    it('the selection dialog omits criteria, discloses exclusions, and lists the eligible members', async () => {
      const docs = docs3();
      docs[0]!.actionItemStates = { item: { doneAt: '2026-01-01T00:00:00.000Z' } };
      const h = await browsing(docs);
      const dialog = await openSelectedDialog(h, docs);

      expect(dialog.querySelector('.radios')).toBeNull();
      expect(dialog.textContent).toContain('3 documents hand-picked in this view.');
      expect(dialog.querySelector('[data-testid="batch-excluded"]')?.textContent).toContain(
        "One selected document can't be re-analyzed",
      );
      expect(dialog.querySelector('[data-testid="batch-excluded-toggle"]')?.textContent).toContain(
        'Show 1 excluded document',
      );
      expect(dialog.querySelector('[data-testid="batch-members-toggle"]')?.textContent).toContain('Show 2 documents');
      expect(dialog.querySelector('[data-testid="batch-done-warning"]')).toBeTruthy();
      expect(dialog.querySelector<HTMLButtonElement>('.btn-primary')!.textContent).toContain('Re-analyze 2 documents');
    });

    it('cancelling the selection dialog preserves the pick', async () => {
      const docs = docs3();
      const h = await browsing(docs);
      const dialog = await openSelectedDialog(h, docs);
      dialog.querySelector<HTMLButtonElement>('.dialog-foot .btn-secondary')!.click();
      h.fixture.detectChanges();

      expect(h.el.querySelector('app-batch-reanalysis-dialog')).toBeNull();
      expect(pill(h)?.textContent).toContain('3 selected');
    });

    it('an accepted hand-picked start calls startSelected, exits, and clears', async () => {
      const docs = docs3();
      const h = await browsing(docs);
      const dialog = await openSelectedDialog(h, docs);
      dialog.querySelector<HTMLButtonElement>('.dialog-foot .btn-primary')!.click();
      h.fixture.detectChanges();

      expect(h.batch.startSelected).toHaveBeenCalledWith(['d-a', 'd-b', 'd-c']);
      expect(h.el.querySelector('app-batch-reanalysis-dialog')).toBeNull();
      expect(pill(h)).toBeNull();
    });

    it('a refused hand-picked start leaves the selection intact', async () => {
      const docs = docs3();
      const h = await browsing(docs);
      h.batch.startSelected.mockReturnValue(false);
      const dialog = await openSelectedDialog(h, docs);
      dialog.querySelector<HTMLButtonElement>('.dialog-foot .btn-primary')!.click();
      h.fixture.detectChanges();

      expect(h.batch.startSelected).toHaveBeenCalled();
      expect(h.el.querySelector('app-batch-reanalysis-dialog')).toBeNull();
      expect(pill(h)?.textContent).toContain('3 selected');
    });

    it('folds in the toolbar/sidebar simplifications', async () => {
      const h = await browsing(docs3());
      expect(h.el.querySelector('.tree-new')).toBeNull();
      const title = h.el.querySelector<HTMLElement>('.library-title')!;
      expect(title).toBeTruthy();
      const css = [...document.styleSheets]
        .flatMap((sheet) => [...sheet.cssRules].map((rule) => rule.cssText))
        .join('\n');
      expect(css).toMatch(/@media[^{]*\(min-width:\s*769px\)[\s\S]*\.library-title[\s\S]*display:\s*none/);
      expect(css).toMatch(/\.search(?:\[[^\]]+\])?\s*\{[^}]*flex:\s*1\s+1\s+0%/);
    });
  });

  // Issue #120: the Folder attention overview above the tile grid.
  describe('Folder attention overview', () => {
    const extractionFor = (
      documentId: string,
      actionItems: ExtractionRecord['actionItems'],
    ): ExtractionRecord => ({
      documentId,
      schemaVersion: 2,
      promptVersion: 'klartext-extraction-v2',
      model: 'm',
      documentType: 'OTHER',
      sourceLanguage: 'de',
      plainEnglishSummary: 's',
      extractionStatus: 'COMPLETE',
      actionItems,
      keyTakeaways: [],
      createdAt: { seconds: 1, nanoseconds: 0 },
    });

    async function withAttention(extractionsLoaded = true) {
      const ctx = await setup();
      const docs = [
        record('ready', { id: 'd-top', title: 'Top letter', folderId: null }),
        record('ready', { id: 'd-deep', title: 'Mietvertrag', folderId: 'b' }),
        record('ready', { id: 'd-quiet', title: 'Quiet', folderId: null }),
      ];
      ctx.store.folders.set([folder('a', 'Wohnung', null), folder('b', 'Mietverträge', 'a')]);
      ctx.store.documents.set(docs);
      ctx.store.visible.set(docs.filter((d) => d.folderId === null));
      ctx.store.deepDocumentCount.set(3);
      ctx.store.extractionsLoaded.set(extractionsLoaded);
      ctx.store.extractionsByDocId.set(
        new Map([
          [
            'd-top',
            extractionFor('d-top', [
              { id: 'ai-1', text: 'Pay the fee', sourceQuote: 'Gebühr', page: 2, timing: { kind: 'FIXED_DATE', dueDate: '2000-01-01' } },
            ]),
          ],
          [
            'd-deep',
            extractionFor('d-deep', [
              { id: 'ai-2', text: 'Give notice in writing', sourceQuote: 'Schriftform', page: 3, timing: { kind: 'NONE' } },
            ]),
          ],
        ]),
      );
      ctx.fixture.detectChanges();
      return ctx;
    }

    const panel = (el: HTMLElement) => el.querySelector<HTMLElement>('app-attention-panel');

    const seeAll = (el: HTMLElement) =>
      [...panel(el)!.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent!.trim() === 'See All');

    it('lists the most urgent Action Items on the card with short timing and a total count', async () => {
      const { el } = await withAttention();
      const rows = [...panel(el)!.querySelectorAll('.attention-row')].map((r) => r.textContent!.trim());
      expect(rows).toEqual([expect.stringContaining('Pay the fee'), expect.stringContaining('Give notice in writing')]);
      expect(rows[0]).toContain('Overdue');
      expect(panel(el)!.querySelector('.attention-count')?.textContent).toBe('2');
    });

    it('See All opens the full list grouped by urgency with Document, deep path and page', async () => {
      const { fixture, el } = await withAttention();
      seeAll(el)!.click();
      fixture.detectChanges();
      const sheet = panel(el)!.querySelector('[role="dialog"]')!;
      expect([...sheet.querySelectorAll('h3')].map((h) => h.textContent!.trim())).toEqual(['Overdue', 'No date']);
      const deep = [...sheet.querySelectorAll('.sheet-row')].find((r) => r.textContent!.includes('Give notice in writing'))!;
      expect(deep.querySelector('.sheet-doc')!.textContent).toContain('Mietvertrag · Wohnung / Mietverträge');
      expect(deep.querySelector('.sheet-page')!.textContent).toBe('p. 3');
    });

    it('routes an expanded Occurrence Mark done through the serialized flow with its date', async () => {
      const { fixture, store, flow, el } = await withAttention();
      const doc = record('ready', {
        id: 'd-month',
        title: 'Tenancy',
        folderId: null,
        actionItemStates: {
          'ai-month': {
            trackingFrom: '2024-01-01',
            scheduleFingerprint: 'RECURRING:MONTHLY:dayOfMonth=25',
            doneOccurrences: {},
          },
        },
      });
      store.documents.set([doc]);
      store.visible.set([doc]);
      store.deepDocumentCount.set(1);
      store.extractionsByDocId.set(
        new Map([
          [
            'd-month',
            extractionFor('d-month', [
              {
                id: 'ai-month',
                text: 'Pay rent',
                sourceQuote: 'Miete',
                page: 2,
                timing: {
                  kind: 'RECURRING',
                  cadence: 'MONTHLY',
                  dayOfMonth: 25,
                  scheduleLabel: 'Monthly by the 25th',
                },
              },
            ]),
          ],
        ]),
      );
      fixture.detectChanges();

      seeAll(el)!.click();
      fixture.detectChanges();
      const row = [...panel(el)!.querySelectorAll<HTMLElement>('li')].find((entry) =>
        entry.textContent!.includes('Pay rent'),
      )!;
      row.querySelector<HTMLButtonElement>('.sheet-occurrences-toggle')!.click();
      fixture.detectChanges();
      const mark = [...row.querySelectorAll<HTMLButtonElement>('[data-occurrence-row] button')].find(
        (button) => button.textContent!.trim().startsWith('Mark '),
      )!;
      expect(mark.textContent!.trim()).toBe('Mark 25 January 2024 done');
      mark.click();
      fixture.detectChanges();

      expect(flow.setActionItemDone).toHaveBeenCalledWith(
        'd-month',
        'ai-month',
        true,
        '2024-01-25',
      );
    });

    it('/ stays out of the search field while the sheet is open (issue #150)', async () => {
      const { fixture, el } = await withAttention();
      seeAll(el)!.click();
      fixture.detectChanges();

      document.dispatchEvent(new KeyboardEvent('keydown', { key: '/' }));
      fixture.detectChanges();
      expect(document.activeElement).not.toBe(el.querySelector('.search-input'));
    });

    it('collapses and expands from the header', async () => {
      const { fixture, el } = await withAttention();
      const head = panel(el)!.querySelector<HTMLButtonElement>('.attention-toggle')!;
      expect(head.getAttribute('aria-expanded')).toBe('true');
      head.click();
      fixture.detectChanges();
      expect(head.getAttribute('aria-expanded')).toBe('false');
      expect(panel(el)!.querySelector('.attention-row')).toBeNull();
      expect(seeAll(el)).toBeUndefined();
    });

    it('clicking an item opens its Document at the cited page and quote', async () => {
      const { fixture, store, el } = await withAttention();
      const row = [...panel(el)!.querySelectorAll('.attention-row')].find((r) =>
        r.textContent!.includes('Give notice in writing'),
      )!;
      row.querySelector<HTMLButtonElement>('.attention-hit')!.click();
      fixture.detectChanges();
      expect(store.openAt).toHaveBeenCalledWith('d-deep', { page: 3, quote: 'Schriftform' });
    });

    // Issue #122: a row's Add reminder affordance routes to the Reminders
    // draft — never the Document open that the row itself performs.
    it('a row’s Add reminder affordance opens the Reminder draft, not the Document', async () => {
      const { fixture, store, reminders, el } = await withAttention();
      const row = [...panel(el)!.querySelectorAll('.attention-row')].find((r) =>
        r.textContent!.includes('Give notice in writing'),
      )!;
      row.querySelector<HTMLButtonElement>('.attention-remind')!.click();
      fixture.detectChanges();
      expect(reminders.open).toHaveBeenCalledWith('d-deep', 'ai-2');
      expect(store.openAt).not.toHaveBeenCalled();
    });

    it('the sheet’s Add reminder affordance closes the sheet and opens the draft', async () => {
      const { fixture, reminders, el } = await withAttention();
      seeAll(el)!.click();
      fixture.detectChanges();
      const row = [...panel(el)!.querySelectorAll('li')].find((r) =>
        r.textContent!.includes('Pay the fee'),
      )!;
      row.querySelector<HTMLButtonElement>('.sheet-remind')!.click();
      fixture.detectChanges();
      expect(reminders.open).toHaveBeenCalledWith('d-top', 'ai-1');
      expect(panel(el)!.querySelector('[role="dialog"]')).toBeNull();
    });

    it('clicking an item in the sheet closes it and opens the Document at the cited page', async () => {
      const { fixture, store, el } = await withAttention();
      seeAll(el)!.click();
      fixture.detectChanges();
      const row = [...panel(el)!.querySelectorAll<HTMLButtonElement>('.sheet-row')].find((r) =>
        r.textContent!.includes('Pay the fee'),
      )!;
      row.click();
      fixture.detectChanges();
      expect(store.openAt).toHaveBeenCalledWith('d-top', { page: 2, quote: 'Gebühr' });
      expect(panel(el)!.querySelector('[role="dialog"]')).toBeNull();
    });

    // Issue #153 (ADR 0014): on phones the See All sheet is a real modal
    // sheet on the shared Sheet primitive — medium/large detents, an
    // interactive grabber, swipe down to close — and its chrome carries no
    // "Done" (that name belongs to the Action Item state).
    describe('See All sheet (issue #153)', () => {
      const sheet = (el: HTMLElement) => panel(el)!.querySelector<HTMLElement>('.sheet');
      const grabber = (el: HTMLElement) => sheet(el)!.querySelector<HTMLButtonElement>('.sheet-handle');

      /** Focuses See All — the remembered focus owner — and opens the sheet. */
      const openSheet = (fixture: ComponentFixture<Library>, el: HTMLElement) => {
        const button = seeAll(el)!;
        button.focus();
        button.click();
        fixture.detectChanges();
        return button;
      };

      it('opens at the medium detent with a real labelled grabber button', async () => {
        const { fixture, el } = await withAttention();
        openSheet(fixture, el);
        expect(sheet(el)!.getAttribute('data-sheet')).toBe('medium');
        expect(sheet(el)!.querySelector('.sheet-grabber')).toBeNull();
        const handle = grabber(el)!;
        expect(handle.tagName).toBe('BUTTON');
        expect(handle.getAttribute('aria-expanded')).toBe('false');
        expect(handle.getAttribute('aria-label')).toBe('Expand');
      });

      it('the grabber tap toggles medium↔large with aria-expanded and label following', async () => {
        const { fixture, el } = await withAttention();
        openSheet(fixture, el);

        grabber(el)!.click();
        fixture.detectChanges();
        expect(sheet(el)!.getAttribute('data-sheet')).toBe('large');
        expect(grabber(el)!.getAttribute('aria-expanded')).toBe('true');
        expect(grabber(el)!.getAttribute('aria-label')).toBe('Collapse');

        grabber(el)!.click();
        fixture.detectChanges();
        expect(sheet(el)!.getAttribute('data-sheet')).toBe('medium');
        expect(grabber(el)!.getAttribute('aria-expanded')).toBe('false');
      });

      it('reopens at medium after closing at large', async () => {
        const { fixture, el } = await withAttention();
        openSheet(fixture, el);
        grabber(el)!.click();
        fixture.detectChanges();
        expect(sheet(el)!.getAttribute('data-sheet')).toBe('large');
        sheet(el)!.querySelector<HTMLButtonElement>('.close-btn')!.click();
        fixture.detectChanges();

        openSheet(fixture, el);
        expect(sheet(el)!.getAttribute('data-sheet')).toBe('medium');
      });

      it('a downward drag below medium closes the sheet', async () => {
        const { fixture, el } = await withAttention();
        openSheet(fixture, el);
        const vh = window.innerHeight;

        sheetPointer(panel(el)!, 'pointerdown', vh * 0.5, 0);
        sheetPointer(panel(el)!, 'pointermove', vh * 0.9, 1000);
        sheetPointer(panel(el)!, 'pointerup', vh * 0.9, 1050);
        fixture.detectChanges();
        expect(panel(el)!.querySelector('[role="dialog"]')).toBeNull();
      });

      it('a downward flick from medium closes the sheet', async () => {
        const { fixture, el } = await withAttention();
        openSheet(fixture, el);
        const vh = window.innerHeight;

        sheetPointer(panel(el)!, 'pointerdown', vh * 0.5, 0);
        sheetPointer(panel(el)!, 'pointermove', vh * 0.55, 10);
        sheetPointer(panel(el)!, 'pointerup', vh * 0.6, 20);
        fixture.detectChanges();
        expect(panel(el)!.querySelector('[role="dialog"]')).toBeNull();
      });

      it('an upward drag reaches large', async () => {
        const { fixture, el } = await withAttention();
        openSheet(fixture, el);
        const vh = window.innerHeight;

        sheetPointer(panel(el)!, 'pointerdown', vh * 0.5, 0);
        sheetPointer(panel(el)!, 'pointermove', vh * 0.1, 1000);
        sheetPointer(panel(el)!, 'pointerup', vh * 0.1, 1050);
        fixture.detectChanges();
        expect(sheet(el)!.getAttribute('data-sheet')).toBe('large');
      });

      it('the X button closes the sheet and returns focus to See All', async () => {
        const { fixture, el } = await withAttention();
        const button = openSheet(fixture, el);
        sheet(el)!.querySelector<HTMLButtonElement>('.close-btn')!.click();
        fixture.detectChanges();
        expect(panel(el)!.querySelector('[role="dialog"]')).toBeNull();
        expect(document.activeElement).toBe(button);
      });

      it('a backdrop click closes the sheet and returns focus to See All', async () => {
        const { fixture, el } = await withAttention();
        const button = openSheet(fixture, el);
        panel(el)!.querySelector<HTMLButtonElement>('.backdrop')!.click();
        fixture.detectChanges();
        expect(panel(el)!.querySelector('[role="dialog"]')).toBeNull();
        expect(document.activeElement).toBe(button);
      });

      it('Escape closes the sheet and returns focus to See All', async () => {
        const { fixture, el } = await withAttention();
        const button = openSheet(fixture, el);
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
        fixture.detectChanges();
        expect(panel(el)!.querySelector('[role="dialog"]')).toBeNull();
        expect(document.activeElement).toBe(button);
      });

      it('no sheet chrome carries the name "Done"', async () => {
        const { fixture, el } = await withAttention();
        openSheet(fixture, el);
        const chrome = [
          grabber(el)!,
          ...sheet(el)!.querySelectorAll<HTMLButtonElement>('.sheet-head button'),
        ];
        for (const control of chrome) {
          expect(control.textContent).not.toMatch(/done/i);
          expect(control.getAttribute('aria-label') ?? '').not.toMatch(/done/i);
        }
      });
    });

    it('shows the empty state once every Extraction is read and nothing needs attention', async () => {
      const { fixture, store, el } = await withAttention();
      store.extractionsByDocId.set(new Map());
      fixture.detectChanges();
      expect(panel(el)!.textContent).toContain('Nothing needs your attention.');
    });

    it('shows "Reading n of m documents…" until the Extraction index has loaded', async () => {
      const { el } = await withAttention(false);
      expect(panel(el)!.textContent).toContain('Reading 2 of 3 documents…');
      expect(panel(el)!.textContent).not.toContain('Nothing needs your attention.');
    });

    it('is absent when the browsed scope holds no Documents', async () => {
      const { fixture, store, el } = await withAttention();
      store.deepDocumentCount.set(0);
      store.documents.set([]);
      fixture.detectChanges();
      expect(panel(el)).toBeNull();
    });
  });

  // Library search (issue #121): toolbar field → ?q= → inline results with
  // reason badges; item/quote matches open at the cited page via PageFocus.
  describe('search', () => {
    const searchExtraction = (documentId: string): ExtractionRecord => ({
      documentId,
      schemaVersion: 2,
      promptVersion: 'klartext-extraction-v2',
      model: 'm',
      documentType: 'OTHER',
      sourceLanguage: 'de',
      plainEnglishSummary: 's',
      extractionStatus: 'COMPLETE',
      actionItems: [
        {
          id: 'ai-1',
          text: 'Give three months notice',
          sourceQuote: 'Die Kündigungsfrist beträgt drei Monate.',
          page: 3,
          timing: { kind: 'NONE' },
        },
      ],
      keyTakeaways: [],
      createdAt: { seconds: 1, nanoseconds: 0 },
    });

    async function withLibrary() {
      const ctx = await setup();
      ctx.store.folders.set([
        folder('vertraege', 'Verträge', null),
        folder('wohnung', 'Wohnung', 'vertraege'),
      ]);
      ctx.store.documents.set([
        record('ready', { id: 'd-flat', title: 'Mietvertrag', folderId: 'wohnung' }),
        record('ready', { id: 'd-tax', title: 'Steuerbescheid', folderId: null }),
      ]);
      ctx.store.visible.set(ctx.store.documents());
      ctx.store.deepDocumentCount.set(2);
      ctx.store.extractionsByDocId.set(new Map([['d-flat', searchExtraction('d-flat')]]));
      ctx.fixture.detectChanges();
      return ctx;
    }

    const field = (el: HTMLElement) =>
      el.querySelector<HTMLInputElement>('.search-input')!;

    async function type(ctx: Awaited<ReturnType<typeof withLibrary>>, text: string) {
      const input = field(ctx.el);
      input.value = text;
      // The input debounces (issue #121) — run the clock through it.
      vi.useFakeTimers();
      input.dispatchEvent(new Event('input'));
      vi.advanceTimersByTime(250);
      vi.useRealTimers();
      ctx.fixture.detectChanges();
      await ctx.fixture.whenStable();
      ctx.fixture.detectChanges();
    }

    it('the toolbar field writes the query to ?q=', async () => {
      const ctx = await withLibrary();
      await type(ctx, 'kündigung');
      expect(ctx.openDocument.search).toHaveBeenCalledWith('kündigung');
    });

    it('an active query swaps the tile grid for inline results — Folders above Documents', async () => {
      const ctx = await withLibrary();
      ctx.openDocument.query.set('vertrag');
      ctx.fixture.detectChanges();

      expect(ctx.el.querySelector('.grid')).toBeNull();
      const results = ctx.el.querySelector('app-search-results')!;
      const sections = [...results.querySelectorAll('h2')].map((h) => h.textContent!.trim());
      expect(sections).toEqual(['Folders', 'Documents']);
      const rows = [...results.querySelectorAll('.result-row')].map((r) => r.textContent!);
      expect(rows[0]).toContain('Verträge');
      expect(rows[1]).toContain('Mietvertrag');
    });

    it('rows wear reason badges and the matched field as a snippet', async () => {
      const ctx = await withLibrary();
      ctx.openDocument.query.set('kündigungsfrist');
      ctx.fixture.detectChanges();

      const row = ctx.el.querySelector('app-search-results .result-row')!;
      expect(row.querySelector('.badge')!.textContent).toContain('Quote');
      expect(row.textContent).toContain('Die Kündigungsfrist beträgt drei Monate.');
      expect(row.textContent).toContain('Mietvertrag');
      expect(row.textContent).toContain('Verträge / Wohnung');
    });

    it('clicking an item/quote match opens the Document at the cited page', async () => {
      const ctx = await withLibrary();
      ctx.openDocument.query.set('kündigungsfrist');
      ctx.fixture.detectChanges();
      (ctx.el.querySelector('app-search-results .result-row') as HTMLElement).click();
      expect(ctx.store.openAt).toHaveBeenCalledWith('d-flat', {
        page: 3,
        quote: 'Die Kündigungsfrist beträgt drei Monate.',
      });
    });

    it('clicking a title match opens the Document plainly; a Folder row browses it', async () => {
      const ctx = await withLibrary();
      ctx.openDocument.query.set('mietvertrag');
      ctx.fixture.detectChanges();
      const row = ctx.el.querySelector('app-search-results .result-row') as HTMLElement;
      expect(row.textContent).toContain('Mietvertrag');
      row.click();
      expect(ctx.store.open).toHaveBeenCalledWith('d-flat');

      ctx.openDocument.query.set('wohnung');
      ctx.fixture.detectChanges();
      (ctx.el.querySelector('app-search-results .result-row') as HTMLElement).click();
      expect(ctx.openDocument.openFolder).toHaveBeenCalledWith('wohnung');
    });

    it('scopes to the browsed Folder by default and widens via the All documents pill', async () => {
      const ctx = await withLibrary();
      ctx.openDocument.folderId.set('vertraege');
      ctx.openDocument.query.set('steuer');
      ctx.fixture.detectChanges();

      // d-tax sits at root — outside Verträge — so the scoped search misses it.
      expect(ctx.el.textContent).toContain('No matches');

      const pill = [...ctx.el.querySelectorAll<HTMLButtonElement>('.scope-pill button')].find(
        (b) => b.textContent!.includes('All documents'),
      )!;
      pill.click();
      ctx.fixture.detectChanges();
      expect(ctx.el.querySelector('app-search-results')!.textContent).toContain('Steuerbescheid');
    });

    it('shows the scope pill only inside a Folder while searching', async () => {
      const ctx = await withLibrary();
      ctx.openDocument.query.set('steuer');
      ctx.fixture.detectChanges();
      expect(ctx.el.querySelector('.scope-pill')).toBeNull();

      ctx.openDocument.folderId.set('vertraege');
      ctx.fixture.detectChanges();
      expect(ctx.el.querySelector('.scope-pill')).toBeTruthy();
    });

    it('/ and Cmd/Ctrl+K focus the field', async () => {
      const ctx = await withLibrary();
      document.dispatchEvent(new KeyboardEvent('keydown', { key: '/' }));
      ctx.fixture.detectChanges();
      expect(document.activeElement).toBe(field(ctx.el));

      (document.activeElement as HTMLElement).blur();
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true }));
      ctx.fixture.detectChanges();
      expect(document.activeElement).toBe(field(ctx.el));
    });

    it('/ does not steal focus from another field', async () => {
      const ctx = await withLibrary();
      const other = document.createElement('input');
      ctx.el.appendChild(other);
      other.focus();
      // A real keypress targets the focused element — the guard reads it.
      other.dispatchEvent(new KeyboardEvent('keydown', { key: '/', bubbles: true }));
      ctx.fixture.detectChanges();
      expect(document.activeElement).toBe(other);
    });

    it('Escape in the field clears the query', async () => {
      const ctx = await withLibrary();
      ctx.openDocument.query.set('xy');
      ctx.fixture.detectChanges();
      field(ctx.el).dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
      expect(ctx.openDocument.search).toHaveBeenCalledWith('');
    });

    it('the mobile magnifier reveals the field', async () => {
      const ctx = await withLibrary();
      expect(ctx.el.classList.contains('search-open')).toBe(false);
      (ctx.el.querySelector('.btn-search') as HTMLButtonElement).click();
      ctx.fixture.detectChanges();
      expect(ctx.el.classList.contains('search-open')).toBe(true);
    });

    it('navigation collapses the expanded field back to the magnifier', async () => {
      const ctx = await withLibrary();
      (ctx.el.querySelector('.btn-search') as HTMLButtonElement).click();
      ctx.fixture.detectChanges();
      expect(ctx.el.classList.contains('search-open')).toBe(true);

      ctx.openDocument.folderId.set('vertraege');
      ctx.fixture.detectChanges();
      expect(ctx.el.classList.contains('search-open')).toBe(false);

      (ctx.el.querySelector('.btn-search') as HTMLButtonElement).click();
      ctx.fixture.detectChanges();
      ctx.openDocument.docId.set('d-flat');
      ctx.fixture.detectChanges();
      expect(ctx.el.classList.contains('search-open')).toBe(false);
    });

    const blurFromSearch = (ctx: Awaited<ReturnType<typeof withLibrary>>, into: EventTarget | null) =>
      ctx.el.querySelector('.search')!.dispatchEvent(
        new FocusEvent('focusout', { bubbles: true, relatedTarget: into }),
      );

    it('focus leaving the empty field collapses it', async () => {
      const ctx = await withLibrary();
      (ctx.el.querySelector('.btn-search') as HTMLButtonElement).click();
      ctx.fixture.detectChanges();

      blurFromSearch(ctx, document.body);
      ctx.fixture.detectChanges();
      expect(ctx.el.classList.contains('search-open')).toBe(false);
    });

    it('focus moving within the field keeps it open — as does an active query', async () => {
      const ctx = await withLibrary();
      (ctx.el.querySelector('.btn-search') as HTMLButtonElement).click();
      ctx.fixture.detectChanges();

      blurFromSearch(ctx, field(ctx.el));
      ctx.fixture.detectChanges();
      expect(ctx.el.classList.contains('search-open')).toBe(true);

      ctx.openDocument.query.set('vertrag');
      ctx.fixture.detectChanges();
      blurFromSearch(ctx, document.body);
      ctx.fixture.detectChanges();
      // searching() holds the field — it is showing the active query.
      expect(ctx.el.classList.contains('search-open')).toBe(true);
    });

    it('the mobile close button collapses the empty field', async () => {
      const ctx = await withLibrary();
      (ctx.el.querySelector('.btn-search') as HTMLButtonElement).click();
      ctx.fixture.detectChanges();
      expect(ctx.el.classList.contains('search-open')).toBe(true);

      (ctx.el.querySelector('.search-close') as HTMLButtonElement).click();
      ctx.fixture.detectChanges();
      expect(ctx.el.classList.contains('search-open')).toBe(false);
    });

    it('the close button gives way to the clear button while searching', async () => {
      const ctx = await withLibrary();
      expect(ctx.el.querySelector('.search-close')).toBeTruthy();

      ctx.openDocument.query.set('vertrag');
      ctx.fixture.detectChanges();
      expect(ctx.el.querySelector('.search-close')).toBeNull();
      expect(ctx.el.querySelector('.search-clear')).toBeTruthy();
    });

    it('the open-but-idle field marks the host for the mobile prompt; a query clears it', async () => {
      const ctx = await withLibrary();
      expect(ctx.el.classList.contains('search-idle')).toBe(false);
      expect(ctx.el.querySelector('.search-prompt')).toBeTruthy();

      (ctx.el.querySelector('.btn-search') as HTMLButtonElement).click();
      ctx.fixture.detectChanges();
      expect(ctx.el.classList.contains('search-idle')).toBe(true);

      ctx.openDocument.query.set('vertrag');
      ctx.fixture.detectChanges();
      expect(ctx.el.classList.contains('search-idle')).toBe(false);
    });

    it('a query restored from the URL fills the field', async () => {
      const ctx = await withLibrary();
      ctx.openDocument.query.set('restored');
      ctx.fixture.detectChanges();
      expect(field(ctx.el).value).toBe('restored');
    });
  });
});
