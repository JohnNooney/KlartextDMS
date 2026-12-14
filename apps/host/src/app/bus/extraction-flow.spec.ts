import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router } from '@angular/router';
import { NEVER } from 'rxjs';
import { describe, expect, it, vi } from 'vitest';
import {
  actionItemId,
  nextOccurrence,
  normalizeExtractionRecord,
  scheduleFingerprint,
} from '@klartext/bus-contract';
import type {
  ActionItem,
  ActionItemStates,
  ActionTiming,
  ExtractionRecord,
  JobDocument,
  KeyTakeaway,
  LegacyExtractionRecordV1,
  Session,
  SessionUser,
} from '@klartext/bus-contract';
import { AuthService } from '../auth.service';
import {
  DOCUMENT_REPOSITORY,
  EXTRACTION_REPOSITORY,
  FOLDER_REPOSITORY,
} from '../data/providers';
import { UploadPipeline } from '../data/upload-pipeline';
import { LibraryStore } from '../library/library.store';
import { Reminders } from '../reminders/reminders';
import { OpenDocument } from '../open-document';
import { PageFocus } from '../page-focus';
import { SheetExpand } from '../sheet-expand';
import { ToastService } from '../toasts/toast.service';
import { ExtractionFlow } from './extraction-flow';
import {
  BYTES,
  FakeDocumentRepository,
  FakeExtractionRepository,
  candidate,
  fakeFolderRepository,
  flush,
  jobDocument,
  storedRecord,
} from './extraction-flow.spec-support';
import { HostBus } from './host-bus';
import { HostBusEvents } from './host-bus-events';

const USER: SessionUser = { uid: 'u1', displayName: 'Test User', email: 'test-user@test.com' };

const fakeRouter = {
  events: NEVER,
  routerState: { snapshot: { root: { firstChild: null } } },
  navigate: vi.fn(async () => true),
};

function setup(repository = new FakeDocumentRepository()) {
  const extractions = new FakeExtractionRepository();
  const bus = {
    openSession: vi.fn(),
    requestExtraction: vi.fn(),
    cancelJobsFor: vi.fn(),
    dropQueuedJobsFor: vi.fn(() => true),
    pushActionItemStates: vi.fn(),
  };
  const auth = {
    user: signal<SessionUser | null | undefined>(USER),
    idToken: vi.fn(async () => 'id-token'),
  };
  TestBed.configureTestingModule({
    providers: [
      { provide: DOCUMENT_REPOSITORY, useValue: repository },
      { provide: FOLDER_REPOSITORY, useValue: fakeFolderRepository() },
      { provide: EXTRACTION_REPOSITORY, useValue: extractions },
      { provide: UploadPipeline, useFactory: () => new UploadPipeline(repository) },
      { provide: HostBus, useValue: bus },
      { provide: AuthService, useValue: auth },
      { provide: Router, useValue: fakeRouter },
      HostBusEvents,
      LibraryStore,
      Reminders,
      ExtractionFlow,
    ],
  });
  const flow = TestBed.inject(ExtractionFlow);
  const tick = () => TestBed.tick();
  return {
    repository,
    extractions,
    bus,
    flow,
    tick,
    events: TestBed.inject(HostBusEvents),
    toasts: TestBed.inject(ToastService),
    open: TestBed.inject(OpenDocument),
    store: TestBed.inject(LibraryStore),
    reminders: TestBed.inject(Reminders),
  };
}

/** All INIT_SESSION payloads the fake Bus was handed. */
function sessions(bus: { openSession: ReturnType<typeof vi.fn> }): Session[] {
  return bus.openSession.mock.calls.map(([session]) => session as Session);
}

function localIso(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

describe('ExtractionFlow — Extraction Job orchestration (issue #31)', () => {
  it('enqueues an Extraction Job when a Document reaches ready', async () => {
    const { repository, bus, tick } = setup();
    const doc = await repository.seed({ status: 'uploading' });
    await flush();
    tick();
    expect(bus.requestExtraction).not.toHaveBeenCalled();

    await repository.setStatus(doc.id, 'ready');
    tick();
    await flush();

    expect(bus.requestExtraction).toHaveBeenCalledTimes(1);
    const [document, bytes] = bus.requestExtraction.mock.calls[0]!;
    expect(document).toMatchObject({ documentId: doc.id, contentType: 'application/pdf' });
    expect(bytes).toBe(BYTES);
  });

  it('re-queues on load only ready Documents with no Extraction and no failure', async () => {
    const repository = new FakeDocumentRepository();
    const needsJob = await repository.seed({ status: 'ready' });
    const withExtraction = await repository.seed({ status: 'ready' });
    const failed = await repository.seed({
      status: 'ready',
      extractionFailure: {
        code: 'AI_UNAVAILABLE',
        message: 'No response.',
        retryable: true,
        failedAt: { seconds: 1, nanoseconds: 0 },
      },
    });
    const { extractions, bus, tick } = setup(repository);
    extractions.records.set(withExtraction.id, storedRecord(withExtraction.id));

    tick();
    await flush();

    const enqueued = bus.requestExtraction.mock.calls.map(
      ([doc]) => (doc as JobDocument).documentId,
    );
    expect(enqueued).toEqual([needsJob.id]);
    expect(enqueued).not.toContain(withExtraction.id);
    expect(enqueued).not.toContain(failed.id);
  });

  it('does not re-enqueue a Document it already queued this session', async () => {
    const { repository, bus, tick } = setup();
    await repository.seed({ status: 'ready' });
    tick();
    await flush();
    expect(bus.requestExtraction).toHaveBeenCalledTimes(1);
  });

  it('opening a Document sends INIT_SESSION with the stored Extraction', async () => {
    const { repository, extractions, bus, open, tick } = setup();
    const doc = await repository.seed({ status: 'ready' });
    const record = storedRecord(doc.id);
    extractions.records.set(doc.id, record);
    tick();
    await flush();
    // A Document with an Extraction is never queued.
    expect(bus.requestExtraction).not.toHaveBeenCalled();

    open.open({ id: doc.id, folderId: null });
    tick();
    await flush();

    expect(bus.openSession).toHaveBeenCalledTimes(1);
    const session = sessions(bus)[0]!;
    expect(session).toMatchObject({
      documentId: doc.id,
      documentTitle: 'seed',
      user: USER,
      authToken: 'id-token',
      extraction: record,
      extractionState: 'none',
    });
    expect(session.sessionId).toBeTruthy();
  });

  it('sends extractionState queued→running while the open Document\'s job is in flight', async () => {
    const { repository, bus, flow, open, tick } = setup();
    const doc = await repository.seed({ status: 'ready' });
    tick();
    await flush();
    open.open({ id: doc.id, folderId: null });
    tick();
    await flush();

    expect(sessions(bus).at(-1)).toMatchObject({ extractionState: 'queued' });

    flow.jobStarted('job-1', jobDocument(doc.id));
    tick();
    await flush();
    expect(sessions(bus).at(-1)).toMatchObject({ extractionState: 'running' });
  });

  it('a recorded failure is reflected in the open Document\'s Session', async () => {
    const { repository, bus, flow, open, tick } = setup();
    const doc = await repository.seed({ status: 'ready' });
    tick();
    await flush();
    open.open({ id: doc.id, folderId: null });
    tick();
    await flush();

    const error = { code: 'QUOTA_EXCEEDED' as const, message: 'Quota.', retryable: true };
    flow.jobFailedFor('job-1', jobDocument(doc.id), error);
    tick();
    await flush();

    expect(repository.calls).toContain(`extraction-failure:${doc.id}`);
    expect(repository.records.get(doc.id)?.extractionFailure).toMatchObject({
      code: 'QUOTA_EXCEEDED',
    });
    expect(sessions(bus).at(-1)).toMatchObject({ extractionState: 'failed' });
  });

  it('persists a successful job\'s Extraction under extractions/current', async () => {
    const { repository, extractions, bus, flow, open, tick } = setup();
    const doc = await repository.seed({ status: 'ready' });
    tick();
    await flush();
    open.open({ id: doc.id, folderId: null });
    tick();
    await flush();
    expect(bus.openSession).toHaveBeenCalledTimes(1);

    const extraction = candidate(doc.id);
    flow.jobSucceeded('job-1', extraction);
    await flush();
    tick();
    await flush();

    expect(extractions.saves).toEqual([{ documentId: doc.id, extraction }]);
    // The adapter resends INIT_SESSION itself on success — the app does not double-send.
    expect(bus.openSession).toHaveBeenCalledTimes(1);
  });

  // A fast provider answers before the `running` Session goes out — success
  // lands before the effect runs, or while its refresh is still awaiting. The
  // adapter has already resent the result, so a late `running` would stick.
  it.each([
    ['before the running refresh starts', false],
    ['while the running refresh is in flight', true],
  ])('a job that succeeds %s never sends a stale running Session', async (_, refreshStarted) => {
    const { repository, bus, flow, open, tick } = setup();
    const doc = await repository.seed({ status: 'ready' });
    tick();
    await flush();
    open.open({ id: doc.id, folderId: null });
    tick();
    await flush();
    expect(sessions(bus).at(-1)).toMatchObject({ extractionState: 'queued' });

    flow.jobStarted('job-1', jobDocument(doc.id));
    if (refreshStarted) tick();
    flow.jobSucceeded('job-1', candidate(doc.id));
    tick();
    await flush();
    tick();
    await flush();

    expect(sessions(bus).map((s) => s.extractionState)).not.toContain('running');
    // The adapter's resend is the panel's final state — the flow adds nothing.
    expect(sessions(bus).map((s) => s.extractionState)).toEqual(['queued']);
  });

  it('toasts on a background job\'s success and failure, not when open', async () => {
    const { repository, extractions, bus, flow, open, toasts, tick } = setup();
    const openDoc = await repository.seed({ status: 'ready', title: 'open doc' });
    const background = await repository.seed({ status: 'ready', title: 'background doc' });
    extractions.records.set(openDoc.id, storedRecord(openDoc.id));
    tick();
    await flush();
    open.open({ id: openDoc.id, folderId: null });
    tick();
    await flush();
    void bus;

    flow.jobSucceeded('job-1', candidate(background.id));
    await flush();
    flow.jobFailedFor(
      'job-2',
      jobDocument('doc-404', 'lost doc'),
      { code: 'AI_UNAVAILABLE', message: 'No response.', retryable: true },
    );
    await flush();

    const titles = toasts.toasts().map((t) => t.title);
    expect(titles).toContain('"background doc" is ready');
    expect(titles).toContain('Couldn\'t analyze lost doc');
    expect(titles.some((t) => t.includes('open doc'))).toBe(false);
  });

  it('retry clears the failure record and re-enqueues with fresh bytes', async () => {
    const repository = new FakeDocumentRepository();
    const doc = await repository.seed({
      status: 'ready',
      extractionFailure: {
        code: 'AI_UNAVAILABLE',
        message: 'No response.',
        retryable: true,
        failedAt: { seconds: 1, nanoseconds: 0 },
      },
    });
    const { bus, flow, tick } = setup(repository);
    tick();
    await flush();
    expect(bus.requestExtraction).not.toHaveBeenCalled();

    expect(flow.retryRequested(doc.id)).toBe(true);
    await flush();

    expect(repository.calls).toContain(`extraction-failure:${doc.id}`);
    expect(repository.records.get(doc.id)?.extractionFailure).toBeNull();
    expect(bus.requestExtraction).toHaveBeenCalledTimes(1);
    expect(bus.requestExtraction.mock.calls[0]![0]).toMatchObject({
      documentId: doc.id,
    });
  });

  it('ignores a retry while that Document\'s job is in flight', async () => {
    const { repository, bus, flow, tick } = setup();
    const doc = await repository.seed({ status: 'ready' });
    tick();
    await flush();
    expect(bus.requestExtraction).toHaveBeenCalledTimes(1);

    expect(flow.retryRequested(doc.id)).toBe(true);
    await flush();
    tick();
    await flush();

    expect(bus.requestExtraction).toHaveBeenCalledTimes(1);
  });

  it('accepts a retry for an unknown Document without re-queuing', async () => {
    const { bus, flow, tick } = setup();
    tick();
    await flush();

    expect(flow.retryRequested('doc-gone')).toBe(true);
    await flush();
    expect(bus.requestExtraction).not.toHaveBeenCalled();
  });

  it('surfaces a Session watchdog failure as a toast', () => {
    const { flow, toasts, tick } = setup();
    tick();

    flow.sessionFailed('sess-1', {
      code: 'AI_UNAVAILABLE',
      message: 'The document assistant is not responding.',
      retryable: true,
    });

    expect(toasts.toasts().map((t) => t.title)).toContain(
      'The document assistant is not responding.',
    );
  });

  it('the events surface delegates Bus outcomes to the flow', async () => {
    const { repository, events, extractions, tick } = setup();
    const doc = await repository.seed({ status: 'ready' });
    tick();
    await flush();

    events.jobSucceeded('job-1', candidate(doc.id));
    await flush();
    expect(extractions.saves).toHaveLength(1);
  });
});

// The chip state the library renders (issue #32): job states and analyzed
// ids surface on the LibraryStore.
describe('ExtractionFlow — library chip state (issue #32)', () => {
  it('tracks the job state per Document on the store, clearing it on success', async () => {
    const { repository, flow, store, tick } = setup();
    const doc = await repository.seed({ status: 'ready' });
    tick();
    await flush();
    expect(store.extractionJobs().get(doc.id)).toBe('queued');

    flow.jobStarted('job-1', jobDocument(doc.id));
    expect(store.extractionJobs().get(doc.id)).toBe('running');

    flow.jobFailedFor('job-1', jobDocument(doc.id), {
      code: 'AI_UNAVAILABLE',
      message: 'No response.',
      retryable: true,
    });
    await flush();
    expect(store.extractionJobs().get(doc.id)).toBe('failed');
  });

  it('clears the job state once the Extraction is persisted', async () => {
    const { repository, extractions, flow, store, tick } = setup();
    const doc = await repository.seed({ status: 'ready' });
    tick();
    await flush();

    flow.jobStarted('job-1', jobDocument(doc.id));
    flow.jobSucceeded('job-1', candidate(doc.id));
    await flush();
    tick();
    await flush();
    expect(store.extractionJobs().has(doc.id)).toBe(false);
    expect(store.extractionsByDocId().get(doc.id)).toEqual(extractions.records.get(doc.id));
  });

  it('marks Documents with a stored Extraction as analyzed on load, even failed ones', async () => {
    const repository = new FakeDocumentRepository();
    const analyzed = await repository.seed({ status: 'ready' });
    const failedButAnalyzed = await repository.seed({
      status: 'ready',
      extractionFailure: {
        code: 'AI_UNAVAILABLE',
        message: 'No response.',
        retryable: true,
        failedAt: { seconds: 1, nanoseconds: 0 },
      },
    });
    const { extractions, store, tick } = setup(repository);
    extractions.records.set(analyzed.id, storedRecord(analyzed.id));
    extractions.records.set(failedButAnalyzed.id, storedRecord(failedButAnalyzed.id));

    tick();
    await flush();

    expect(store.extractionsByDocId().has(analyzed.id)).toBe(true);
    // A Document holding a valid Extraction wears no failure badge (#32).
    expect(store.extractionsByDocId().has(failedButAnalyzed.id)).toBe(true);
  });

  it('indexes every stored Extraction and flags the sweep done only once all reads land', async () => {
    const repository = new FakeDocumentRepository();
    const a = await repository.seed({ status: 'ready' });
    const b = await repository.seed({ status: 'ready' });
    const { extractions, store, tick } = setup(repository);
    extractions.records.set(a.id, storedRecord(a.id));
    extractions.records.set(b.id, storedRecord(b.id));
    expect(store.extractionsLoaded()).toBe(false);

    tick();
    await flush();

    expect(store.extractionsLoaded()).toBe(true);
    expect([...store.extractionsByDocId().keys()].sort()).toEqual([a.id, b.id].sort());
    expect(store.extractionsByDocId().get(a.id)).toEqual(storedRecord(a.id));
  });

  it('is loaded for an empty library, and a Document without an Extraction is absent', async () => {
    const empty = setup();
    empty.tick();
    await flush();
    expect(empty.store.extractionsLoaded()).toBe(true);
    expect(empty.store.extractionsByDocId().size).toBe(0);
  });

  it('writes a re-analysis result through, replacing the prior Extraction', async () => {
    const repository = new FakeDocumentRepository();
    const doc = await repository.seed({ status: 'ready' });
    const { extractions, flow, store, tick } = setup(repository);
    extractions.records.set(doc.id, storedRecord(doc.id));
    tick();
    await flush();
    const before = store.extractionsByDocId().get(doc.id);

    flow.jobSucceeded('job-2', candidate(doc.id));
    await flush();

    const after = store.extractionsByDocId().get(doc.id);
    expect(after).not.toBe(before);
    expect(after).toEqual(extractions.records.get(doc.id));
  });
});

// The notification actions (issue #32): View on background completion,
// Try again on background failure — and a failed re-analysis never disturbs
// the stored Extraction it could not replace.
describe('ExtractionFlow — notification actions and re-analysis (issue #32)', () => {
  it('a background completion toast offers View, which opens the Document', async () => {
    const { repository, flow, open, toasts, tick } = setup();
    const background = await repository.seed({ status: 'ready', title: 'background doc' });
    tick();
    await flush();

    flow.jobSucceeded('job-1', candidate(background.id));
    await flush();

    const toast = toasts.toasts().find((t) => t.title === '"background doc" is ready');
    expect(toast?.action?.label).toBe('View');
    toast!.action!.run();

    expect(open.docId()).toBe(background.id);
  });

  it('a background failure toast offers Try again, which re-enqueues the job', async () => {
    const { repository, bus, flow, toasts, tick } = setup();
    const doc = await repository.seed({ status: 'ready', title: 'broken doc' });
    tick();
    await flush();
    expect(bus.requestExtraction).toHaveBeenCalledTimes(1);

    flow.jobFailedFor(
      'job-2',
      jobDocument(doc.id, 'broken doc'),
      { code: 'AI_UNAVAILABLE', message: 'No response.', retryable: true },
    );
    await flush();
    const toast = toasts.toasts().find((t) => t.title === "Couldn't analyze broken doc");
    expect(toast?.action?.label).toBe('Try again');
    toast!.action!.run();
    await flush();

    expect(bus.requestExtraction).toHaveBeenCalledTimes(2);
  });

  it('a failed re-analysis leaves the stored Extraction untouched and the Session bannered', async () => {
    const repository = new FakeDocumentRepository();
    const doc = await repository.seed({ status: 'ready' });
    const record = storedRecord(doc.id);
    const { extractions, bus, flow, open, tick } = setup(repository);
    extractions.records.set(doc.id, record);
    tick();
    await flush();
    open.open({ id: doc.id, folderId: null });
    tick();
    await flush();
    // The Document is analyzed — no auto-enqueue happens.
    expect(bus.requestExtraction).not.toHaveBeenCalled();

    expect(flow.retryRequested(doc.id)).toBe(true);
    await flush();
    expect(bus.requestExtraction).toHaveBeenCalledTimes(1);

    flow.jobFailedFor(
      'job-1',
      jobDocument(doc.id),
      { code: 'AI_UNAVAILABLE', message: 'No response.', retryable: true },
    );
    await flush();
    tick();
    await flush();

    // Only a success replaces the stored Extraction (AC #32).
    expect(extractions.saves).toHaveLength(0);
    expect(extractions.records.get(doc.id)).toEqual(record);
    expect(sessions(bus).at(-1)).toMatchObject({
      extraction: record,
      extractionState: 'failed',
    });
  });
});

// Issue #78: a GUEST_SHOW_PAGE outcome routes through HostBusEvents to the
// flow and on to PageFocus — the app seam that knows the open Document's
// page count.
describe('ExtractionFlow — show-page requests (issue #78)', () => {
  it('hands a wire-valid GUEST_SHOW_PAGE to PageFocus', () => {
    const { events } = setup();
    const focus = TestBed.inject(PageFocus);
    const show = vi.spyOn(focus, 'show');

    events.pageRequested({ page: 3, quote: 'q', critical: true });

    expect(show).toHaveBeenCalledWith({ page: 3, quote: 'q', critical: true });
  });
});

// Issue #79: a GUEST_EXPAND_PANEL outcome routes through HostBusEvents to
// the flow and on to SheetExpand — the Guest frame's seam, since the Guest
// can't raise its own sheet.
describe('ExtractionFlow — expand-panel requests (issue #79)', () => {
  it('hands a wire-valid GUEST_EXPAND_PANEL to SheetExpand', () => {
    const { events } = setup();
    const expand = TestBed.inject(SheetExpand);
    const request = vi.spyOn(expand, 'request');

    events.panelExpandRequested();

    expect(request).toHaveBeenCalledOnce();
  });
});

// Issue #122: a GUEST_CREATE_REMINDER outcome routes through HostBusEvents
// to the flow and on to Reminders — the Session-bound Document's Extraction
// index resolves the Action Item and the Reminder dialog opens.
describe('ExtractionFlow — reminder requests (issue #122)', () => {
  it('opens the Reminder draft for the Session Document’s Action Item', async () => {
    const repository = new FakeDocumentRepository();
    const doc = await repository.seed({ status: 'ready' });
    const record = storedRecord(doc.id);
    const { extractions, events, reminders, tick } = setup(repository);
    extractions.records.set(doc.id, record);
    tick();
    await flush();

    const item = record.actionItems[0]!;
    events.reminderRequested({ documentId: doc.id, actionItemId: item.id });

    expect(reminders.draft()?.doc.id).toBe(doc.id);
    expect(reminders.draft()?.item).toEqual(item);
  });

  it('an unknown Action Item toasts instead of opening an empty dialog', async () => {
    const { events, reminders, toasts } = setup();
    events.reminderRequested({ documentId: 'doc-ghost', actionItemId: 'ai_ghost' });

    expect(reminders.draft()).toBeNull();
    expect(toasts.toasts().map((t) => t.title)).toContain("Couldn't create the reminder");
  });
});

// Issue #144/#188 / ADR 0013: a Done mark persists on the DocumentRecord —
// requested by the Guest over the Bus or toggled from the Host panel —
// the Host validates the item against the Extraction index, writes a
// computable monthly item's one targeted Occurrence sparsely, answers every
// write (and failure) with the authoritative map, and prunes orphaned keys
// when a new Extraction is saved.
describe('ExtractionFlow — Action Item Done marks (issues #144/#188/#189)', () => {
  const recurringRecord = (documentId: string): ExtractionRecord => ({
    ...storedRecord(documentId),
    actionItems: [
      {
        id: 'ai_rent',
        text: 'Pay the rent by the 3rd of the month',
        sourceQuote: 'Miete',
        page: 1,
        timing: {
          kind: 'RECURRING',
          cadence: 'MONTHLY',
          dayOfMonth: 25,
          scheduleLabel: 'Monthly by the 25th',
        },
      },
      { id: 'ai_none', text: 'Read the annex', sourceQuote: 'Anlage', timing: { kind: 'NONE' } },
    ],
  });

  const monthlyTiming = (dayOfMonth = 25): ActionTiming => ({
    kind: 'RECURRING',
    cadence: 'MONTHLY',
    dayOfMonth,
    scheduleLabel: `Monthly by the ${dayOfMonth}th`,
  });
  const monthlyAction = (dayOfMonth = 25) => ({
    text: 'Pay the rent',
    sourceQuote: 'Miete',
    page: 1,
    timing: monthlyTiming(dayOfMonth),
  });
  const monthlyId = () => actionItemId(monthlyAction());
  const canonicalMonthly = (
    dayOfMonth = 25,
    trackingFrom = '2026-10-01',
    doneOccurrences: Record<string, string> = {},
  ) => ({
    trackingFrom,
    scheduleFingerprint: scheduleFingerprint(monthlyTiming(dayOfMonth))!,
    doneOccurrences: Object.fromEntries(
      Object.entries(doneOccurrences).map(([dueDate, doneAt]) => [dueDate, { doneAt }]),
    ),
  });
  const documentCreatedIso = (createdAt: { seconds: number }): string =>
    localIso(new Date(createdAt.seconds * 1000));

  const schemaUpgradeQuote = 'Sonderkündigungsrecht bis zum 31. Januar';
  const flatDoneId = (sourceQuote: string) =>
    actionItemId({ sourceQuote, timing: { kind: 'NONE' } });
  const fixedDateAction = (sourceQuote: string): ActionItem => ({
    text: 'Switch insurer by 31 January',
    sourceQuote,
    page: 1,
    timing: { kind: 'FIXED_DATE', dueDate: '2026-01-31' },
  });
  const monthlyUpgradeAction = (sourceQuote: string, dayOfMonth = 25): ActionItem => ({
    text: 'Pay the monthly charge',
    sourceQuote,
    page: 1,
    timing: monthlyTiming(dayOfMonth),
  });

  function legacyRecordWithAction(documentId: string, sourceQuote: string): ExtractionRecord {
    const legacy: LegacyExtractionRecordV1 = {
      documentId,
      schemaVersion: 1,
      promptVersion: 'klartext-extraction-v1',
      model: 'schema-upgrade-test',
      documentType: 'HEALTH_INSURANCE',
      sourceLanguage: 'de',
      extractionStatus: 'COMPLETE',
      plainEnglishSummary: 'An Outdated Extraction fixture.',
      keyTakeaways: [
        {
          text: 'Switch insurer by 31 January',
          importance: 'CRITICAL',
          sourceQuote,
          page: 1,
        },
      ],
      createdAt: { seconds: 1_700_000_000, nanoseconds: 0 },
    };
    return normalizeExtractionRecord(legacy);
  }

  /** Saves `actionItems` over a stored v1 Extraction carrying one flat Done mark. */
  async function runSchemaUpgrade(options: {
    actionItems: ActionItem[];
    keyTakeaways?: KeyTakeaway[];
    extraStates?: ActionItemStates;
    sourceQuote?: string;
    doneAt?: string;
  }) {
    const sourceQuote = options.sourceQuote ?? schemaUpgradeQuote;
    const doneAt = options.doneAt ?? '2026-10-20T08:00:00.000Z';
    const sourceId = flatDoneId(sourceQuote);
    const repository = new FakeDocumentRepository();
    const doc = await repository.seed({
      status: 'ready',
      actionItemStates: {
        ...(options.extraStates ?? {}),
        [sourceId]: { doneAt },
      },
    });
    const { extractions, flow, tick } = setup(repository);
    extractions.records.set(doc.id, legacyRecordWithAction(doc.id, sourceQuote));
    tick();
    await flush();

    flow.jobSucceeded('job-1', {
      ...candidate(doc.id),
      actionItems: options.actionItems,
      keyTakeaways: options.keyTakeaways ?? [],
    });
    await flush();
    tick();
    await flush();

    return { repository, doc, sourceId, doneAt };
  }

  it('a Guest mark-done request persists the mark on the DocumentRecord', async () => {
    const repository = new FakeDocumentRepository();
    const doc = await repository.seed({ status: 'ready' });
    const record = storedRecord(doc.id);
    const { extractions, events, tick } = setup(repository);
    extractions.records.set(doc.id, record);
    tick();
    await flush();

    const item = record.actionItems[0]!;
    events.actionItemDoneRequested({ documentId: doc.id, actionItemId: item.id, done: true });
    await flush();
    tick();
    await flush();

    const states = repository.records.get(doc.id)!.actionItemStates!;
    const state = states[item.id]!;
    expect('doneAt' in state ? state.doneAt : undefined).toEqual(expect.any(String));
    expect(repository.calls).toContain(`action-item-states:${doc.id}`);
  });

  it('a computable monthly Occurrence is written sparsely at its targeted date', async () => {
    const repository = new FakeDocumentRepository();
    const doc = await repository.seed({ status: 'ready' });
    const { extractions, events, tick } = setup(repository);
    extractions.records.set(doc.id, recurringRecord(doc.id));
    tick();
    await flush();
    const occurrenceDueDate = nextOccurrence(25, localIso(new Date()));

    events.actionItemDoneRequested({
      documentId: doc.id,
      actionItemId: 'ai_rent',
      done: true,
      occurrenceDueDate,
    });
    await flush();
    tick();
    await flush();

    const state = repository.records.get(doc.id)!.actionItemStates!['ai_rent']!;
    expect(state).toMatchObject({
      trackingFrom: localIso(new Date()),
      scheduleFingerprint: 'RECURRING:MONTHLY:dayOfMonth=25',
    });
    expect('doneAt' in state).toBe(false);
    expect('doneThrough' in state).toBe(false);
    if (!('doneOccurrences' in state)) throw new Error('expected monthly state');
    expect(state.doneOccurrences[occurrenceDueDate]?.doneAt).toEqual(expect.any(String));
    expect(repository.calls).toContain(
      `action-item-occurrence:${doc.id}:ai_rent:${occurrenceDueDate}`,
    );
  });

  it('refuses a monthly write without a valid targeted Occurrence and pushes the authoritative map', async () => {
    const repository = new FakeDocumentRepository();
    const doc = await repository.seed({ status: 'ready' });
    const { extractions, bus, events, open, tick } = setup(repository);
    extractions.records.set(doc.id, recurringRecord(doc.id));
    tick();
    await flush();
    open.open({ id: doc.id, folderId: null });
    tick();
    await flush();
    bus.pushActionItemStates.mockClear();
    const before = repository.records.get(doc.id)!.actionItemStates;

    events.actionItemDoneRequested({ documentId: doc.id, actionItemId: 'ai_rent', done: true });
    await flush();
    tick();
    await flush();

    expect(repository.calls.filter((call) => call.startsWith('action-item-occurrence:'))).toEqual([]);
    expect(bus.pushActionItemStates).toHaveBeenCalledWith(before);
  });

  it('un-marking removes the entry', async () => {
    const repository = new FakeDocumentRepository();
    const doc = await repository.seed({
      status: 'ready',
      actionItemStates: { ai_none: { doneAt: '2026-10-20T08:00:00.000Z' } },
    });
    const { extractions, events, tick } = setup(repository);
    extractions.records.set(doc.id, recurringRecord(doc.id));
    tick();
    await flush();

    events.actionItemDoneRequested({ documentId: doc.id, actionItemId: 'ai_none', done: false });
    await flush();
    tick();
    await flush();

    expect(repository.records.get(doc.id)!.actionItemStates?.['ai_none']).toBeUndefined();
  });

  it('refuses an item the Extraction no longer carries — the stored map is pushed back', async () => {
    const repository = new FakeDocumentRepository();
    const doc = await repository.seed({
      status: 'ready',
      actionItemStates: { ai_none: { doneAt: '2026-10-20T08:00:00.000Z' } },
    });
    const { extractions, bus, events, open, tick } = setup(repository);
    extractions.records.set(doc.id, recurringRecord(doc.id));
    tick();
    await flush();
    open.open({ id: doc.id, folderId: null });
    tick();
    await flush();
    bus.pushActionItemStates.mockClear();
    repository.calls.length = 0;

    events.actionItemDoneRequested({ documentId: doc.id, actionItemId: 'ai_ghost', done: true });
    await flush();
    tick();
    await flush();

    expect(repository.calls).not.toContain(`action-item-states:${doc.id}`);
    expect(bus.pushActionItemStates).toHaveBeenCalledWith(
      repository.records.get(doc.id)!.actionItemStates,
    );
  });

  it('a failed write toasts and pushes the stored map so the Guest rolls back', async () => {
    const repository = new FakeDocumentRepository();
    const doc = await repository.seed({ status: 'ready' });
    const { extractions, bus, events, open, toasts, tick } = setup(repository);
    extractions.records.set(doc.id, recurringRecord(doc.id));
    tick();
    await flush();
    open.open({ id: doc.id, folderId: null });
    tick();
    await flush();
    bus.pushActionItemStates.mockClear();
    const before = repository.records.get(doc.id)!.actionItemStates ?? {};
    vi.spyOn(repository, 'setActionItemStates').mockRejectedValue(new Error('offline'));

    events.actionItemDoneRequested({ documentId: doc.id, actionItemId: 'ai_none', done: true });
    await flush();
    tick();
    await flush();

    expect(toasts.toasts().map((t) => t.title)).toContain("Couldn't update the item");
    expect(bus.pushActionItemStates).toHaveBeenCalledWith(before);
  });

  it('the Host panel mark shows an Undo toast that reverts the mark', async () => {
    const repository = new FakeDocumentRepository();
    const doc = await repository.seed({ status: 'ready' });
    const { extractions, flow, toasts, tick } = setup(repository);
    extractions.records.set(doc.id, recurringRecord(doc.id));
    tick();
    await flush();

    await flow.setActionItemDone(doc.id, 'ai_none', true);
    tick();
    await flush();

    const toast = toasts.toasts().find((t) => t.title === 'Marked done');
    expect(toast?.action?.label).toBe('Undo');
    expect(repository.records.get(doc.id)!.actionItemStates?.['ai_none']).toBeDefined();

    toast!.action!.run();
    await flush();
    tick();
    await flush();
    expect(repository.records.get(doc.id)!.actionItemStates?.['ai_none']).toBeUndefined();
  });

  it('a Host-side write while the Document is open pushes the authoritative map', async () => {
    const repository = new FakeDocumentRepository();
    const doc = await repository.seed({ status: 'ready' });
    const { extractions, bus, flow, open, tick } = setup(repository);
    extractions.records.set(doc.id, recurringRecord(doc.id));
    tick();
    await flush();
    open.open({ id: doc.id, folderId: null });
    tick();
    await flush();
    bus.pushActionItemStates.mockClear();

    await flow.setActionItemDone(doc.id, 'ai_none', true);
    tick();
    await flush();

    const states = repository.records.get(doc.id)!.actionItemStates!;
    expect(bus.pushActionItemStates).toHaveBeenCalledWith(states);
  });

  it('INIT_SESSION carries the Document’s actionItemStates', async () => {
    const repository = new FakeDocumentRepository();
    const states = { ai_none: { doneAt: '2026-10-20T08:00:00.000Z' } };
    const doc = await repository.seed({ status: 'ready', actionItemStates: states });
    const { extractions, bus, open, tick } = setup(repository);
    extractions.records.set(doc.id, recurringRecord(doc.id));
    tick();
    await flush();

    open.open({ id: doc.id, folderId: null });
    tick();
    await flush();

    expect(sessions(bus)[0]!.actionItemStates).toEqual(
      repository.records.get(doc.id)!.actionItemStates,
    );
    expect(sessions(bus)[0]!.actionItemStates).toMatchObject(states);
  });

  it('lazily backfills a pre-v2.1 monthly item at the load day without inventing Done history', async () => {
    const repository = new FakeDocumentRepository();
    const doc = await repository.seed({ status: 'ready' });
    const { extractions, tick } = setup(repository);
    extractions.records.set(doc.id, recurringRecord(doc.id));

    tick();
    await flush();

    const state = repository.records.get(doc.id)!.actionItemStates?.['ai_rent'];
    expect(state).toEqual({
      trackingFrom: localIso(new Date()),
      scheduleFingerprint: 'RECURRING:MONTHLY:dayOfMonth=25',
      doneOccurrences: {},
    });
  });

  it('converts an exact legacy doneThrough on or after the cutover to one Done Occurrence', async () => {
    const repository = new FakeDocumentRepository();
    const dueDate = nextOccurrence(25, localIso(new Date()));
    const doc = await repository.seed({
      status: 'ready',
      actionItemStates: {
        ai_rent: { doneAt: '2026-10-20T08:00:00.000Z', doneThrough: dueDate },
      },
    });
    const { extractions, tick } = setup(repository);
    extractions.records.set(doc.id, recurringRecord(doc.id));

    tick();
    await flush();

    const state = repository.records.get(doc.id)!.actionItemStates?.['ai_rent'];
    expect(state).toEqual({
      trackingFrom: localIso(new Date()),
      scheduleFingerprint: 'RECURRING:MONTHLY:dayOfMonth=25',
      doneOccurrences: { [dueDate]: { doneAt: '2026-10-20T08:00:00.000Z' } },
    });
    expect(state && 'doneThrough' in state ? state.doneThrough : undefined).toBeUndefined();
  });

  it('fabricates no history from a legacy doneThrough before the cutover or off the clamped schedule', async () => {
    const repository = new FakeDocumentRepository();
    const seedDay = new Date();
    seedDay.setDate(seedDay.getDate() - 40);
    const beforeCutover = nextOccurrence(25, localIso(seedDay));
    const doc = await repository.seed({
      status: 'ready',
      actionItemStates: {
        ai_rent: { doneAt: '2026-10-20T08:00:00.000Z', doneThrough: beforeCutover },
      },
    });
    const { extractions, tick } = setup(repository);
    extractions.records.set(doc.id, recurringRecord(doc.id));

    tick();
    await flush();

    const state = repository.records.get(doc.id)!.actionItemStates?.['ai_rent'];
    expect(state).toMatchObject({
      trackingFrom: localIso(new Date()),
      doneOccurrences: {},
    });
    expect(beforeCutover < localIso(new Date())).toBe(true);
  });

  it('a targeted monthly Undo removes only that Occurrence and preserves the rest of sparse history', async () => {
    const repository = new FakeDocumentRepository();
    const today = localIso(new Date());
    const latest = nextOccurrence(25, today);
    const seedDay = new Date();
    seedDay.setDate(seedDay.getDate() - 40);
    const earlier = nextOccurrence(25, localIso(seedDay));
    const monthlyState = canonicalMonthly(25, earlier, {
      [earlier]: '2026-10-01T08:00:00.000Z',
      [latest]: '2026-10-20T08:00:00.000Z',
    });
    const doc = await repository.seed({
      status: 'ready',
      actionItemStates: { ai_rent: monthlyState },
    });
    const { extractions, events, tick } = setup(repository);
    extractions.records.set(doc.id, recurringRecord(doc.id));
    tick();
    await flush();

    events.actionItemDoneRequested({
      documentId: doc.id,
      actionItemId: 'ai_rent',
      done: false,
      occurrenceDueDate: latest,
    });
    await flush();
    tick();
    await flush();

    const state = repository.records.get(doc.id)!.actionItemStates?.['ai_rent'];
    if (!state || !('doneOccurrences' in state)) throw new Error('expected monthly state');
    expect(state.doneOccurrences[latest]).toBeUndefined();
    expect(state.doneOccurrences[earlier]).toEqual({ doneAt: '2026-10-01T08:00:00.000Z' });
    expect(repository.calls).toContain(`action-item-occurrence:${doc.id}:ai_rent:${latest}`);
  });

  it('the Host aggregate Mark done targets the oldest unfinished Occurrence', async () => {
    const repository = new FakeDocumentRepository();
    const seedDay = new Date();
    seedDay.setDate(seedDay.getDate() - 40);
    const oldest = nextOccurrence(25, localIso(seedDay));
    const doc = await repository.seed({
      status: 'ready',
      actionItemStates: { ai_rent: canonicalMonthly(25, oldest) },
    });
    const { extractions, flow, tick } = setup(repository);
    extractions.records.set(doc.id, recurringRecord(doc.id));
    tick();
    await flush();

    await flow.setActionItemDone(doc.id, 'ai_rent', true);
    tick();
    await flush();

    expect(repository.calls).toContain(`action-item-occurrence:${doc.id}:ai_rent:${oldest}`);
    const state = repository.records.get(doc.id)!.actionItemStates?.['ai_rent'];
    if (!state || !('doneOccurrences' in state)) throw new Error('expected monthly state');
    expect(state.doneOccurrences[oldest]).toBeDefined();
  });

  it('the Host explicit per-Occurrence Undo removes that date while aggregate Undo removes the latest Done Occurrence', async () => {
    const repository = new FakeDocumentRepository();
    const today = localIso(new Date());
    const latest = nextOccurrence(25, today);
    const seedDay = new Date();
    seedDay.setDate(seedDay.getDate() - 40);
    const earliest = nextOccurrence(25, localIso(seedDay));
    const monthlyState = canonicalMonthly(25, earliest, {
      [earliest]: '2026-10-01T08:00:00.000Z',
      [latest]: '2026-10-20T08:00:00.000Z',
    });
    const doc = await repository.seed({
      status: 'ready',
      actionItemStates: { ai_rent: monthlyState },
    });
    const { extractions, flow, tick } = setup(repository);
    extractions.records.set(doc.id, recurringRecord(doc.id));
    tick();
    await flush();

    await flow.setActionItemDone(doc.id, 'ai_rent', false, earliest);
    tick();
    await flush();

    let state = repository.records.get(doc.id)!.actionItemStates?.['ai_rent'];
    if (!state || !('doneOccurrences' in state)) throw new Error('expected monthly state');
    expect(state.doneOccurrences[earliest]).toBeUndefined();
    expect(state.doneOccurrences[latest]).toEqual({ doneAt: '2026-10-20T08:00:00.000Z' });

    await flow.setActionItemDone(doc.id, 'ai_rent', false);
    tick();
    await flush();

    state = repository.records.get(doc.id)!.actionItemStates?.['ai_rent'];
    if (!state || !('doneOccurrences' in state)) throw new Error('expected monthly state');
    expect(state.doneOccurrences[latest]).toBeUndefined();
    expect(repository.calls).toContain(`action-item-occurrence:${doc.id}:ai_rent:${earliest}`);
    expect(repository.calls).toContain(`action-item-occurrence:${doc.id}:ai_rent:${latest}`);
  });

  it('an unchanged schedule retains sparse Done history when its Extraction is saved again', async () => {
    const repository = new FakeDocumentRepository();
    const id = monthlyId();
    const monthlyState = canonicalMonthly(25, '2026-09-01', {
      '2026-09-25': '2026-09-25T08:00:00.000Z',
    });
    const doc = await repository.seed({
      status: 'ready',
      actionItemStates: { [id]: monthlyState },
    });
    const { flow, tick } = setup(repository);
    tick();
    await flush();

    flow.jobSucceeded('job-1', {
      ...candidate(doc.id),
      actionItems: [monthlyAction()],
    });
    await flush();
    tick();
    await flush();

    expect(repository.records.get(doc.id)!.actionItemStates?.[id]).toEqual(monthlyState);
  });

  it('a newly discovered monthly item resets to the original Document createdAt, uncapped', async () => {
    const repository = new FakeDocumentRepository();
    const doc = await repository.seed({ status: 'ready' });
    const { flow, tick } = setup(repository);
    tick();
    await flush();

    flow.jobSucceeded('job-1', {
      ...candidate(doc.id),
      actionItems: [monthlyAction()],
    });
    await flush();
    tick();
    await flush();

    const id = monthlyId();
    expect(repository.records.get(doc.id)!.actionItemStates?.[id]).toEqual({
      trackingFrom: documentCreatedIso(doc.createdAt),
      scheduleFingerprint: scheduleFingerprint(monthlyTiming()),
      doneOccurrences: {},
    });
  });

  it('a changed dayOfMonth resets monthly state to the original Document createdAt', async () => {
    const repository = new FakeDocumentRepository();
    const id = monthlyId();
    const doc = await repository.seed({
      status: 'ready',
      actionItemStates: {
        [id]: canonicalMonthly(25, '2026-09-01', {
          '2026-09-25': '2026-09-25T08:00:00.000Z',
        }),
      },
    });
    const { flow, tick } = setup(repository);
    tick();
    await flush();

    flow.jobSucceeded('job-1', {
      ...candidate(doc.id),
      actionItems: [monthlyAction(26)],
    });
    await flush();
    tick();
    await flush();

    expect(repository.records.get(doc.id)!.actionItemStates?.[id]).toEqual({
      trackingFrom: documentCreatedIso(doc.createdAt),
      scheduleFingerprint: scheduleFingerprint(monthlyTiming(26)),
      doneOccurrences: {},
    });
  });

  it('a change out of computability resets state instead of keeping monthly history', async () => {
    const repository = new FakeDocumentRepository();
    const id = monthlyId();
    const doc = await repository.seed({
      status: 'ready',
      actionItemStates: {
        [id]: canonicalMonthly(25, '2026-09-01', {
          '2026-09-25': '2026-09-25T08:00:00.000Z',
        }),
      },
    });
    const { flow, tick } = setup(repository);
    tick();
    await flush();

    flow.jobSucceeded('job-1', {
      ...candidate(doc.id),
      actionItems: [
        {
          ...monthlyAction(),
          timing: { kind: 'RECURRING', cadence: 'WEEKLY', scheduleLabel: 'Weekly' },
        },
      ],
    });
    await flush();
    tick();
    await flush();

    expect(repository.records.get(doc.id)!.actionItemStates?.[id]).toBeUndefined();
  });

  it('a change into computability resets a simple Done mark into canonical monthly state', async () => {
    const repository = new FakeDocumentRepository();
    const id = monthlyId();
    const doc = await repository.seed({
      status: 'ready',
      actionItemStates: { [id]: { doneAt: '2026-10-20T08:00:00.000Z' } },
    });
    const { flow, tick } = setup(repository);
    tick();
    await flush();

    flow.jobSucceeded('job-1', {
      ...candidate(doc.id),
      actionItems: [monthlyAction()],
    });
    await flush();
    tick();
    await flush();

    expect(repository.records.get(doc.id)!.actionItemStates?.[id]).toEqual({
      trackingFrom: documentCreatedIso(doc.createdAt),
      scheduleFingerprint: scheduleFingerprint(monthlyTiming()),
      doneOccurrences: {},
    });
  });

  it('a schema upgrade carries a unique exact-quote mark to a non-computable target verbatim', async () => {
    const target = fixedDateAction(schemaUpgradeQuote);
    const targetId = actionItemId(target);
    const { repository, doc, sourceId, doneAt } = await runSchemaUpgrade({
      actionItems: [target],
      extraStates: { ai_unrelated: { doneAt: '2026-10-19T08:00:00.000Z' } },
    });

    const states = repository.records.get(doc.id)!.actionItemStates!;
    expect(states[targetId]).toEqual({ doneAt });
    // The remapped source id and every still-orphaned key prune afterwards.
    expect(states[sourceId]).toBeUndefined();
    expect(states['ai_unrelated']).toBeUndefined();
  });

  it('does not overwrite an existing target state during schema-upgrade remapping', async () => {
    const target = fixedDateAction(schemaUpgradeQuote);
    const targetId = actionItemId(target);
    const existingDoneAt = '2026-11-01T08:00:00.000Z';
    const { repository, doc, sourceId } = await runSchemaUpgrade({
      actionItems: [target],
      extraStates: { [targetId]: { doneAt: existingDoneAt } },
    });

    const states = repository.records.get(doc.id)!.actionItemStates!;
    expect(states[targetId]).toEqual({ doneAt: existingDoneAt });
    expect(states[sourceId]).toBeUndefined();
  });

  it('drops a schema-upgrade mark when the exact quote is ambiguous on the new Extraction', async () => {
    const first = fixedDateAction(schemaUpgradeQuote);
    const second: ActionItem = {
      ...fixedDateAction(schemaUpgradeQuote),
      text: 'A second use of the same quotation',
    };
    const { repository, doc } = await runSchemaUpgrade({ actionItems: [first, second] });

    expect(repository.records.get(doc.id)!.actionItemStates).toEqual({});
  });

  it('drops a schema-upgrade mark when the quote resurfaces only as a Key Takeaway', async () => {
    const { repository, doc } = await runSchemaUpgrade({
      actionItems: [],
      keyTakeaways: [
        {
          text: 'Switch insurer by 31 January',
          sourceQuote: schemaUpgradeQuote,
          page: 1,
        },
      ],
    });

    expect(repository.records.get(doc.id)!.actionItemStates).toEqual({});
  });

  it('converts a schema-upgrade mark to the containing monthly Occurrence without pre-mark history', async () => {
    const target = monthlyUpgradeAction(schemaUpgradeQuote, 25);
    const targetId = actionItemId(target);
    const doneAt = new Date(2026, 10, 2, 12).toISOString();
    const { repository, doc, sourceId } = await runSchemaUpgrade({
      actionItems: [target],
      doneAt,
    });

    const states = repository.records.get(doc.id)!.actionItemStates!;
    expect(states[targetId]).toEqual({
      trackingFrom: '2026-10-25',
      scheduleFingerprint: scheduleFingerprint(target.timing),
      doneOccurrences: { '2026-10-25': { doneAt } },
    });
    expect(states[sourceId]).toBeUndefined();
  });

  it('a v2-to-v2 timing-kind change still resets instead of remapping the flat mark', async () => {
    const repository = new FakeDocumentRepository();
    const sourceId = flatDoneId(schemaUpgradeQuote);
    const doneAt = '2026-10-20T08:00:00.000Z';
    const doc = await repository.seed({
      status: 'ready',
      actionItemStates: { [sourceId]: { doneAt } },
    });
    const { extractions, flow, tick } = setup(repository);
    extractions.records.set(
      doc.id,
      normalizeExtractionRecord({
        ...candidate(doc.id),
        actionItems: [
          {
            text: 'Switch insurer by 31 January',
            sourceQuote: schemaUpgradeQuote,
            page: 1,
            timing: { kind: 'NONE' },
          },
        ],
        createdAt: { seconds: 1_700_000_000, nanoseconds: 0 },
      }),
    );
    tick();
    await flush();

    const target = monthlyUpgradeAction(schemaUpgradeQuote, 25);
    flow.jobSucceeded('job-1', { ...candidate(doc.id), actionItems: [target], keyTakeaways: [] });
    await flush();
    tick();
    await flush();

    expect(repository.records.get(doc.id)!.actionItemStates?.[actionItemId(target)]).toEqual({
      trackingFrom: documentCreatedIso(doc.createdAt),
      scheduleFingerprint: scheduleFingerprint(target.timing),
      doneOccurrences: {},
    });
  });

  it('saving a new Extraction prunes Done keys the record no longer carries', async () => {
    const repository = new FakeDocumentRepository();
    const doc = await repository.seed({
      status: 'ready',
      actionItemStates: {
        ai_orphan: { doneAt: '2026-10-20T08:00:00.000Z' },
        ai_none: { doneAt: '2026-10-20T09:00:00.000Z' },
      },
    });
    const { flow, tick } = setup(repository);
    tick();
    await flush();

    flow.jobSucceeded('job-1', {
      ...candidate(doc.id),
      actionItems: [
        {
          text: 'Read the annex',
          sourceQuote: 'Anlage',
          timing: { kind: 'NONE' },
        },
      ],
    });
    await flush();
    tick();
    await flush();

    const states = repository.records.get(doc.id)!.actionItemStates!;
    // ai_orphan is gone; the surviving key stays only if the new record
    // carries an item with that id — it doesn't (ids are content hashes),
    // so the whole map is pruned.
    expect(states['ai_orphan']).toBeUndefined();
  });
});
