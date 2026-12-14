import {
  Component,
  computed,
  effect,
  ElementRef,
  inject,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { BatchReanalysis, type BatchCriterion } from '../bus/batch-reanalysis';
import { ExtractionFlow } from '../bus/extraction-flow';
import { provideDocumentData } from '../data/providers';
import type { DocumentRecord } from '../data/document';
import type { FolderRecord } from '../data/folder';
import { MenuViewport } from '../menu-viewport';
import { OpenDocument } from '../open-document';
import { PageFocus } from '../page-focus';
import { Reader } from '../reader/reader';
import { ReminderDialog } from '../reminders/reminder-dialog';
import { Reminders } from '../reminders/reminders';
import { AttentionPanel } from './attention-panel';
import { BatchProgressStrip } from './batch-progress-strip';
import { BatchReanalysisDialog } from './batch-reanalysis-dialog';
import { buildAttentionOverview, readyDocumentsInScope, type AttentionItem } from './attention-overview';
import { documentCountLabel } from './selected-documents';
import { DeleteDialog } from './delete-dialog';
import { DocumentTile, type TileAction } from './document-tile';
import { describeContents } from './folder-contents';
import { FolderDeleteDialog } from './folder-delete-dialog';
import { isItemDrag, type DragItem } from './folder-drag';
import { FolderNameDialog, type FolderNameResult } from './folder-name-dialog';
import { FolderTile, type FolderTileAction } from './folder-tile';
import { FolderTreeView } from './folder-tree';
import { modalSurfaceOpen } from './modal-surface';
import { MoveDialog } from './move-dialog';
import { RenameDialog } from './rename-dialog';
import { SearchResults } from './search-results';
import { LibrarySelectionBar } from './selection-bar';
import { SelectionDeleteDialog } from './selection-delete-dialog';
import { buildSearchResults, type DocumentSearchResult } from './library-search';
import { UploadDialog } from './upload-dialog';
import { LibraryStore } from './library.store';

/** Typing settles this long before the query lands in `?q=` (issue #121). */
const SEARCH_DEBOUNCE_MS = 200;

type DialogState =
  | { kind: 'upload' }
  | { kind: 'rename'; doc: DocumentRecord }
  | { kind: 'move'; doc: DocumentRecord }
  | { kind: 'delete'; doc: DocumentRecord }
  | { kind: 'new-folder' }
  | { kind: 'rename-folder'; folder: FolderRecord }
  | { kind: 'move-folder'; folder: FolderRecord }
  | { kind: 'delete-folder'; folder: FolderRecord }
  | { kind: 'reanalyze' }
  | { kind: 'reanalyze-selected' }
  | { kind: 'move-selected'; documents: readonly DocumentRecord[] }
  | { kind: 'delete-selected'; documents: readonly DocumentRecord[] }
  | null;

/**
 * The Files-style Document library (issues #28, #29): tile grid + toolbar over
 * the live Firestore feed, drop-to-upload on the grid, the per-state ⋮ menus,
 * the dialogs, and (issue #33) the sidebar Folder tree, Folder tiles and
 * drag-to-file. The URL's Folder filters the grid.
 *
 * While a Document is open, this renders the `app-reader` split view: the
 * pdf.js viewer left, the Guest insights panel right (ADR 0002).
 */
@Component({
  selector: 'app-library',
  templateUrl: './library.html',
  styleUrls: ['./library.scss', './search-field.scss'],
  imports: [
    AttentionPanel,
    BatchProgressStrip,
    BatchReanalysisDialog,
    DocumentTile,
    FolderTile,
    FolderTreeView,
    Reader,
    UploadDialog,
    RenameDialog,
    MoveDialog,
    DeleteDialog,
    FolderNameDialog,
    FolderDeleteDialog,
    ReminderDialog,
    SearchResults,
    LibrarySelectionBar,
    SelectionDeleteDialog,
    MenuViewport,
  ],
  host: {
    '(document:keydown.escape)': 'onEscape()',
    '(document:keydown)': 'onGlobalKeydown($event)',
    '[class.reading]': 'openDocument.docId() !== null',
    // Desktop: the card makes room for the floating insights lane beside it.
    '[class.lane-open]': 'openDocument.docId() !== null && !openDocument.insightsLaneHidden()',
    // Mobile: the collapsed toolbar field expands while searching (#121).
    '[class.search-open]': 'searchOpen() || searching()',
    // Mobile: the field is open but idle — the content area prompts for
    // input instead of competing with the whole library (#121).
    '[class.search-idle]': 'searchOpen() && !searching()',
  },
  // The data layer is scoped to the signed-in session: this component only
  // exists inside the auth gate's signed-in branch.
  providers: [...provideDocumentData(), ExtractionFlow, BatchReanalysis, Reminders],
})
export class Library {
  protected readonly store = inject(LibraryStore);
  protected readonly reminders = inject(Reminders);
  protected readonly dialog = signal<DialogState>(null);
  // Instantiating starts Session flow + Extraction Job orchestration for
  // the signed-in session (issue #31); it self-attaches to the Bus, and the
  // tile's ⋮ Retry analysis routes through it (issue #32).
  protected readonly flow = inject(ExtractionFlow);
  protected readonly batch = inject(BatchReanalysis);

  /** Batch re-analysis criteria over the browsed Folder's subtree (issue #159). */
  private readonly scopeCandidates = computed(() =>
    this.batch.candidates(this.openDocument.folderId()),
  );
  protected readonly batchCandidates = computed(() => this.scopeCandidates()());

  /** A batch is running, or a cancelled one is finishing its current member. */
  protected readonly batchBusy = computed(
    () => this.batch.progress().running || this.batch.finishing(),
  );

  /** The meta-line nudge's count — hidden (0) while a batch is busy. */
  protected readonly outdatedCount = computed(() =>
    this.batchBusy() ? 0 : (this.batchCandidates()?.outdated.length ?? 0),
  );

  /**
   * Library selection (issue #193): explicit, transient, Document-only
   * membership drawn from the ready Documents visible in the current grid.
   * The set never persists through navigation, search, or reload.
   */
  protected readonly selecting = signal(false);
  protected readonly picked = signal<ReadonlySet<string>>(new Set());

  /** The selectable pool: ready Documents visible directly in this grid. */
  protected readonly selectableDocuments = computed(() =>
    (this.store.visible() ?? []).filter((doc) => doc.status === 'ready'),
  );

  /** Picked members in current-grid order; live pruning keeps this aligned. */
  protected readonly selectedDocuments = computed(() =>
    this.selectableDocuments().filter((doc) => this.picked().has(doc.id)),
  );
  protected readonly documentCountLabel = documentCountLabel;

  /** Visible Re-analyze-eligible Outdated Extractions — the helper's replacement set. */
  protected readonly visibleOutdated = computed(() => {
    const visible = new Set(this.selectableDocuments().map((doc) => doc.id));
    return (this.batchCandidates()?.outdated ?? []).filter((doc) => visible.has(doc.id));
  });

  /**
   * The live eligible/excluded split for the confirmation. Although
   * `selectionEligibility` returns a plain object, it reads signals; inside
   * this computed those reads stay reactive and are recomputed on confirmation.
   */
  protected readonly selectedSplit = computed(() => {
    if (!this.selecting()) return null;
    return this.batch.selectionEligibility(this.selectedDocuments().map((doc) => doc.id));
  });

  /** The Folder attention overview (issue #120): Action Items under the browsed Folder, deep. */
  protected readonly attention = computed(() =>
    buildAttentionOverview({
      scoped: this.scoped(),
      extractions: this.store.extractionsByDocId(),
      today: new Date(),
    }),
  );

  private readonly scoped = computed(() =>
    this.scopedDocuments(this.openDocument.folderId()),
  );

  /** "Reading n of m documents…" while the Extraction index is still loading. */
  protected readonly reading = computed(() => {
    if (this.store.extractionsLoaded()) return null;
    // While searching, the honest denominator is the search's own scope.
    const scope =
      this.searching() && this.openDocument.searchScope() === 'all'
        ? null
        : this.openDocument.folderId();
    const scoped = this.scopedDocuments(scope);
    const index = this.store.extractionsByDocId();
    return { read: scoped.filter(({ doc }) => index.has(doc.id)).length, total: scoped.length };
  });

  private scopedDocuments(scopeFolderId: string | null) {
    return readyDocumentsInScope(
      this.store.documents() ?? [],
      this.store.folders() ?? [],
      scopeFolderId,
    );
  }

  protected readonly dropHover = signal(false);
  protected readonly openDocument = inject(OpenDocument);
  private readonly pageFocus = inject(PageFocus);
  protected readonly describeContents = describeContents;
  protected readonly title = computed(
    () => this.store.folderById(this.openDocument.folderId())?.name ?? 'Documents',
  );

  /**
   * Inside a Folder, the ‹ affordance's target — the Folder's own parent
   * (issue #55). `undefined` at root — or while the Folder's record hasn't
   * resolved — where the affordance doesn't show; `null` = the way up is
   * Documents. The sidebar tree that desktop navigates with is hidden on
   * mobile, so this is the way back up a level.
   */
  protected readonly backTarget = computed<string | null | undefined>(() => {
    const folderId = this.openDocument.folderId();
    if (folderId === null) return undefined;
    return this.store.folderById(folderId)?.parentId;
  });

  /** The ‹ affordance's label — the parent Folder's name, Documents at top level. */
  protected readonly backLabel = computed(() => {
    const target = this.backTarget();
    return target ? (this.store.folderById(target)?.name ?? 'Folder') : 'Documents';
  });

  protected back(): void {
    const target = this.backTarget();
    if (target !== undefined) this.openFolder(target);
  }

  /**
   * Library search (issue #121): the toolbar field's query lives in the URL
   * as `?q=` — typing calls `OpenDocument.search` (debounced; the field
   * answers at two characters), browser back out of a result lands on the
   * same results, and a deep link searches immediately. Scope defaults to
   * the browsed Folder's subtree; the "All documents" pill widens it
   * (`?scope=all`, so the round-trip restores it too). `/` and Cmd/Ctrl+K
   * focus the field.
   */
  /**
   * The mobile field's expanded state — the magnifier swaps it in for the
   * title; navigation and blur collapse it back (issue #121). Desktop
   * ignores it — the field is always out there.
   */
  protected readonly searchOpen = signal(false);
  private readonly searchBox = viewChild<ElementRef<HTMLInputElement>>('searchBox');
  private searchTimer: ReturnType<typeof setTimeout> | undefined;

  protected readonly query = computed(() => this.openDocument.query() ?? '');
  protected readonly searching = computed(() => this.query().trim().length >= 2);

  protected readonly results = computed(() => {
    if (!this.searching()) return null;
    return buildSearchResults({
      query: this.query(),
      documents: this.store.documents() ?? [],
      folders: this.store.folders() ?? [],
      extractions: this.store.extractionsByDocId(),
      scopeFolderId:
        this.openDocument.searchScope() === 'all' ? null : this.openDocument.folderId(),
      browsedFolderId: this.openDocument.folderId(),
    });
  });

  constructor() {
    // A query arriving via deep link or browser back fills the field.
    effect(() => {
      const box = this.searchBox()?.nativeElement;
      const q = this.query();
      if (box && box.value !== q) box.value = q;
    });
    // The component instance is reused across Folders and reader mounts, so
    // `searchOpen` would otherwise outlive the tap that set it — navigation
    // collapses the expanded field back to the magnifier.
    effect(() => {
      this.openDocument.folderId();
      this.openDocument.docId();
      this.searchOpen.set(false);
    });
    // Navigation, opening a Document, or a URL query change leaves selection
    // mode and drops the transient pick (issue #193). Typing exits earlier in
    // `onSearchInput`; this covers deep links and browser navigation too.
    effect(() => {
      this.openDocument.folderId();
      this.openDocument.docId();
      this.openDocument.query();
      this.exitSelection();
    });
    // Live library updates prune members that leave the current grid or cease
    // to be ready. Nothing is ever added silently.
    effect(() => {
      const pool = new Set(this.selectableDocuments().map((doc) => doc.id));
      const picked = this.picked();
      if ([...picked].every((id) => pool.has(id))) return;
      this.picked.set(new Set([...picked].filter((id) => pool.has(id))));
    });
    // The /doc/<id> deep link (issue #122) resolves here where the Document
    // feed lives: the cited page rides PageFocus into the reader once the
    // PDF loads, and the URL rewrites to the canonical Folder form.
    effect(() => {
      const link = this.openDocument.deepLink();
      const documents = this.store.documents();
      if (link === null || documents === null) return;
      const doc = documents.find((d) => d.id === link.documentId && d.status === 'ready');
      if (!doc) {
        this.openDocument.deepLinkMissed();
        return;
      }
      if (link.page !== null) this.pageFocus.showOnceOpen(doc.id, { page: link.page });
      this.openDocument.landDeepLink(doc, link);
    });
  }

  /** `/` and Cmd/Ctrl+K focus the field — except inside fields and dialogs. */
  protected onGlobalKeydown(event: KeyboardEvent): void {
    const shortcut =
      (event.key === '/' && !event.ctrlKey && !event.metaKey && !event.altKey) ||
      (event.key.toLowerCase() === 'k' && (event.ctrlKey || event.metaKey));
    if (
      !shortcut ||
      event.defaultPrevented ||
      this.dialog() !== null ||
      this.reminders.draft() !== null ||
      modalSurfaceOpen()
    ) {
      return;
    }
    const target = event.target;
    if (
      target instanceof HTMLElement &&
      (target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName))
    ) {
      return;
    }
    // The field doesn't render while a Document is open — nothing to focus.
    const box = this.searchBox()?.nativeElement;
    if (!box) return;
    event.preventDefault();
    this.searchOpen.set(true);
    box.focus();
    box.select();
  }

  /** Debounced — a `?q=` rewrite per keystroke would spam the router. */
  protected onSearchInput(event: Event): void {
    if (this.selecting()) this.exitSelection();
    const value = (event.target as HTMLInputElement).value;
    clearTimeout(this.searchTimer);
    this.searchTimer = setTimeout(() => this.openDocument.search(value), SEARCH_DEBOUNCE_MS);
  }

  /** Escape clears the query; pressed again it collapses the field (mobile). */
  protected onSearchEscape(): void {
    clearTimeout(this.searchTimer);
    if (this.query().trim().length > 0) this.openDocument.search('');
    else this.searchOpen.set(false);
  }

  protected clearSearch(): void {
    clearTimeout(this.searchTimer);
    this.openDocument.search('');
    this.searchBox()?.nativeElement.focus();
  }

  /** The mobile magnifier: expands the collapsed field and focuses it. */
  protected revealSearch(): void {
    this.searchOpen.set(true);
    // The field is display:none until the class lands — focus after the frame.
    setTimeout(() => this.searchBox()?.nativeElement.focus());
  }

  /** The mobile ✕ — the empty field's close affordance (desktop has Escape). */
  protected closeSearch(): void {
    clearTimeout(this.searchTimer);
    this.searchOpen.set(false);
  }

  /**
   * Focus leaving the field collapses it (mobile) — unless it moved to
   * another control inside it (the scope pill, the clear button) or a query
   * is still active, in which case the field is showing real state.
   */
  protected onSearchFocusOut(event: FocusEvent): void {
    const into = event.relatedTarget;
    if (into instanceof Node && (event.currentTarget as HTMLElement).contains(into)) return;
    if (!this.searching()) this.searchOpen.set(false);
  }

  /** A Folder row browses it; a Document row opens at its cited passage when the match carried one. */
  protected openSearchResult(result: DocumentSearchResult): void {
    if (result.focus) this.store.openAt(result.doc.id, result.focus);
    else this.store.open(result.doc.id);
  }

  /**
   * The + affordance's menu (issue #59): on phone widths the toolbar's two
   * creation verbs — upload and New folder — collapse into this one menu,
   * leaving the navigation row just ‹ parent and +.
   */
  protected readonly addMenuOpen = signal(false);

  protected toggleAddMenu(): void {
    this.addMenuOpen.update((open) => !open);
  }

  protected closeAddMenu(): void {
    this.addMenuOpen.set(false);
  }

  protected pickAdd(kind: 'upload' | 'new-folder'): void {
    this.addMenuOpen.set(false);
    this.dialog.set(kind === 'upload' ? { kind: 'upload' } : { kind: 'new-folder' });
  }

  /** The toolbar ⋯ overflow menu (issue #159), desktop and phone. */
  protected readonly moreMenuOpen = signal(false);

  protected toggleMoreMenu(): void {
    this.moreMenuOpen.update((open) => !open);
  }

  protected closeMoreMenu(): void {
    this.moreMenuOpen.set(false);
  }

  /** ⋯ → Re-analyze documents, or the meta-line nudge. */
  protected openReanalyze(): void {
    this.moreMenuOpen.set(false);
    if (!this.batchBusy()) this.dialog.set({ kind: 'reanalyze' });
  }

  protected startBatch(criterion: BatchCriterion): void {
    this.dialog.set(null);
    this.batch.start(this.openDocument.folderId(), criterion);
  }

  /** ⋯ → Select documents; a tile's ⋯ → Select pre-picks that Document. */
  protected enterSelection(doc?: DocumentRecord): void {
    if (this.selecting() || this.searching()) return;
    this.moreMenuOpen.set(false);
    this.selecting.set(true);
    const prePick =
      doc && this.selectableDocuments().some((candidate) => candidate.id === doc.id)
        ? new Set([doc.id])
        : new Set<string>();
    this.picked.set(prePick);
  }

  protected toggleSelection(doc: DocumentRecord): void {
    if (!this.selecting() || doc.status !== 'ready') return;
    const next = new Set(this.picked());
    if (!next.delete(doc.id)) next.add(doc.id);
    this.picked.set(next);
  }

  protected removeSelection(documentId: string): void {
    const next = new Set(this.picked());
    next.delete(documentId);
    this.picked.set(next);
  }

  /** Helpers replace the pick rather than unioning into it (issue #193). */
  protected selectAllInView(): void {
    this.picked.set(new Set(this.selectableDocuments().map((doc) => doc.id)));
  }

  protected selectOutdatedInView(): void {
    this.picked.set(new Set(this.visibleOutdated().map((doc) => doc.id)));
  }

  protected clearSelection(): void {
    this.picked.set(new Set());
  }

  /** The Cancel affordance leaves the mode and drops the transient pick. */
  protected cancelSelection(): void {
    this.exitSelection();
  }

  /**
   * Every exit path funnels here. Navigation/search effects call it too, so
   * the dialog read stays untracked — otherwise opening the confirmation
   * would immediately re-run the navigation effect and close itself.
   */
  private exitSelection(): void {
    this.selecting.set(false);
    this.picked.set(new Set());
    const dialog = untracked(() => this.dialog());
    if (
      dialog?.kind === 'reanalyze-selected' ||
      dialog?.kind === 'move-selected' ||
      dialog?.kind === 'delete-selected'
    ) {
      this.dialog.set(null);
    }
  }

  /** Escape exits selection mode, except while a modal is interpreting it as Cancel. */
  protected onEscape(): void {
    this.closeAddMenu();
    this.closeMoreMenu();
    if (this.dialog() !== null || this.reminders.draft() !== null || modalSurfaceOpen()) return;
    if (this.selecting()) this.exitSelection();
  }

  /** The selection pill/sheet's Re-analyze action opens the confirmation. */
  protected openSelectedReanalyze(): void {
    if (
      this.selectedDocuments().length === 0 ||
      this.batchBusy() ||
      this.batchCandidates() === null
    ) {
      return;
    }
    this.dialog.set({ kind: 'reanalyze-selected' });
  }

  /**
   * Accepted starts exit the mode; a refused start only closes the dialog and
   * leaves the hand-picked set intact for another attempt (issue #193).
   */
  protected startSelectedBatch(): void {
    const documentIds = this.selectedDocuments().map((doc) => doc.id);
    const started = this.batch.startSelected(documentIds);
    this.dialog.set(null);
    if (started) this.exitSelection();
  }

  /** The selection pill/sheet's Move action opens the shared Folder picker. */
  protected openSelectedMove(): void {
    const documents = [...this.selectedDocuments()];
    if (documents.length === 0) return;
    this.dialog.set({ kind: 'move-selected', documents });
  }

  /** The selection pill/sheet's Delete action opens the collective confirmation. */
  protected openSelectedDelete(): void {
    const documents = [...this.selectedDocuments()];
    if (documents.length === 0) return;
    this.dialog.set({ kind: 'delete-selected', documents });
  }

  /**
   * The picker is Move's only confirmation. Committing exits selection mode
   * immediately; the store's best-effort operation reports one aggregate
   * outcome when the writes settle. Picking the current Folder is disabled in
   * the picker and remains a no-op here if a stale commit slips through.
   */
  protected moveSelected(targetFolderId: string | null): void {
    const state = this.dialog();
    if (state?.kind !== 'move-selected') return;
    if (targetFolderId === this.openDocument.folderId()) return;
    const documentIds = state.documents.map((doc) => doc.id);
    this.dialog.set(null);
    this.exitSelection();
    void this.store.moveDocuments(documentIds, targetFolderId);
  }

  /** Accepted collective Delete exits selection mode and runs best-effort. */
  protected deleteSelected(): void {
    const state = this.dialog();
    if (state?.kind !== 'delete-selected') return;
    const documentIds = state.documents.map((doc) => doc.id);
    this.dialog.set(null);
    this.exitSelection();
    void this.store.deleteDocuments(documentIds);
  }

  protected openUpload(): void {
    this.dialog.set({ kind: 'upload' });
  }

  protected onPicked(picked: { files: File[]; folderId: string | null }): void {
    this.dialog.set(null);
    this.store.uploadFiles(picked.files, picked.folderId);
  }

  protected onFolderAction(folder: FolderRecord, action: FolderTileAction): void {
    switch (action) {
      case 'rename':
        this.dialog.set({ kind: 'rename-folder', folder });
        break;
      case 'move':
        this.dialog.set({ kind: 'move-folder', folder });
        break;
      case 'delete':
        this.dialog.set({ kind: 'delete-folder', folder });
        break;
      case 'retry-delete':
        void this.store.retryFolderDelete(folder.id);
        break;
    }
  }

  protected openAttentionItem(item: AttentionItem): void {
    this.store.openAt(
      item.documentId,
      item.page ? { page: item.page, quote: item.sourceQuote } : undefined,
    );
  }

  /** A row's aggregate or expanded per-Occurrence Done action (issues #144/#191) — the flow owns the write and the toast. */
  protected toggleDone(item: AttentionItem, done: boolean, occurrenceDueDate?: string): void {
    void this.flow.setActionItemDone(item.documentId, item.id, done, occurrenceDueDate);
  }

  protected openFolder(folderId: string | null): void {
    this.openDocument.openFolder(folderId);
  }

  protected onItemDropped(item: DragItem, targetId: string | null): void {
    void this.store.dropItem(item, targetId);
  }

  protected newFolderTaken = (name: string): boolean =>
    this.store.nameTaken(this.openDocument.folderId(), name);

  protected renameTaken(folder: FolderRecord): (name: string) => boolean {
    return (name) => this.store.nameTaken(folder.parentId, name, folder.id);
  }

  protected onFolderNamed(result: FolderNameResult): void {
    const state = this.dialog();
    this.closeDialog();
    if (state?.kind === 'new-folder') void this.store.createFolder(result);
    else if (state?.kind === 'rename-folder') void this.store.renameFolder(state.folder.id, result.name);
  }

  protected onTileAction(doc: DocumentRecord, action: TileAction): void {
    switch (action) {
      case 'select':
        this.enterSelection(doc);
        break;
      case 'cancel-upload':
        this.store.cancelUpload(doc.id);
        break;
      case 'retry-upload':
        this.store.retryUpload(doc.id);
        break;
      case 'remove':
        void this.store.removeFailed(doc.id);
        break;
      case 'retry-delete':
        void this.store.retryDelete(doc.id);
        break;
      case 'rename':
        this.dialog.set({ kind: 'rename', doc });
        break;
      case 'move':
        this.dialog.set({ kind: 'move', doc });
        break;
      case 'download':
        void this.store.download(doc.id);
        break;
      case 'retry-extraction':
        this.flow.retryRequested(doc.id);
        break;
      case 'delete':
        this.dialog.set({ kind: 'delete', doc });
        break;
    }
  }

  /** Drop-to-retry: the first dropped file retries under the same documentId. */
  protected onTileDropped(doc: DocumentRecord, files: File[]): void {
    if (files[0]) this.store.retryWithFile(doc.id, files[0]);
  }

  /** Files dropped on the grid upload into the current Folder (root, #28). */
  protected onGridDrop(event: DragEvent): void {
    event.preventDefault();
    this.dropHover.set(false);
    if (this.selecting() || !event.dataTransfer?.files.length) return;
    this.store.uploadFiles(event.dataTransfer?.files ?? []);
  }

  protected onGridDragOver(event: DragEvent): void {
    // Selection mode suspends drop-to-upload; in-app item drags aren't uploads.
    if (this.selecting() || isItemDrag(event)) return;
    event.preventDefault();
    this.dropHover.set(true);
  }

  protected onGridDragLeave(event: DragEvent): void {
    const grid = event.currentTarget as HTMLElement;
    if (!grid.contains(event.relatedTarget as Node | null)) this.dropHover.set(false);
  }

  protected closeDialog(): void {
    this.dialog.set(null);
  }
}
