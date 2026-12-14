import { DestroyRef, Injectable, effect, inject, untracked } from '@angular/core';
import {
  applyDoneOccurrence,
  isOutdatedExtraction,
  isValidOccurrenceDueDate,
  nextOccurrence,
  normalizeExtractionRecord,
  projectActionItem,
  removeDoneOccurrence,
  scheduleFingerprint,
} from '@klartext/bus-contract';
import type {
  ActionItemDoneRequest,
  ActionItemDoneState,
  ActionItemStates,
  IdentifiedActionItem,
  MonthlyActionItemDoneState,
  ExtractionCandidate,
  ExtractionError,
  ExtractionRecord,
  ExtractionState,
  GuestShowPagePayload,
  JobDocument,
  ReminderRequest,
  Session,
  SessionUser,
} from '@klartext/bus-contract';
import { AuthService } from '../auth.service';
import type { DocumentRecord, ExtractionFailure } from '../data/document';
import type { DocumentRepository } from '../data/document-repository';
import type { ExtractionRepository } from '../data/extraction-repository';
import { DOCUMENT_REPOSITORY, EXTRACTION_REPOSITORY } from '../data/providers';
import { LibraryStore, type ExtractionJobState } from '../library/library.store';
import { OpenDocument } from '../open-document';
import { PageFocus } from '../page-focus';
import { Reminders } from '../reminders/reminders';
import { SheetExpand } from '../sheet-expand';
import { ToastService } from '../toasts/toast.service';
import { HostBus } from './host-bus';
import { HostBusEvents } from './host-bus-events';
import type { HostBusProbe, JobPriority } from './host-bus.adapter';

/** Batch re-analysis's view of its members' outcomes (issue #158). */
export interface BatchObserver {
  /** A member's per-Document toasts are suppressed — the batch summarizes. */
  isMember(documentId: string): boolean;
  /** A member's job settled: its Extraction persisted (`true`) or it failed. */
  settled(documentId: string, analyzed: boolean): void;
}

/** What the panel is presumed to show — resends only on a real change. */
interface SentSession {
  documentId: string;
  documentTitle: string;
  extractionState: ExtractionState;
  extraction: ExtractionRecord | null;
}

/**
 * Session flow and Extraction Job orchestration across the Bus (issue #31,
 * ADRs 0003/0008). Scoped to the signed-in data layer: created with the
 * library's providers, attaches itself to `HostBusEvents` as the outcome
 * delegate, and owns three flows —
 *
 * - Sessions: the open Document produces `INIT_SESSION` (stored Extraction +
 *   `extractionState`) under a fresh `sessionId` whenever the sent state
 *   would change; the adapter resends itself on job completion, so the flow
 *   records that resend and never double-sends.
 * - The job queue's feeders: `uploading → ready` transitions, and on load
 *   every ready Document with no Extraction and no recorded failure — a
 *   recorded failure is never auto-requeued (`running` is never persisted).
 * - Outcomes: success is persisted at `extractions/current` (the adapter has
 *   already validated the candidate); failure is recorded on the Document;
 *   `RETRY_EXTRACTION` clears the record and re-enqueues with fresh bytes.
 */
@Injectable()
export class ExtractionFlow implements HostBusProbe {
  private readonly documents: DocumentRepository = inject(DOCUMENT_REPOSITORY);
  private readonly extractions: ExtractionRepository = inject(EXTRACTION_REPOSITORY);
  private readonly store = inject(LibraryStore);
  private readonly open = inject(OpenDocument);
  private readonly pageFocus = inject(PageFocus);
  private readonly sheetExpand = inject(SheetExpand);
  private readonly reminders = inject(Reminders);
  private readonly auth = inject(AuthService);
  private readonly bus = inject(HostBus);
  private readonly toasts = inject(ToastService);

  /** Ready Documents the auto-enqueue rule already handled this load. */
  private readonly handled = new Set<string>();
  private swept = false;
  private lastSent: SentSession | null = null;
  private refreshSeq = 0;
  /** The Done map last pushed to the Guest — resends only on a real change. */
  private lastPushedStates: { documentId: string; states: ActionItemStates | undefined } | null =
    null;
  /**
   * Serializes Done writes per Document (issue #144): a whole-map write
   * computed from a stale read would clobber a mark that landed meanwhile,
   * so each write chains onto the previous one for the same Document.
   */
  private readonly doneWriteChains = new Map<string, Promise<void>>();
  private batch: BatchObserver | null = null;
  /**
   * Failure records a retry cleared, held until the job starts (issue #158)
   * so cancelling it before then restores the Couldn't-analyze state.
   */
  private readonly clearedFailures = new Map<string, ExtractionFailure>();

  constructor() {
    const events = inject(HostBusEvents);
    events.attach(this);
    inject(DestroyRef).onDestroy(() => events.detach(this));
    // Job orchestration: upload-ready transitions and the load re-queue rule.
    effect(() => this.sweep(this.store.documents()));
    // Session flow: INIT_SESSION follows the open Document and its job state.
    effect(() => {
      const docId = this.open.docId();
      const doc =
        docId === null
          ? null
          : (this.store.documents()?.find((d) => d.id === docId) ?? null);
      void this.refreshSession(doc, this.store.extractionJobs().get(docId ?? ''), this.auth.user());
    });
    // Done-mark push (issue #144, ADR 0013): while a Document is open, every
    // change to its `actionItemStates` — a Host-side mark or un-mark, a
    // prune on Extraction save — goes out as ACTION_ITEM_STATES. A fresh
    // Session already carries the map, so only same-Document changes push.
    effect(() => {
      const docId = this.open.docId();
      const states = docId === null ? undefined : this.docById(docId)?.actionItemStates;
      const changed =
        docId !== null &&
        this.lastPushedStates?.documentId === docId &&
        !sameActionItemStates(this.lastPushedStates.states, states);
      this.lastPushedStates = docId === null ? null : { documentId: docId, states };
      if (changed) this.bus.pushActionItemStates(states ?? {});
    });
  }

  // -- HostBusProbe --------------------------------------------------------

  onGuestReady(): void {
    // The adapter already resent the Session and re-issued the in-flight job.
  }

  sessionFailed(_sessionId: string, error: ExtractionError): void {
    this.toasts.show({ tone: 'error', title: error.message });
  }

  jobStarted(_jobId: string, document: JobDocument): void {
    this.clearedFailures.delete(document.documentId);
    this.setJobState(document.documentId, 'running');
  }

  jobSucceeded(_jobId: string, extraction: ExtractionCandidate): void {
    const documentId = extraction.documentId;
    const doc = this.docById(documentId);
    if (doc && this.open.docId() === documentId) {
      // The adapter has just resent the open Document's Session with this
      // result. Mirror that resend so the Session flow dedupes against what
      // the panel shows, and drop any refresh still in flight from before it
      // (e.g. `running`) — a late stale Session would stick on the panel.
      this.refreshSeq++;
      const shown = normalizeExtractionRecord({ ...extraction, createdAt: nowTimestamp() });
      this.store.setExtraction(documentId, shown);
      this.lastSent = {
        documentId,
        documentTitle: doc.title,
        extractionState: 'none',
        extraction: shown,
      };
    }
    // The outcome is in: the job is no longer running, even while persisting.
    this.clearJobState(documentId);
    void this.persist(extraction);
  }

  jobFailed(_jobId: string, _error: ExtractionError): void {
    // `jobFailedFor` carries the Document — the app-level handler lives there.
  }

  jobFailedFor(_jobId: string, document: JobDocument, error: ExtractionError): void {
    this.clearedFailures.delete(document.documentId);
    this.setJobState(document.documentId, 'failed');
    void this.recordFailure(document.documentId, error);
    if (this.batch?.isMember(document.documentId)) {
      this.batch.settled(document.documentId, false);
    } else if (this.open.docId() !== document.documentId) {
      const title = this.docById(document.documentId)?.title ?? document.documentTitle;
      this.toasts.show({
        tone: 'error',
        title: `Couldn't analyze ${title}`,
        action: {
          label: 'Try again',
          run: () => this.retryRequested(document.documentId),
        },
      });
    }
  }

  /**
   * The app owns every re-enqueue (issue #31): clears the failure record and
   * re-supplies bytes — the only path for a Document this session's adapter
   * never saw. Unknown/deleted Documents are swallowed, never re-queued.
   */
  retryRequested(documentId: string): boolean {
    this.reanalyze(documentId);
    return true;
  }

  /**
   * Re-runs a Document's Extraction Job through the retry path — the
   * Guest's retry, a failure toast's Try again, and Batch re-analysis
   * members (issue #158, at `batch` priority). Returns whether the job was
   * accepted: unknown, non-ready, and already queued/running Documents are
   * refused.
   */
  reanalyze(documentId: string, priority: JobPriority = 'normal'): boolean {
    const doc = this.docById(documentId);
    // A queued/running job needs no second enqueue — the retry is a no-op.
    const inFlight = ['queued', 'running'].includes(
      this.store.extractionJobs().get(documentId) ?? '',
    );
    if (!doc || doc.status !== 'ready' || inFlight) return false;
    void this.retry(doc, priority);
    return true;
  }

  /**
   * Registers Batch re-analysis (issue #158): its members' outcomes are
   * reported to it instead of toasting per Document.
   */
  observeBatch(observer: BatchObserver | null): void {
    this.batch = observer;
  }

  /**
   * Drops a re-analysis that hasn't started (issue #158): the queued job
   * never dispatches and a failure record its retry cleared is restored.
   * Returns `false` when the job is no longer waiting — a running job, or
   * one already dispatched to the Guest, finishes and persists.
   */
  cancelReanalysis(documentId: string): boolean {
    if (this.store.extractionJobs().get(documentId) !== 'queued') return false;
    if (!this.bus.dropQueuedJobsFor(documentId)) return false;
    this.clearJobState(documentId);
    const failure = this.clearedFailures.get(documentId);
    if (failure) {
      this.clearedFailures.delete(documentId);
      void this.recordFailure(documentId, failure);
    }
    return true;
  }

  /**
   * GUEST_SHOW_PAGE (issue #78): the adapter has already vetted the Session
   * and the wire shape; PageFocus owns the range check against the open
   * Document and drives the viewer — the sheet rests at half on a landing.
   */
  pageRequested(request: GuestShowPagePayload): void {
    this.pageFocus.show(request);
  }

  /**
   * GUEST_EXPAND_PANEL (issue #79): the adapter has already vetted the
   * Session; SheetExpand publishes the request so the Guest frame can lift
   * a peeking sheet — it alone knows the detent.
   */
  panelExpandRequested(): void {
    this.sheetExpand.request();
  }

  /**
   * GUEST_CREATE_REMINDER (issue #122): the adapter has already vetted the
   * Session and the id's wire shape; Reminders resolves the Action Item
   * from the Extraction index and opens the dialog the overview rows use.
   */
  reminderRequested(request: ReminderRequest): void {
    this.reminders.open(request.documentId, request.actionItemId);
  }

  /**
   * GUEST_SET_ACTION_ITEM_DONE (issue #144): the adapter has already vetted
   * the Session and the wire shape; the write is validated against the
   * Extraction index like `Reminders` resolves items. The Guest already
   * marked optimistically — silence, no toast.
   */
  actionItemDoneRequested(request: ActionItemDoneRequest): void {
    this.enqueueDoneWrite(request.documentId, () =>
      this.persistActionItemDone(
        request.documentId,
        request.actionItemId,
        request.done,
        request.occurrenceDueDate,
      ),
    );
  }

  /**
   * The attention overview's Mark done / un-mark (issues #144/#191): the same
   * write path the Bus request takes, plus the Host-facing Undo toast a
   * successful mark shows. Expanded Occurrence detail passes an explicit date;
   * an aggregate row resolves its oldest unfinished or latest Done target.
   */
  async setActionItemDone(
    documentId: string,
    actionItemId: string,
    done: boolean,
    explicitOccurrenceDueDate?: string,
  ): Promise<void> {
    const succeeded = await this.enqueueDoneWrite(documentId, () => {
      // Resolve an aggregate write inside the serialized write: a rapid second
      // mark must see the first write's state before choosing the next oldest
      // unfinished Occurrence. Expanded detail instead passes its explicit date.
      const occurrenceDueDate =
        explicitOccurrenceDueDate ?? this.occurrenceTarget(documentId, actionItemId, done);
      return this.persistActionItemDone(documentId, actionItemId, done, occurrenceDueDate);
    });
    if (succeeded && done) {
      this.toasts.show({
        tone: 'success',
        title: 'Marked done',
        action: {
          label: 'Undo',
          run: () => void this.setActionItemDone(documentId, actionItemId, false),
        },
      });
    }
  }

  /**
   * Chains a Done write onto the Document's pending writes (issue #144) so
   * concurrent toggles can't clobber each other's marks.
   */
  private enqueueDoneWrite(documentId: string, write: () => Promise<boolean>): Promise<boolean> {
    const chain = (this.doneWriteChains.get(documentId) ?? Promise.resolve()).then(write);
    this.doneWriteChains.set(
      documentId,
      chain.then(
        () => undefined,
        () => undefined,
      ),
    );
    return chain;
  }

  /**
   * Writes one Done mark (issue #144/#188, ADR 0013): resolves the item from
   * the Extraction index - a request for an id the Document no longer has is
   * refused and answered with the authoritative map, rolling back the Guest's
   * optimistic state. A computable monthly item requires the targeted
   * Occurrence date; the Host validates it against the clamped schedule,
   * tracking baseline, and projection horizon, then writes exactly that
   * sparse entry. Every refusal or failure still answers with the
   * authoritative map. Returns whether the write landed.
   */
  private async persistActionItemDone(
    documentId: string,
    actionItemId: string,
    done: boolean,
    occurrenceDueDate?: string,
  ): Promise<boolean> {
    const doc = this.docById(documentId);
    const item = this.store
      .extractionsByDocId()
      .get(documentId)
      ?.actionItems.find((i) => i.id === actionItemId);
    const current = doc?.actionItemStates ?? {};
    if (!doc || doc.status !== 'ready' || !item) {
      // Refused - still push the authoritative map so an optimistic Guest
      // rolls its mark back.
      if (doc && this.open.docId() === documentId) this.bus.pushActionItemStates(current);
      return false;
    }

    const fingerprint = scheduleFingerprint(item.timing);
    const next: ActionItemStates = { ...current };
    let write: () => Promise<void>;
    if (fingerprint !== null) {
      const state = current[actionItemId];
      const valid =
        occurrenceDueDate !== undefined &&
        isMonthlyDoneState(state) &&
        state.scheduleFingerprint === fingerprint &&
        isValidOccurrenceDueDate(item, state, occurrenceDueDate, new Date());
      if (!valid) {
        if (this.open.docId() === documentId) this.bus.pushActionItemStates(current);
        return false;
      }
      const monthly = state as MonthlyActionItemDoneState;
      const doneAt = new Date().toISOString();
      next[actionItemId] = done
        ? applyDoneOccurrence(monthly, occurrenceDueDate, doneAt)
        : removeDoneOccurrence(monthly, occurrenceDueDate);
      write = () =>
        this.documents.setActionItemDoneOccurrence(
          documentId,
          actionItemId,
          occurrenceDueDate,
          done ? { doneAt } : null,
        );
    } else {
      if (done) next[actionItemId] = { doneAt: new Date().toISOString() };
      else delete next[actionItemId];
      write = () => this.documents.setActionItemStates(documentId, next);
    }

    try {
      await write();
      if (this.open.docId() === documentId) this.bus.pushActionItemStates(next);
      return true;
    } catch (err) {
      console.warn('[done] could not write Action Item state for', documentId, err);
      this.toasts.show({ tone: 'error', title: "Couldn't update the item", body: 'Try again.' });
      // On failure the stored map stands - push it so the Guest rolls back.
      if (this.open.docId() === documentId) this.bus.pushActionItemStates(current);
      return false;
    }
  }

  /**
   * The aggregate row's targeted Occurrence (ADR 0013): Mark done addresses
   * the oldest unfinished Occurrence; aggregate Undo reopens the latest Done
   * Occurrence. Non-monthly items and rows without a valid target have no
   * date - the write path then applies its simple-state or refusal rules.
   */
  private occurrenceTarget(
    documentId: string,
    actionItemId: string,
    done: boolean,
  ): string | undefined {
    const item = this.store
      .extractionsByDocId()
      .get(documentId)
      ?.actionItems.find((i) => i.id === actionItemId);
    if (!item || scheduleFingerprint(item.timing) === null) return undefined;
    const projection = projectActionItem(
      item,
      this.docById(documentId)?.actionItemStates?.[actionItemId],
      new Date(),
    );
    return done
      ? projection.oldestUnfinishedOccurrence?.dueDate
      : projection.latestDoneOccurrence?.dueDate;
  }

  // -- Job queue feeders ----------------------------------------------------

  private sweep(documents: DocumentRecord[] | null): void {
    if (documents === null) return;
    const reads: Promise<void>[] = [];
    for (const doc of documents) {
      if (doc.status !== 'ready' || this.handled.has(doc.id)) continue;
      this.handled.add(doc.id);
      reads.push(this.classify(doc));
    }
    if (this.swept) return;
    this.swept = true;
    void Promise.all(reads).then(() => this.store.markExtractionsLoaded());
  }

  /**
   * One ready Document per load: reads its stored Extraction into the Host's
   * index (ADR 0011) and auto-enqueues when it has none — a
   * recorded failure is never auto-requeued, `running` is never persisted.
   */
  private async classify(doc: DocumentRecord): Promise<void> {
    try {
      const record = await this.extractions.get(doc.id);
      if (record) {
        // Deleted while the read was in flight — never resurrect its entry.
        if (this.docById(doc.id)) {
          this.store.setExtraction(doc.id, record);
          await this.backfillMonthlyActionItemStates(doc.id, record);
        }
        return;
      }
      if (doc.extractionFailure) return;
      if (this.store.extractionJobs().has(doc.id)) return;
      void this.enqueue(doc.id);
    } catch (err) {
      // Release the slot: a transient read failure must not cost the
      // Document its auto-enqueue for the rest of the session.
      this.handled.delete(doc.id);
      console.warn('[extraction] could not check job for', doc.id, err);
    }
  }

  private async retry(doc: DocumentRecord, priority: JobPriority): Promise<void> {
    this.setJobState(doc.id, 'queued');
    try {
      const bytes = await this.documents.getBytes(doc.id);
      // Cancelled while the bytes were in flight (issue #158) — never enqueue.
      if (!this.isQueued(doc.id)) return;
      // Clearing lands only once fresh bytes are in hand — a Storage failure
      // leaves the recorded failure visible.
      if (doc.extractionFailure) {
        this.clearedFailures.set(doc.id, doc.extractionFailure);
        await this.documents.setExtractionFailure(doc.id, null);
        if (!this.isQueued(doc.id)) return;
      }
      this.bus.requestExtraction(toJobDocument(doc), bytes, priority);
    } catch (err) {
      this.clearJobState(doc.id);
      console.warn('[extraction] retry could not enqueue', doc.id, err);
      if (this.batch?.isMember(doc.id)) return this.batch.settled(doc.id, false);
      this.toasts.show({
        tone: 'error',
        title: `Couldn't analyze ${doc.title}`,
        action: { label: 'Try again', run: () => this.retryRequested(doc.id) },
      });
    }
  }

  private async enqueue(documentId: string): Promise<void> {
    const doc = this.docById(documentId);
    if (!doc || doc.status !== 'ready') return;
    this.setJobState(documentId, 'queued');
    try {
      const bytes = await this.documents.getBytes(documentId);
      this.bus.requestExtraction(toJobDocument(doc), bytes);
    } catch (err) {
      this.clearJobState(documentId);
      console.warn('[extraction] could not enqueue job for', documentId, err);
      this.toasts.show({
        tone: 'error',
        title: `Couldn't analyze ${doc.title}`,
        action: { label: 'Try again', run: () => this.retryRequested(documentId) },
      });
    }
  }

  // -- Outcomes --------------------------------------------------------------

  /** Persist at `extractions/current` — atomic replace of the prior Extraction (ADR 0008). */
  private async persist(candidate: ExtractionCandidate): Promise<void> {
    const documentId = candidate.documentId;
    try {
      // Read before the atomic replace: only a stored Outdated Extraction
      // opens the schema-upgrade Done remap below.
      const replaced = await this.extractions.get(documentId);
      await this.extractions.save(documentId, candidate);
      const record =
        (await this.extractions.get(documentId)) ??
        normalizeExtractionRecord({ ...candidate, createdAt: nowTimestamp() });
      if (this.docById(documentId)) this.store.setExtraction(documentId, record);
      this.store.clearExtractionJob(documentId);
      await this.reconcileActionItemStatesOnSave(documentId, record, replaced);
      const doc = this.docById(documentId);
      const member = this.batch?.isMember(documentId) ?? false;
      if (doc && this.open.docId() === documentId) {
        // The adapter already resent INIT_SESSION with the result — mark that
        // resend so the Session refresh dedupes rather than double-sending.
        this.lastSent = {
          documentId,
          documentTitle: doc.title,
          extractionState: 'none',
          extraction: record,
        };
      } else if (!member) {
        this.toasts.show({
          tone: 'success',
          title: `"${doc?.title ?? documentId}" is ready`,
          action: {
            label: 'View',
            run: () => {
              // Resolved at click time — the Document may have been deleted.
              const current = this.docById(documentId);
              if (current) this.open.open({ id: current.id, folderId: current.folderId });
            },
          },
        });
      }
      if (member) this.batch!.settled(documentId, true);
    } catch (err) {
      // A failed Firestore write is a Host-side error, not a Bus concern (#7):
      // nothing is recorded, so the next load re-queues the Document.
      this.clearJobState(documentId);
      console.warn('[extraction] could not persist Extraction for', documentId, err);
      if (this.batch?.isMember(documentId)) return this.batch.settled(documentId, false);
      this.toasts.show({ tone: 'error', title: "Couldn't save the Extraction", body: 'Try again.' });
    }
  }

  private async recordFailure(documentId: string, error: ExtractionError): Promise<void> {
    try {
      await this.documents.setExtractionFailure(documentId, {
        code: error.code,
        message: error.message,
        retryable: error.retryable,
      });
    } catch (err) {
      console.warn('[extraction] could not record job failure for', documentId, err);
    }
  }

  // -- Session flow -----------------------------------------------------------

  private async refreshSession(
    doc: DocumentRecord | null,
    jobState: ExtractionJobState | undefined,
    user: SessionUser | null | undefined,
  ): Promise<void> {
    const seq = ++this.refreshSeq;
    if (doc === null || doc.status !== 'ready' || !user) return;
    const extraction = await this.extractionFor(doc.id);
    if (seq !== this.refreshSeq) return;
    const extractionState = jobState ?? (doc.extractionFailure ? 'failed' : 'none');
    if (
      this.lastSent?.documentId === doc.id &&
      this.lastSent.documentTitle === doc.title &&
      this.lastSent.extractionState === extractionState &&
      this.lastSent.extraction === extraction
    ) {
      return;
    }
    const authToken = await this.auth.idToken();
    if (seq !== this.refreshSeq) return;
    const session: Session = {
      sessionId: `sess-${crypto.randomUUID()}`,
      documentId: doc.id,
      documentTitle: doc.title,
      user,
      authToken,
      extraction,
      extractionState,
      actionItemStates: doc.actionItemStates,
    };
    this.bus.openSession(session);
    this.lastSent = {
      documentId: doc.id,
      documentTitle: doc.title,
      extractionState,
      extraction,
    };
  }

  private async extractionFor(documentId: string): Promise<ExtractionRecord | null> {
    const indexed = untracked(() => this.store.extractionsByDocId().get(documentId));
    if (indexed) return indexed;
    const record = await this.extractions.get(documentId);
    if (record && this.docById(documentId)) this.store.setExtraction(documentId, record);
    return record;
  }

  // -- helpers ----------------------------------------------------------------

  private setJobState(documentId: string, state: ExtractionJobState): void {
    this.store.setExtractionJob(documentId, state);
  }

  private clearJobState(documentId: string): void {
    this.store.clearExtractionJob(documentId);
  }

  private isQueued(documentId: string): boolean {
    return this.store.extractionJobs().get(documentId) === 'queued';
  }

  /**
   * The v2.1 lazy cutover (issue #188, ADR 0013): the first library load
   * that finds a pre-v2.1 Document's Extraction writes canonical monthly
   * state for that one Document, using the backfill day as `trackingFrom`.
   * No server-wide batch exists; Documents without a computable monthly
   * Action Item need no write.
   */
  private async backfillMonthlyActionItemStates(
    documentId: string,
    record: ExtractionRecord,
  ): Promise<void> {
    const doc = this.docById(documentId);
    if (!doc) return;
    const now = new Date();
    const next = reconcileActionItemStates(doc, record, {
      kind: 'lazy-cutover',
      cutover: localIso(now),
      convertedDoneAt: now.toISOString(),
    });
    if (!next) return;
    try {
      await this.documents.setActionItemStates(documentId, next);
    } catch (err) {
      console.warn('[done] could not backfill monthly Action Item states for', documentId, err);
    }
  }

  /**
   * Reconciles persisted state with a newly saved Extraction (issues #188/#189,
   * ADR 0013): unchanged monthly schedules retain sparse history; newly
   * discovered monthly items and changed computability reset to the original
   * Document `createdAt` as their uncapped baseline. Replacing an Outdated
   * Extraction first gives orphaned Done marks the schema-upgrade remap;
   * keys that still do not belong to the new Extraction are then pruned.
   */
  private async reconcileActionItemStatesOnSave(
    documentId: string,
    record: ExtractionRecord,
    replaced: ExtractionRecord | null,
  ): Promise<void> {
    const doc = this.docById(documentId);
    if (!doc) return;
    const next = reconcileActionItemStates(doc, record, { kind: 'document-created', replaced });
    if (!next) return;
    try {
      await this.documents.setActionItemStates(documentId, next);
    } catch (err) {
      console.warn('[done] could not reconcile Action Item states for', documentId, err);
    }
  }

  private docById(documentId: string): DocumentRecord | undefined {
    return this.store.documents()?.find((d) => d.id === documentId);
  }
}

type ActionItemStateReconciliation =
  | { kind: 'document-created'; replaced: ExtractionRecord | null }
  | { kind: 'lazy-cutover'; cutover: string; convertedDoneAt: string };

/**
 * Computes the canonical state map for an Extraction. `document-created`
 * is the Extraction-save path: a schema upgrade first remaps eligible Done
 * marks, ordinary orphan pruning follows, and reset monthly schedules start
 * at the original Document `createdAt`. `lazy-cutover`
 * is the one-time pre-v2.1 library-load path: it starts monthly tracking on
 * the backfill day, converts one exact legacy `doneThrough`, and leaves
 * unrelated keys untouched.
 */
function reconcileActionItemStates(
  doc: DocumentRecord,
  record: ExtractionRecord,
  mode: ActionItemStateReconciliation,
): ActionItemStates | null {
  const current = doc.actionItemStates ?? {};
  const next: ActionItemStates = { ...current };

  if (mode.kind === 'document-created') {
    if (mode.replaced && isOutdatedExtraction(mode.replaced)) {
      carrySchemaUpgradeDoneMarks(next, mode.replaced, record);
    }
    const keep = new Set(record.actionItems.map((item) => item.id));
    for (const id of Object.keys(next)) {
      if (!keep.has(id)) delete next[id];
    }
  }

  for (const item of record.actionItems) {
    const fingerprint = scheduleFingerprint(item.timing);
    const existing = next[item.id];
    if (fingerprint !== null) {
      if (
        isMonthlyDoneState(existing) &&
        existing.scheduleFingerprint === fingerprint
      ) {
        continue;
      }
      const trackingFrom =
        mode.kind === 'lazy-cutover' ? mode.cutover : timestampLocalIso(doc.createdAt);
      next[item.id] = {
        trackingFrom,
        scheduleFingerprint: fingerprint,
        doneOccurrences:
          mode.kind === 'lazy-cutover'
            ? convertedLegacyDoneOccurrences(item, existing, trackingFrom, mode.convertedDoneAt)
            : {},
      };
      continue;
    }

    // A change out of computability resets the item. The legacy watermark is
    // the tell for a pre-v2.1 computable monthly mark; canonical monthly
    // state is the tell for a v2.1 one. Ordinary simple Done state is kept.
    if (existing && (isMonthlyDoneState(existing) || existing.doneThrough !== undefined)) {
      delete next[item.id];
    }
  }

  return sameActionItemStates(current, next) ? null : next;
}

/**
 * The schema-upgrade exception (issue #189, ADR 0013): an orphaned key whose
 * Outdated-Extraction Action Item quotation names exactly one new Action Item
 * moves to that item before pruning. Ambiguity, absence, and Key-Takeaway-only
 * resurfacing all leave the key to prune. `states` is the mutable working copy
 * owned by `reconcileActionItemStates`.
 */
function carrySchemaUpgradeDoneMarks(
  states: ActionItemStates,
  replaced: ExtractionRecord,
  record: ExtractionRecord,
): void {
  const keep = new Set(record.actionItems.map((item) => item.id));
  const replacedById = new Map(replaced.actionItems.map((item) => [item.id, item]));
  for (const [orphanId, state] of Object.entries(states)) {
    if (keep.has(orphanId)) continue;
    const orphanedItem = replacedById.get(orphanId);
    if (!orphanedItem) continue;
    const matches = record.actionItems.filter(
      (item) => item.sourceQuote === orphanedItem.sourceQuote,
    );
    if (matches.length !== 1) continue;
    const target = matches[0]!;
    const carried = schemaUpgradeDoneState(state, target);
    // A state already keyed to the replacement Extraction is authoritative;
    // the older orphan must not overwrite it and then prunes normally.
    if (carried && states[target.id] === undefined) states[target.id] = carried;
  }
}

/** Converts one flat schema-upgrade mark for its unique target; anything else is dropped. */
function schemaUpgradeDoneState(
  state: ActionItemDoneState,
  target: IdentifiedActionItem,
): ActionItemDoneState | null {
  const doneAt = 'doneAt' in state && typeof state.doneAt === 'string' ? state.doneAt : null;
  if (doneAt === null) return null;
  const fingerprint = scheduleFingerprint(target.timing);
  if (fingerprint === null) return { doneAt };

  const dayOfMonth = monthlyDayOfMonth(target);
  const markedAt = new Date(doneAt);
  if (dayOfMonth === undefined || Number.isNaN(markedAt.getTime())) return null;
  const occurrenceDueDate = occurrenceContainingDoneAt(dayOfMonth, markedAt);
  return {
    trackingFrom: occurrenceDueDate,
    scheduleFingerprint: fingerprint,
    doneOccurrences: { [occurrenceDueDate]: { doneAt } },
  };
}

/**
 * The clamped Occurrence whose monthly cycle contains `doneAt`: the current
 * local month's Occurrence when the mark is on or after it, otherwise the
 * previous local month's Occurrence. The containing due date never lies after
 * the mark, so the conversion does not fabricate pre-mark Overdue history.
 */
function occurrenceContainingDoneAt(dayOfMonth: number, doneAt: Date): string {
  const doneIso = localIso(doneAt);
  const currentMonthOccurrence = nextOccurrence(dayOfMonth, `${doneIso.slice(0, 7)}-01`);
  if (doneIso >= currentMonthOccurrence) return currentMonthOccurrence;

  // Noon avoids any time-zone transition ambiguity around local midnight.
  const previousMonth = new Date(doneAt.getFullYear(), doneAt.getMonth() - 1, 1, 12);
  return nextOccurrence(dayOfMonth, localIso(previousMonth));
}

/** Converts only an exact post-cutover legacy watermark; no earlier history is fabricated. */
function convertedLegacyDoneOccurrences(
  item: IdentifiedActionItem,
  state: ActionItemDoneState | undefined,
  cutover: string,
  convertedDoneAt: string,
): MonthlyActionItemDoneState['doneOccurrences'] {
  if (!state || isMonthlyDoneState(state)) return {};
  const doneThrough = state.doneThrough;
  const dayOfMonth = monthlyDayOfMonth(item);
  if (
    doneThrough === undefined ||
    dayOfMonth === undefined ||
    doneThrough < cutover ||
    !isActualClampedOccurrence(dayOfMonth, doneThrough)
  ) {
    return {};
  }
  return {
    [doneThrough]: {
      doneAt: typeof state.doneAt === 'string' ? state.doneAt : convertedDoneAt,
    },
  };
}

function monthlyDayOfMonth(item: IdentifiedActionItem): number | undefined {
  const timing = item.timing;
  return timing.kind === 'RECURRING' && timing.cadence === 'MONTHLY'
    ? timing.dayOfMonth
    : undefined;
}

/** Whether `iso` is the actual clamped Occurrence of its own calendar month. */
function isActualClampedOccurrence(dayOfMonth: number, iso: string): boolean {
  if (!isIsoDateString(iso)) return false;
  return nextOccurrence(dayOfMonth, `${iso.slice(0, 7)}-01`) === iso;
}

function isMonthlyDoneState(
  state: ActionItemDoneState | undefined,
): state is MonthlyActionItemDoneState {
  return (
    state !== undefined &&
    'trackingFrom' in state &&
    typeof state.trackingFrom === 'string' &&
    typeof state.scheduleFingerprint === 'string' &&
    typeof state.doneOccurrences === 'object' &&
    state.doneOccurrences !== null
  );
}

function timestampLocalIso(timestamp: DocumentRecord['createdAt']): string {
  return localIso(new Date(timestamp.seconds * 1000));
}

function localIso(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function isIsoDateString(iso: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return false;
  const date = new Date(`${iso}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === iso;
}

/** Entry-wise equality — snapshots rebuild records, so reference isn't enough. */
function sameActionItemStates(
  a: ActionItemStates | undefined,
  b: ActionItemStates | undefined,
): boolean {
  const left = a ?? {};
  const right = b ?? {};
  const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
  for (const id of keys) {
    const la = left[id];
    const lb = right[id];
    if (!la !== !lb) return false;
    if (la && lb && !sameActionItemState(la, lb)) return false;
  }
  return true;
}

function sameActionItemState(a: ActionItemStates[string], b: ActionItemStates[string]): boolean {
  const aMonthly = 'trackingFrom' in a;
  const bMonthly = 'trackingFrom' in b;
  if (aMonthly !== bMonthly) return false;
  if (aMonthly && bMonthly) {
    if (a.trackingFrom !== b.trackingFrom || a.scheduleFingerprint !== b.scheduleFingerprint) {
      return false;
    }
    const occurrenceKeys = new Set([
      ...Object.keys(a.doneOccurrences),
      ...Object.keys(b.doneOccurrences),
    ]);
    for (const dueDate of occurrenceKeys) {
      if (a.doneOccurrences[dueDate]?.doneAt !== b.doneOccurrences[dueDate]?.doneAt) return false;
    }
    return true;
  }
  return !aMonthly && !bMonthly && a.doneAt === b.doneAt && a.doneThrough === b.doneThrough;
}

function nowTimestamp(): ExtractionRecord['createdAt'] {
  return { seconds: Math.floor(Date.now() / 1000), nanoseconds: 0 };
}

function toJobDocument(doc: DocumentRecord): JobDocument {
  return { documentId: doc.id, documentTitle: doc.title, contentType: doc.contentType };
}
