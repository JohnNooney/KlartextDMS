/**
 * PROTOTYPE — throwaway, never ship. Question: how should individual monthly
 * Occurrences of recurring Action Items appear and be acted on across the Host
 * attention overview, its See All sheet, and the Guest panel? Three variants on
 * the existing Library route, switchable via `?variant=A|B|C`; every fixture and
 * write is in memory. The Guest panel is a static visual stand-in so both sides
 * share one state and can be judged side by side.
 */
import { NgTemplateOutlet } from '@angular/common';
import { Component, computed, input, isDevMode, output, signal } from '@angular/core';
import type { AttentionGroup, AttentionItem } from './attention-overview';
import { AttentionPanel } from './attention-panel';

const VARIANTS = ['A', 'B', 'C'] as const;
type Variant = (typeof VARIANTS)[number];
type ProtoUrgency = 'overdue' | 'thisWeek' | 'later';

const NAMES: Record<Variant, string> = {
  A: 'Aggregate rows',
  B: 'Occurrence strip',
  C: 'Occurrence rows',
};

/** A fixed read-time anchor keeps the missed/pending fixture stable. */
const TODAY = '2026-12-08';
const DAY_MS = 86_400_000;

interface FixtureItem {
  id: string;
  docId: string;
  text: string;
  documentTitle: string;
  path: string | null;
  page: number;
  scheduleLabel: string;
  trackingFrom: string;
  reanalysisHistory: boolean;
  occurrenceDates: string[];
  initiallyDone: string[];
}

interface OccurrenceView {
  itemId: string;
  dueDate: string;
  day: string;
  month: string;
  shortDate: string;
  fullDate: string;
  state: 'done' | 'missed' | 'pending';
  statusLabel: string;
  done: boolean;
  oldestUnfinished: boolean;
  latestDone: boolean;
  historical: boolean;
}

interface ItemView {
  id: string;
  docId: string;
  text: string;
  documentTitle: string;
  path: string | null;
  page: number;
  scheduleLabel: string;
  trackingFrom: string;
  reanalysisHistory: boolean;
  occurrences: OccurrenceView[];
  oldestUnfinished: OccurrenceView | null;
  latestDone: OccurrenceView | null;
  doneCount: number;
  missedCount: number;
  pendingCount: number;
  allDone: boolean;
  urgency: ProtoUrgency | null;
  aggregateLabel: string;
  cardWhen: string;
}

interface OccurrenceCardRow {
  item: ItemView;
  occurrence: OccurrenceView;
}

interface PendingGroup {
  key: ProtoUrgency;
  label: string;
  items: ItemView[];
}

interface OccurrenceSlot {
  key: string;
  occurrence: OccurrenceView | null;
  collapsedCount: number;
}

function monthlySeries(dayOfMonth: number, monthsBack: number): string[] {
  const [year, month] = TODAY.split('-').map(Number);
  const dates: string[] = [];
  for (let offset = -monthsBack; offset <= monthsBack + 2; offset++) {
    const monthIndex = month - 1 + offset;
    const y = year + Math.floor(monthIndex / 12);
    const m = ((monthIndex % 12) + 12) % 12 + 1;
    const daysInMonth = new Date(Date.UTC(y, m, 0)).getUTCDate();
    const due = `${y}-${pad2(m)}-${pad2(Math.min(dayOfMonth, daysInMonth))}`;
    dates.push(due);
    if (due >= TODAY) break;
  }
  return dates;
}

function makeFixtures(): FixtureItem[] {
  const rentDates = monthlySeries(25, 5);
  const serviceDates = monthlySeries(3, 2);
  const insuranceDates = monthlySeries(28, 2);
  const powerDates = monthlySeries(31, 33);
  return [
    {
      id: 'rent',
      docId: 'rent-doc',
      text: 'Pay the monthly rent',
      documentTitle: 'Mietvertrag Müllerstraße.pdf',
      path: 'Home',
      page: 2,
      scheduleLabel: 'Monthly by the 25th',
      trackingFrom: '2026-07-05',
      reanalysisHistory: false,
      occurrenceDates: rentDates,
      // Sep 25 is deliberately missed while Oct/Nov are Done; Dec 25 is pending.
      initiallyDone: rentDates.filter((_, i) => i !== 2 && i !== rentDates.length - 1),
    },
    {
      id: 'service',
      docId: 'service-doc',
      text: 'Query the service-charge payment',
      documentTitle: 'Nebenkostenabrechnung 2025.pdf',
      path: 'Home · Statements',
      page: 1,
      scheduleLabel: 'Monthly by the 3rd',
      trackingFrom: '2026-10-08',
      reanalysisHistory: false,
      occurrenceDates: serviceDates,
      initiallyDone: serviceDates.slice(0, 2),
    },
    {
      id: 'insurance',
      docId: 'insurance-doc',
      text: 'Check the monthly insurance debit',
      documentTitle: 'Haftpflichtversicherung.pdf',
      path: 'Insurance',
      page: 4,
      scheduleLabel: 'Monthly by the 28th',
      trackingFrom: '2026-10-01',
      reanalysisHistory: false,
      occurrenceDates: insuranceDates,
      // The current Dec 28 cycle is already marked early, so the aggregate item is Done.
      initiallyDone: insuranceDates,
    },
    {
      id: 'power',
      docId: 'power-doc',
      text: 'Pay the electricity advance',
      documentTitle: 'Stromvertrag 2024 (re-analysed).pdf',
      path: 'Utilities',
      page: 3,
      scheduleLabel: 'Monthly by the 31st',
      trackingFrom: '2024-03-14',
      reanalysisHistory: true,
      occurrenceDates: powerDates,
      initiallyDone: [],
    },
  ];
}

function toView(item: FixtureItem, doneDates: readonly string[]): ItemView {
  const done = new Set(doneDates);
  const occurrences = item.occurrenceDates.map((dueDate): OccurrenceView => {
    const isDone = done.has(dueDate);
    const missed = !isDone && dueDate < TODAY;
    return {
      itemId: item.id,
      dueDate,
      day: String(Number(dueDate.slice(8, 10))),
      month: monthName(dueDate),
      shortDate: shortDate(dueDate),
      fullDate: fullDate(dueDate),
      state: isDone ? 'done' : missed ? 'missed' : 'pending',
      statusLabel: isDone ? 'Done' : missed ? 'Missed' : dueDate === TODAY ? 'Due today' : 'Pending',
      done: isDone,
      oldestUnfinished: false,
      latestDone: false,
      historical: item.reanalysisHistory,
    };
  });
  const unfinished = occurrences.filter((occurrence) => !occurrence.done);
  const doneOccurrences = occurrences.filter((occurrence) => occurrence.done);
  const oldestUnfinished = unfinished[0] ?? null;
  const latestDone = doneOccurrences.at(-1) ?? null;
  if (oldestUnfinished) oldestUnfinished.oldestUnfinished = true;
  if (latestDone) latestDone.latestDone = true;
  const missedCount = unfinished.filter((occurrence) => occurrence.dueDate < TODAY).length;
  const urgency = oldestUnfinished ? urgencyFor(oldestUnfinished.dueDate) : null;
  return {
    id: item.id,
    docId: item.docId,
    text: item.text,
    documentTitle: item.documentTitle,
    path: item.path,
    page: item.page,
    scheduleLabel: item.scheduleLabel,
    trackingFrom: item.trackingFrom,
    reanalysisHistory: item.reanalysisHistory,
    occurrences,
    oldestUnfinished,
    latestDone,
    doneCount: doneOccurrences.length,
    missedCount,
    pendingCount: unfinished.length - missedCount,
    allDone: unfinished.length === 0,
    urgency,
    aggregateLabel: aggregateLabel(item, oldestUnfinished, missedCount),
    cardWhen: cardWhen(oldestUnfinished, missedCount),
  };
}

function aggregateLabel(
  item: FixtureItem,
  oldest: OccurrenceView | null,
  missedCount: number,
): string {
  if (!oldest) return 'All tracked occurrences done';
  const base =
    oldest.dueDate < TODAY
      ? missedCount === 1
        ? `Missed ${oldest.shortDate}`
        : `${missedCount} missed · oldest ${oldest.shortDate}`
      : oldest.dueDate === TODAY
        ? 'Due today'
        : `Next ${oldest.shortDate}`;
  const history = item.reanalysisHistory ? ' · from original Document date' : '';
  return `${base} · ${item.scheduleLabel}${history}`;
}

function cardWhen(oldest: OccurrenceView | null, missedCount: number): string {
  if (!oldest) return 'Done';
  if (oldest.dueDate < TODAY) return missedCount > 1 ? `${missedCount} missed` : 'Overdue';
  const days = daysBetween(TODAY, oldest.dueDate);
  if (days === 0) return 'Today';
  if (days === 1) return 'Tomorrow';
  if (days <= 7) return `In ${days} days`;
  return oldest.shortDate;
}

function urgencyFor(dueDate: string): ProtoUrgency {
  if (dueDate < TODAY) return 'overdue';
  return daysBetween(TODAY, dueDate) <= 7 ? 'thisWeek' : 'later';
}

function daysBetween(fromIso: string, toIso: string): number {
  return Math.round((Date.parse(`${toIso}T00:00:00Z`) - Date.parse(`${fromIso}T00:00:00Z`)) / DAY_MS);
}

function monthName(iso: string): string {
  return new Date(`${iso}T00:00:00Z`).toLocaleDateString('en-GB', { month: 'short', timeZone: 'UTC' });
}

function shortDate(iso: string): string {
  return new Date(`${iso}T00:00:00Z`).toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'short',
    timeZone: 'UTC',
  });
}

function fullDate(iso: string): string {
  return new Date(`${iso}T00:00:00Z`).toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  });
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function initialVariant(): Variant {
  const value = new URLSearchParams(location.search).get('variant');
  return VARIANTS.includes(value as Variant) ? (value as Variant) : 'A';
}

function initialDoneMap(fixtures: FixtureItem[]): Record<string, string[]> {
  return Object.fromEntries(fixtures.map((item) => [item.id, [...item.initiallyDone]]));
}

@Component({
  selector: 'app-occurrence-ux-prototype',
  templateUrl: './occurrence-ux-prototype.html',
  styleUrls: ['./occurrence-ux-prototype.scss'],
  imports: [AttentionPanel, NgTemplateOutlet],
  host: { '(document:keydown)': 'onKey($event)' },
})
export class OccurrenceUxPrototype {
  readonly groups = input.required<AttentionGroup[]>();
  readonly done = input<AttentionItem[]>([]);
  readonly reading = input<{ read: number; total: number } | null>(null);
  readonly itemOpened = output<AttentionItem>();
  readonly reminderRequested = output<AttentionItem>();
  readonly doneToggled = output<{ item: AttentionItem; done: boolean }>();

  protected readonly devMode = isDevMode();
  protected readonly enabled = new URLSearchParams(location.search).has('variant');
  protected readonly variant = signal<Variant>(initialVariant());
  protected readonly names = NAMES;
  protected readonly sheetOpen = signal(false);
  protected readonly doneOpen = signal(false);
  protected readonly guestDoneOpen = signal(false);
  protected readonly lastAction = signal('No action yet — fixture state is shared by both panes.');
  protected readonly selectedDocId = signal('rent-doc');
  protected readonly expandedItems = signal<Record<string, boolean>>({});
  protected readonly fullHistoryItems = signal<Record<string, boolean>>({});
  protected readonly toggle = (open: boolean): boolean => !open;

  private readonly fixtures = makeFixtures();
  private readonly doneDates = signal<Record<string, string[]>>(initialDoneMap(this.fixtures));

  protected readonly items = computed(() =>
    this.fixtures.map((item) => toView(item, this.doneDates()[item.id] ?? [])),
  );
  protected readonly pendingItems = computed(() =>
    rankItems(this.items().filter((item) => !item.allDone)),
  );
  protected readonly doneItems = computed(() => this.items().filter((item) => item.allDone));
  protected readonly cardItems = computed(() => this.pendingItems().slice(0, 3));
  protected readonly occurrenceCardRows = computed<OccurrenceCardRow[]>(() =>
    this.pendingItems()
      .flatMap((item) =>
        item.occurrences.filter((occurrence) => !occurrence.done).map((occurrence) => ({ item, occurrence })),
      )
      .sort((a, b) => a.occurrence.dueDate.localeCompare(b.occurrence.dueDate))
      .slice(0, 3),
  );
  protected readonly unfinishedOccurrenceCount = computed(() =>
    this.pendingItems().reduce(
      (sum, item) => sum + item.occurrences.filter((occurrence) => !occurrence.done).length,
      0,
    ),
  );
  protected readonly pendingGroups = computed<PendingGroup[]>(() => {
    const labels: Record<ProtoUrgency, string> = {
      overdue: 'Overdue',
      thisWeek: 'This week',
      later: 'Later',
    };
    return (['overdue', 'thisWeek', 'later'] as const)
      .map((key) => ({
        key,
        label: labels[key],
        items: this.pendingItems().filter((item) => item.urgency === key),
      }))
      .filter((group) => group.items.length > 0);
  });
  protected readonly docOptions = computed(() =>
    this.fixtures.map((item) => ({ id: item.docId, title: item.documentTitle })),
  );
  protected readonly guestItems = computed(() =>
    this.items().filter((item) => item.docId === this.selectedDocId()),
  );
  protected readonly guestPendingItems = computed(() =>
    this.guestItems().filter((item) => !item.allDone),
  );
  protected readonly guestDoneItems = computed(() => this.guestItems().filter((item) => item.allDone));
  protected readonly selectedDocumentTitle = computed(
    () => this.fixtures.find((item) => item.docId === this.selectedDocId())?.documentTitle ?? '',
  );

  protected stepVariant(delta: number): void {
    const index = VARIANTS.indexOf(this.variant());
    const next = VARIANTS[(index + delta + VARIANTS.length) % VARIANTS.length]!;
    this.variant.set(next);
    const url = new URL(location.href);
    url.searchParams.set('variant', next);
    history.replaceState(null, '', url);
  }

  protected onKey(event: KeyboardEvent): void {
    if (!this.enabled) return;
    const target = event.target as HTMLElement | null;
    if (target?.closest('input, textarea, [contenteditable]')) return;
    if (event.key === 'ArrowLeft') this.stepVariant(-1);
    if (event.key === 'ArrowRight') this.stepVariant(1);
  }

  protected selectDoc(docId: string): void {
    this.selectedDocId.set(docId);
  }

  protected toggleExpanded(itemId: string): void {
    this.expandedItems.update((expanded) => ({ ...expanded, [itemId]: !expanded[itemId] }));
  }

  protected isExpanded(itemId: string): boolean {
    return this.expandedItems()[itemId] === true;
  }

  protected occurrenceSlots(item: ItemView): OccurrenceSlot[] {
    const occurrences = item.occurrences;
    const all = occurrences.map((occurrence) => ({
      key: `occurrence-${occurrence.dueDate}`,
      occurrence,
      collapsedCount: 0,
    }));
    if (this.variant() !== 'A' || occurrences.length <= 8 || this.fullHistoryItems()[item.id]) {
      return all;
    }

    const visible = new Set<number>();
    for (let index = Math.max(0, occurrences.length - 5); index < occurrences.length; index++) {
      visible.add(index);
    }
    const oldestIndex = occurrences.findIndex((occurrence) => occurrence.oldestUnfinished);
    if (oldestIndex >= 0) visible.add(oldestIndex);

    const slots: OccurrenceSlot[] = [];
    let index = 0;
    while (index < occurrences.length) {
      if (visible.has(index)) {
        slots.push({
          key: `occurrence-${occurrences[index]!.dueDate}`,
          occurrence: occurrences[index]!,
          collapsedCount: 0,
        });
        index += 1;
        continue;
      }
      let end = index;
      while (end < occurrences.length && !visible.has(end)) end += 1;
      slots.push({
        key: `collapsed-${index}-${end}`,
        occurrence: null,
        collapsedCount: end - index,
      });
      index = end;
    }
    return slots;
  }

  protected showAllOccurrences(itemId: string): void {
    this.fullHistoryItems.update((shown) => ({ ...shown, [itemId]: true }));
  }

  protected canMark(occurrence: OccurrenceView): boolean {
    return !occurrence.done && (this.variant() !== 'A' || occurrence.oldestUnfinished);
  }

  protected canUndo(occurrence: OccurrenceView): boolean {
    return occurrence.done;
  }

  protected occurrenceTap(item: ItemView, occurrence: OccurrenceView, event?: MouseEvent): void {
    event?.stopPropagation();
    if (occurrence.done) {
      if (this.canUndo(occurrence)) this.undoOccurrence(item, occurrence);
    } else if (this.canMark(occurrence)) {
      this.markOccurrence(item, occurrence);
    }
  }

  protected markOldest(item: ItemView, event?: MouseEvent): void {
    event?.stopPropagation();
    const occurrence = item.oldestUnfinished;
    if (occurrence) this.markOccurrence(item, occurrence);
  }

  protected undoLatest(item: ItemView, event?: MouseEvent): void {
    event?.stopPropagation();
    const occurrence = item.latestDone;
    if (occurrence) this.undoOccurrence(item, occurrence);
  }

  protected markOccurrence(item: ItemView, occurrence: OccurrenceView, event?: MouseEvent): void {
    event?.stopPropagation();
    if (occurrence.done) return;
    this.doneDates.update((states) => ({
      ...states,
      [item.id]: [...(states[item.id] ?? []), occurrence.dueDate].sort(),
    }));
    this.lastAction.set(
      `Marked ${item.text} done for ${occurrence.fullDate}. Older unfinished occurrences still drive Urgency.`,
    );
  }

  protected undoOccurrence(item: ItemView, occurrence: OccurrenceView, event?: MouseEvent): void {
    event?.stopPropagation();
    this.doneDates.update((states) => ({
      ...states,
      [item.id]: (states[item.id] ?? []).filter((dueDate) => dueDate !== occurrence.dueDate),
    }));
    this.lastAction.set(`Undid ${item.text} for ${occurrence.fullDate}.`);
  }

  protected reminderSample(item: ItemView, event?: MouseEvent): void {
    event?.stopPropagation();
    this.lastAction.set(`Add reminder is visual only in this prototype (${item.text}).`);
  }

  protected resetFixture(): void {
    this.doneDates.set(initialDoneMap(this.fixtures));
    this.lastAction.set('Fixture reset.');
  }
}

function rankItems(items: ItemView[]): ItemView[] {
  const rank: Record<ProtoUrgency, number> = { overdue: 0, thisWeek: 1, later: 2 };
  return [...items].sort((a, b) => {
    const urgency = rank[a.urgency ?? 'later'] - rank[b.urgency ?? 'later'];
    if (urgency !== 0) return urgency;
    return (a.oldestUnfinished?.dueDate ?? '').localeCompare(b.oldestUnfinished?.dueDate ?? '');
  });
}
