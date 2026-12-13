import { Component, computed, DestroyRef, inject, input, output, signal, viewChild } from '@angular/core';
import type { AttentionGroup, AttentionGroupKey, AttentionItem } from './attention-overview';
import { ModalSurface } from './modal-surface';
import { Sheet, type SheetDetent } from '../sheet';
import { SheetHandle } from '../sheet-handle';

/** How many of the most urgent Action Items the desktop card shows; See All lists the rest. */
const CARD_ITEMS = 3;

/**
 * The See All sheet's detents (issue #153, ADR 0014): medium — about half
 * the viewport — and large, the full height. No peek; the sheet is
 * dismissible below medium.
 */
const ATTENTION_DETENTS: readonly SheetDetent[] = [
  { name: 'medium', height: ({ viewportHeight }) => viewportHeight * 0.5 },
  { name: 'large', height: ({ viewportHeight }) => viewportHeight },
];

/** The phone breakpoint where the Count banner replaces the top-three card (issue #182). */
const MOBILE_MEDIA_QUERY = '(max-width: 768px)';

interface CardItem {
  item: AttentionItem;
  key: AttentionGroupKey;
  /** The card's short trailing timing: "Overdue", "In 3 days", "" for undated. */
  when: string;
}

/**
 * The Folder attention overview (issue #120): on desktop a collapsible
 * "Needs your attention" card above the tile grid holding the most urgent
 * Action Items on one line each; on phones the Count banner chosen in
 * issue #182. Both open the same See All sheet with the full list grouped by
 * urgency. Presentational — the Library derives the groups; a click reports
 * the item so the Library can open its Document at the cited page and quote.
 */
@Component({
  selector: 'app-attention-panel',
  templateUrl: './attention-panel.html',
  styleUrls: ['./attention-panel.scss', '../sheet.scss'],
  imports: [ModalSurface, Sheet, SheetHandle],
})
export class AttentionPanel {
  private readonly sheet = viewChild(Sheet);
  readonly groups = input.required<AttentionGroup[]>();
  /** Done items (issue #144) — hidden from the card, collapsed group in the sheet. */
  readonly done = input<AttentionItem[]>([]);
  /** Set while the Extraction index is still loading: "Reading read of total documents…". */
  readonly reading = input<{ read: number; total: number } | null>(null);
  readonly itemOpened = output<AttentionItem>();
  /** A row's "Add reminder" affordance (issue #122) — the Library opens the dialog. */
  readonly reminderRequested = output<AttentionItem>();
  /** A row's mark-done check or a Done row's un-mark (issue #144). */
  readonly doneToggled = output<{ item: AttentionItem; done: boolean }>();

  protected readonly expanded = signal(true);
  protected readonly sheetOpen = signal(false);
  /** The See All sheet's resting detent — reset to medium on every open. */
  protected readonly sheetDetent = signal('medium');
  protected readonly detents = ATTENTION_DETENTS;
  protected readonly doneOpen = signal(false);
  protected readonly toggle = (open: boolean): boolean => !open;
  /** Phone presentation (≤768px): the Count banner replaces the card's item rows. */
  protected readonly mobile = signal(false);

  constructor() {
    const media = window.matchMedia?.(MOBILE_MEDIA_QUERY);
    if (!media) return;
    this.mobile.set(media.matches);
    const crossed = (event: MediaQueryListEvent) => this.mobile.set(event.matches);
    media.addEventListener('change', crossed);
    inject(DestroyRef).onDestroy(() => media.removeEventListener('change', crossed));
  }

  /** The tap's result — the detent a tap moves to — for the grabber's label. */
  protected readonly handleLabel = computed(() =>
    this.sheet()?.next().name === 'large' ? 'Expand' : 'Collapse',
  );

  protected readonly count = computed(() =>
    this.groups().reduce((sum, group) => sum + group.items.length, 0),
  );

  /** The Count banner's singular/plural copy (issue #182). */
  protected readonly countText = computed(
    () => `${this.count()} ${this.count() === 1 ? 'item needs' : 'items need'} your attention`,
  );

  /**
   * The phone banner renders while the index is reading even before the first
   * pending item lands; once reading settles at zero pending items it is gone.
   */
  protected readonly showMobileBanner = computed(
    () => this.mobile() && (this.count() > 0 || this.reading() !== null),
  );

  protected readonly cardItems = computed<CardItem[]>(() =>
    this.groups()
      .flatMap((group) => group.items.map((item) => ({ item, key: group.key, when: cardTiming(group.key, item) })))
      .slice(0, CARD_ITEMS),
  );

  /** See All opens the sheet at medium — every open rests there (issue #153). */
  protected showSheet(): void {
    this.sheetDetent.set('medium');
    this.sheetOpen.set(true);
  }

  protected open(item: AttentionItem): void {
    this.sheetOpen.set(false);
    this.itemOpened.emit(item);
  }

  protected remind(item: AttentionItem): void {
    this.sheetOpen.set(false);
    this.reminderRequested.emit(item);
  }

  protected markDone(item: AttentionItem): void {
    this.doneToggled.emit({ item, done: true });
  }

  protected unmarkDone(item: AttentionItem): void {
    this.doneToggled.emit({ item, done: false });
  }
}

function cardTiming(key: AttentionGroupKey, item: AttentionItem): string {
  if (key === 'overdue') return 'Overdue';
  if (!item.timingLabel) return '';
  // A near monthly item reads "Due in 3 days · Monthly by the 25th" — the card keeps the date part.
  const label = (key === 'thisWeek' ? item.timingLabel.split(' · ')[0] : item.timingLabel).replace(/^Due /, '');
  return label.charAt(0).toUpperCase() + label.slice(1);
}
