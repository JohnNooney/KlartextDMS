import {
  Component,
  Injectable,
  ViewEncapsulation,
  computed,
  effect,
  inject,
  isDevMode,
  output,
  signal,
} from '@angular/core';
import { ActivatedRoute, Router } from '@angular/router';
import { BatchReanalysis, documentCount } from '../bus/batch-reanalysis';
import { ExtractionFlow } from '../bus/extraction-flow';
import type { DocumentRecord } from '../data/document';
import type { FolderRecord } from '../data/folder';
import { OpenDocument } from '../open-document';
import { Reminders } from '../reminders/reminders';
import { ToastService } from '../toasts/toast.service';
import { AttentionPanel } from './attention-panel';
import {
  buildAttentionOverview,
  readyDocumentsInScope,
  type AttentionItem,
} from './attention-overview';
import { DocumentTile, type TileAction } from './document-tile';
import type { DragItem } from './folder-drag';
import { describeContents } from './folder-contents';
import { FolderTile, type FolderTileAction } from './folder-tile';
import { ModalSurface } from './modal-surface';
import { MoveDialog } from './move-dialog';
import { LibraryStore } from './library.store';

export type SelectionVariant = 'A' | 'B' | 'C' | 'D';

interface SelectionVariantInfo {
  key: SelectionVariant;
  name: string;
}

/**
 * PROTOTYPE (issue #176) — three takes on the Library selection mode,
 * switched via `?variant=` and the floating bar. Behavioral reference only;
 * none of this ships.
 *
 * - **A — Toolbar morph.** A `Select` affordance (toolbar button on desktop,
 *   ⋯ item on both) enters an explicit mode: the toolbar swaps for a
 *   selection header (count, helpers, actions, Done); phones move the
 *   actions to a bottom bar. Tiles toggle; dragging and ⋯ are suspended.
 * - **B — Ambient checks.** No mode. Each ready tile carries a corner
 *   checkbox — hover-revealed on desktop, faintly visible on touch. The
 *   first check opens a floating action bar. Tile click still opens the
 *   Document; dragging and ⋯ are untouched.
 * - **C — Selection rail.** ⋯ → "Select documents" enters the mode and opens
 *   a right rail listing the hand-picked set with per-item remove; phones
 *   collapse it to a bottom chip. Tiles toggle; dragging and ⋯ suspended.
 * - **D — Bottom pill.** C's mode, but the desktop chrome is a centred
 *   floating pill (count · helpers · actions · Done); the picked set expands
 *   as a popover above it instead of a permanent rail. Phones keep C's
 *   collapsed chip → sheet.
 */
const VARIANTS: readonly SelectionVariantInfo[] = [
  { key: 'A', name: 'Toolbar morph' },
  { key: 'B', name: 'Ambient checks' },
  { key: 'C', name: 'Selection rail' },
  { key: 'D', name: 'Bottom pill' },
];

/** Above this many members the re-analyze dialog warns about quota (#159). */
const LARGE_BATCH = 50;

/**
 * The Library selection's state (#160): an explicit, transient set of
 * hand-picked `ready` Documents from the current grid — never Folders,
 * never Documents outside the view.
 */
@Injectable()
export class SelectionProto {
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly store = inject(LibraryStore);
  private readonly openDocument = inject(OpenDocument);
  private readonly batch = inject(BatchReanalysis);

  readonly variants = VARIANTS;
  readonly variant = signal<SelectionVariant>('A');

  /** Explicit selection mode — variants A and C; B is modeless. */
  readonly selecting = signal(false);
  /** The picked Document ids. */
  readonly picked = signal<ReadonlySet<string>>(new Set());
  /** The open bulk-action confirmation, if any. Cancelling keeps the pick. */
  readonly dialog = signal<'reanalyze' | 'move' | 'delete' | null>(null);
  /** Variant C's phone sheet starts collapsed behind its tab. */
  readonly railExpanded = signal(false);

  /** Selectable pool: `ready` Document tiles in the current grid (#160). */
  readonly selectable = computed(() =>
    (this.store.visible() ?? []).filter((d) => d.status === 'ready'),
  );

  /** Criteria candidates over the browsed Folder's subtree (#159/#160). */
  readonly candidates = computed(() =>
    this.batch.candidates(this.openDocument.folderId())(),
  );

  /** Re-analyze-eligible grid members: stored Extraction or recorded failure, none queued/running (#160). */
  readonly eligible = computed(() => {
    const visible = new Set(this.selectable().map((d) => d.id));
    return (this.candidates()?.all ?? []).filter((d) => visible.has(d.id));
  });
  private readonly eligibleIds = computed(() => new Set(this.eligible().map((d) => d.id)));

  /** Grid members whose Extraction is an Outdated Extraction — the "Select outdated" helper. */
  readonly outdated = computed(() => {
    const visible = new Set(this.selectable().map((d) => d.id));
    return (this.candidates()?.outdated ?? []).filter((d) => visible.has(d.id));
  });

  readonly selectedDocs = computed(() =>
    this.selectable().filter((d) => this.picked().has(d.id)),
  );
  readonly selectedEligible = computed(() =>
    this.selectedDocs().filter((d) => this.eligibleIds().has(d.id)),
  );
  /** Picked members Re-analyze skips — disclosed, never blocking (#160). */
  readonly excludedCount = computed(
    () => this.selectedDocs().length - this.selectedEligible().length,
  );
  /** Picked members carrying Done marks — the dialog's warning (#160). */
  readonly withDone = computed(
    () =>
      this.selectedEligible().filter(
        (d) => Object.keys(d.actionItemStates ?? {}).length > 0,
      ).length,
  );

  readonly count = computed(() => this.picked().size);
  readonly largeBatch = LARGE_BATCH;

  readonly variantName = computed(
    () => VARIANTS.find((v) => v.key === this.variant())?.name ?? '',
  );

  // ---- Variant chrome -------------------------------------------------

  /** A: the library toolbar swaps for the selection header. */
  readonly morphsToolbar = computed(() => this.variant() === 'A' && this.selecting());
  /** The rail — C's desktop rail and phone sheet; D's phone chrome too (CSS hides it on D's desktop). */
  readonly railOpen = computed(
    () => (this.variant() === 'C' || this.variant() === 'D') && this.selecting(),
  );
  /** D: the centred floating pill — C's chrome minus the rail. */
  readonly pillOpen = computed(() => this.variant() === 'D' && this.selecting());
  /** The bottom action bar — B whenever a pick exists; A's phone row (CSS hides it on desktop). */
  readonly barOpen = computed(
    () =>
      (this.variant() === 'B' && this.count() > 0) ||
      (this.variant() === 'A' && this.selecting()),
  );
  /** Any bottom-of-screen selection chrome — the scroll area pads for it. */
  readonly chromeOpen = computed(() => this.barOpen() || this.pillOpen());
  /** Tiles toggle instead of opening and stop dragging — the explicit modes. */
  readonly modal = computed(() => this.selecting() && this.variant() !== 'B');
  /** ⋯ → "Select documents": A's phone entry, C's and D's only entry. */
  readonly menuEntry = computed(() => this.variant() !== 'B');
  /** The desktop toolbar button — A's and D's header entry. */
  readonly selectButton = computed(() => this.variant() === 'A' || this.variant() === 'D');

  constructor() {
    const v = this.route.snapshot.queryParamMap.get('variant');
    if (VARIANTS.some(({ key }) => key === v)) this.variant.set(v as SelectionVariant);
    // Folder navigation, search, and opening a Document leave the mode and
    // drop the pick (#160).
    effect(() => {
      this.openDocument.folderId();
      this.openDocument.docId();
      this.openDocument.query();
      this.exit();
    });
    // Live updates prune picks that leave the grid or cease to be ready;
    // members are never added silently (#160).
    effect(() => {
      const pool = new Set(this.selectable().map((d) => d.id));
      const picked = this.picked();
      if ([...picked].every((id) => pool.has(id))) return;
      this.picked.set(new Set([...picked].filter((id) => pool.has(id))));
    });
  }

  isPicked(id: string): boolean {
    return this.picked().has(id);
  }

  /**
   * A ready tile offers a checkbox — always inside a mode; ambient (the
   * item-level entry) in B and D.
   */
  checkable(doc: DocumentRecord): boolean {
    const ambient = this.variant() === 'B' || this.variant() === 'D';
    return doc.status === 'ready' && (ambient || this.selecting());
  }

  /** An ambient check on a tile is also the per-item entry into the mode (D). */
  check(doc: DocumentRecord): void {
    if (!this.selecting() && this.variant() !== 'B') this.enter();
    this.toggle(doc);
  }

  enter(): void {
    this.selecting.set(true);
    this.railExpanded.set(false);
  }

  exit(): void {
    this.selecting.set(false);
    this.picked.set(new Set());
    this.dialog.set(null);
  }

  toggle(doc: DocumentRecord): void {
    if (doc.status !== 'ready') return;
    const next = new Set(this.picked());
    if (next.has(doc.id)) next.delete(doc.id);
    else next.add(doc.id);
    this.picked.set(next);
  }

  /** Replace the pick with every selectable grid member (#160). */
  selectAll(): void {
    this.picked.set(new Set(this.selectable().map((d) => d.id)));
  }

  /** Replace the pick with the grid's Re-analyze-eligible Outdated Extractions (#160). */
  selectOutdated(): void {
    this.picked.set(new Set(this.outdated().map((d) => d.id)));
  }

  clear(): void {
    this.picked.set(new Set());
  }

  /** Escape: B clears the pick, A/C leave the mode. Surfaces close themselves. */
  escape(): void {
    if (this.dialog() !== null) return;
    if (this.variant() === 'B') this.clear();
    else this.exit();
  }

  /** An accepted bulk action exits the mode and clears the pick (#160). */
  accepted(): void {
    this.dialog.set(null);
    this.exit();
  }

  setVariant(variant: SelectionVariant): void {
    this.variant.set(variant);
    // Carry the pick across variants for a like-for-like comparison; modal
    // variants re-enter their mode when a pick exists.
    this.selecting.set(variant !== 'B' && this.count() > 0);
    void this.router.navigate([], {
      queryParams: { variant },
      queryParamsHandling: 'merge',
      replaceUrl: true,
    });
  }
}

@Component({
  selector: 'app-selection-prototype',
  templateUrl: './selection-prototype.html',
  // None: the prototype styles reach into the real tiles it wraps.
  encapsulation: ViewEncapsulation.None,
  styleUrls: [
    './selection-prototype.scss',
    './selection-pill.scss',
    './dialogs.scss',
    './batch-reanalysis-dialog.scss',
  ],
  imports: [AttentionPanel, DocumentTile, FolderTile, ModalSurface, MoveDialog],
  host: {
    '(document:keydown.escape)': 'sel.escape()',
    '(document:keydown)': 'onKeydown($event)',
  },
})
export class SelectionPrototype {
  protected readonly sel = inject(SelectionProto);
  protected readonly store = inject(LibraryStore);
  protected readonly openDocument = inject(OpenDocument);
  protected readonly reminders = inject(Reminders);
  private readonly batch = inject(BatchReanalysis);
  private readonly flow = inject(ExtractionFlow);
  private readonly toasts = inject(ToastService);
  protected readonly describeContents = describeContents;
  protected readonly documentCount = documentCount;
  protected readonly devMode = isDevMode();

  /** Up to the library — the real dialogs and store calls stay its job. */
  readonly tileAction = output<{ doc: DocumentRecord; action: TileAction }>();
  readonly tileDropped = output<{ doc: DocumentRecord; files: File[] }>();
  readonly itemDropped = output<{ item: DragItem; targetId: string | null }>();
  readonly folderAction = output<{ folder: FolderRecord; action: FolderTileAction }>();
  readonly reanalyzeRequested = output<void>();

  protected readonly listOpen = signal(false);
  protected readonly deleteListOpen = signal(false);
  /** Variant D's picked-set popover above the pill. */
  protected readonly setListOpen = signal(false);
  protected readonly batchBusy = computed(
    () => this.batch.progress().running || this.batch.finishing(),
  );

  /** The meta-line nudge's subtree-wide count — hidden while a batch runs. */
  protected readonly outdatedNudge = computed(() =>
    this.batchBusy() ? 0 : (this.sel.candidates()?.outdated.length ?? 0),
  );

  // The attention overview's inputs, wired the way the library wires them.
  private readonly scoped = computed(() =>
    readyDocumentsInScope(
      this.store.documents() ?? [],
      this.store.folders() ?? [],
      this.openDocument.folderId(),
    ),
  );
  protected readonly attention = computed(() =>
    buildAttentionOverview({
      scoped: this.scoped(),
      extractions: this.store.extractionsByDocId(),
      today: new Date(),
    }),
  );
  protected readonly reading = computed(() => {
    if (this.store.extractionsLoaded()) return null;
    const index = this.store.extractionsByDocId();
    const scoped = this.scoped();
    return {
      read: scoped.filter(({ doc }) => index.has(doc.id)).length,
      total: scoped.length,
    };
  });

  protected readonly moveLabel = computed(() => documentCount(this.sel.count()));

  protected doneCount(doc: DocumentRecord): number {
    return Object.keys(doc.actionItemStates ?? {}).length;
  }

  /** Tile click/Enter: toggles inside a mode, opens the Document otherwise. */
  protected onOpened(doc: DocumentRecord): void {
    if (this.sel.modal()) this.sel.toggle(doc);
    else this.store.open(doc.id);
  }

  /** The modes suspend tile dragging; B leaves it alone. */
  protected onDragStart(event: DragEvent): void {
    if (this.sel.modal()) event.preventDefault();
  }

  protected onCheck(doc: DocumentRecord, event: Event): void {
    event.stopPropagation();
    this.sel.check(doc);
  }

  protected openAttentionItem(item: AttentionItem): void {
    this.store.openAt(
      item.documentId,
      item.page ? { page: item.page, quote: item.sourceQuote } : undefined,
    );
  }

  protected toggleDone(item: AttentionItem, done: boolean): void {
    void this.flow.setActionItemDone(item.documentId, item.id, done);
  }

  // Accepted actions confirm nothing real — a toast says what would happen.
  protected confirmReanalyze(): void {
    const n = this.sel.selectedEligible().length;
    this.sel.accepted();
    this.toasts.show({
      tone: 'info',
      title: `Prototype: would re-analyze ${documentCount(n)}`,
    });
  }

  protected confirmMove(folderId: string | null): void {
    const n = this.sel.count();
    const name = this.store.folderById(folderId)?.name ?? 'Documents';
    this.sel.accepted();
    this.toasts.show({
      tone: 'info',
      title: `Prototype: would move ${documentCount(n)} to ${name}`,
    });
  }

  protected confirmDelete(): void {
    const n = this.sel.count();
    this.sel.accepted();
    this.toasts.show({
      tone: 'info',
      title: `Prototype: would delete ${documentCount(n)}`,
    });
  }

  /** The variant switcher's arrows — not inside fields or dialogs. */
  protected onKeydown(event: KeyboardEvent): void {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    if (this.sel.dialog() !== null) return;
    const target = event.target;
    if (
      target instanceof HTMLElement &&
      (target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName))
    ) {
      return;
    }
    this.cycle(event.key === 'ArrowRight' ? 1 : -1);
  }

  protected cycle(dir: number): void {
    const keys = VARIANTS.map((v) => v.key);
    const next = keys[(keys.indexOf(this.sel.variant()) + dir + keys.length) % keys.length];
    this.sel.setVariant(next);
  }
}
