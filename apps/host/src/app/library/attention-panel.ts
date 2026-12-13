import { NgTemplateOutlet } from '@angular/common';
import { Component, computed, DestroyRef, inject, input, output, signal, viewChild } from '@angular/core';
import {
  collapsedOccurrencesLabel,
  formatOccurrenceDate,
  localIsoDate,
  occurrenceListEntries,
  type ActionItemOccurrence,
  type ActionItemOccurrenceState,
  type OccurrenceListEntry,
} from '@klartext/bus-contract';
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
  /** The card's short trailing timing: "Overdue", "2 missed", "In 3 days", "" for undated. */
  when: string;
  /** The aggregate monthly summary beneath the Action Item text; `null` outside tracked monthly timing. */
  summary: string | null;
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
  imports: [ModalSurface, NgTemplateOutlet, Sheet, SheetHandle],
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
  /** A row's aggregate mark/un-mark, or one expanded Occurrence's targeted Mark done/Undo (issues #144/#191). */
  readonly doneToggled = output<{ item: AttentionItem; done: boolean; occurrenceDueDate?: string }>();

  protected readonly expanded = signal(true);
  protected readonly sheetOpen = signal(false);
  /** The See All sheet's resting detent — reset to medium on every open. */
  protected readonly sheetDetent = signal('medium');
  protected readonly detents = ATTENTION_DETENTS;
  protected readonly doneOpen = signal(false);
  /** Progressive-disclosure state keyed by Document + Action Item; every detail starts collapsed. */
  private readonly occurrenceDetailOpen = signal<Record<string, boolean>>({});
  private readonly occurrenceShowAll = signal<Record<string, boolean>>({});
  protected readonly toggle = (open: boolean): boolean => !open;
  protected readonly occurrenceStateLabels: Record<ActionItemOccurrenceState, string> = {
    done: 'Done',
    missed: 'Missed',
    pending: 'Pending',
  };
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
      .flatMap((group) =>
        group.items.map((item) => ({
          item,
          key: group.key,
          when: cardTiming(group.key, item),
          summary: aggregateOccurrenceSummary(item),
        })),
      )
      .slice(0, CARD_ITEMS),
  );

  /** See All opens the sheet at medium with every Occurrence detail collapsed (issues #153/#191). */
  protected showSheet(): void {
    this.sheetDetent.set('medium');
    this.occurrenceDetailOpen.set({});
    this.occurrenceShowAll.set({});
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
    if (this.markingFinalUnfinishedOccurrence(item, item.oldestUnfinishedOccurrence?.dueDate)) {
      this.collapseOccurrenceDetail(item);
    }
    this.doneToggled.emit({ item, done: true });
  }

  protected unmarkDone(item: AttentionItem): void {
    // A Done row leaves its group on aggregate Undo; the re-rendered pending
    // row's progressive detail starts collapsed again.
    this.collapseOccurrenceDetail(item);
    this.doneToggled.emit({ item, done: false });
  }

  protected occurrencesOpen(item: AttentionItem): boolean {
    return this.occurrenceDetailOpen()[this.occurrenceKey(item)] === true;
  }

  protected toggleOccurrences(item: AttentionItem): void {
    const key = this.occurrenceKey(item);
    this.occurrenceDetailOpen.update((open) => ({ ...open, [key]: open[key] !== true }));
  }

  protected occurrenceEntries(item: AttentionItem): OccurrenceListEntry[] {
    return occurrenceListEntries(
      item.occurrences,
      item.oldestUnfinishedOccurrence?.dueDate,
      this.occurrenceShowAll()[this.occurrenceKey(item)] === true,
    );
  }

  protected showAllOccurrences(item: AttentionItem): void {
    const key = this.occurrenceKey(item);
    this.occurrenceShowAll.update((shown) => ({ ...shown, [key]: true }));
  }

  protected isOldestUnfinished(item: AttentionItem, occurrence: ActionItemOccurrence): boolean {
    return occurrence.dueDate === item.oldestUnfinishedOccurrence?.dueDate;
  }

  protected occurrenceDate(occurrence: ActionItemOccurrence): string {
    return formatOccurrenceDate(occurrence.dueDate);
  }

  protected collapsedOccurrencesLabel(count: number): string {
    return collapsedOccurrencesLabel(count);
  }

  /** The shared re-analysis backlog explanation — anchored at trackingFrom, as in the Guest. */
  protected documentDateExplanation(item: AttentionItem): string | null {
    if (
      item.trackingFrom === null ||
      item.trackingFrom >= item.extractionDateIso ||
      item.missedCount === 0
    ) {
      return null;
    }
    return `Occurrence history starts ${formatOccurrenceDate(item.trackingFrom)}. Re-analysis keeps history from the original Document date rather than starting it today.`;
  }

  protected markOccurrenceDone(item: AttentionItem, occurrenceDueDate: string): void {
    if (this.markingFinalUnfinishedOccurrence(item, occurrenceDueDate)) {
      this.collapseOccurrenceDetail(item);
    }
    this.doneToggled.emit({ item, done: true, occurrenceDueDate });
  }

  protected undoOccurrence(item: AttentionItem, occurrenceDueDate: string): void {
    this.doneToggled.emit({ item, done: false, occurrenceDueDate });
  }

  private markingFinalUnfinishedOccurrence(
    item: AttentionItem,
    occurrenceDueDate: string | undefined,
  ): boolean {
    return (
      occurrenceDueDate !== undefined &&
      !item.occurrences.some(
        (occurrence) => occurrence.state !== 'done' && occurrence.dueDate !== occurrenceDueDate,
      )
    );
  }

  private collapseOccurrenceDetail(item: AttentionItem): void {
    const key = this.occurrenceKey(item);
    this.occurrenceDetailOpen.update((open) => ({ ...open, [key]: false }));
    this.occurrenceShowAll.update((shown) => ({ ...shown, [key]: false }));
  }

  private occurrenceKey(item: AttentionItem): string {
    return `${item.documentId}:${item.id}`;
  }
}

function cardTiming(key: AttentionGroupKey, item: AttentionItem): string {
  const oldest = item.oldestUnfinishedOccurrence;
  if (oldest) {
    // A tracked monthly row's trailing timing names the aggregate's driving
    // Occurrence: missed backlog count, relative inside the week, then date.
    const today = localIsoDate(new Date());
    if (oldest.dueDate < today) {
      return item.missedCount > 1 ? `${item.missedCount} missed` : 'Overdue';
    }
    const days = daysBetweenIso(today, oldest.dueDate);
    if (days === 0) return 'Today';
    if (days === 1) return 'Tomorrow';
    if (days <= 7) return `In ${days} days`;
    return shortOccurrenceDate(oldest.dueDate);
  }
  if (key === 'overdue') return 'Overdue';
  if (!item.timingLabel) return '';
  // A near fixed-date item reads "Due in 3 days" — the card keeps the date part.
  const label = (key === 'thisWeek' ? item.timingLabel.split(' · ')[0] : item.timingLabel).replace(/^Due /, '');
  return label.charAt(0).toUpperCase() + label.slice(1);
}

/** The card row's aggregate monthly sublabel — never one row or expansion per Occurrence. */
function aggregateOccurrenceSummary(item: AttentionItem): string | null {
  if (item.occurrences.length === 0) return null;
  const oldest = item.oldestUnfinishedOccurrence;
  const schedule = item.scheduleLabel ? ` · ${item.scheduleLabel}` : '';
  if (!oldest) return `All tracked Occurrences done${schedule}`;
  const short = shortOccurrenceDate(oldest.dueDate);
  if (item.missedCount > 0) {
    const base =
      item.missedCount === 1
        ? `Missed ${short}`
        : `${item.missedCount} missed · oldest ${short}`;
    return `${base}${schedule}`;
  }
  if (oldest.dueDate === localIsoDate(new Date())) return `Due today${schedule}`;
  return `Next ${short}${schedule}`;
}

function daysBetweenIso(fromIso: string, toIso: string): number {
  return Math.round(
    (Date.parse(`${toIso}T00:00:00Z`) - Date.parse(`${fromIso}T00:00:00Z`)) / 86_400_000,
  );
}

function shortOccurrenceDate(iso: string): string {
  return new Intl.DateTimeFormat('en-GB', {
    day: 'numeric',
    month: 'short',
    timeZone: 'UTC',
  }).format(new Date(`${iso}T00:00:00Z`));
}
