import type { ActionItemOccurrence } from '@klartext/bus-contract';

/**
 * Guest-local Occurrence presentation rules (issue #190): short intentional
 * histories render whole; longer ones lead with the oldest unfinished
 * Occurrence and the five most recent tracked Occurrences, with the middle
 * behind one explicit Show all row.
 */
export const OCCURRENCE_HISTORY_INLINE_LIMIT = 8;
export const OCCURRENCE_HISTORY_RECENT_COUNT = 5;

export type OccurrenceListEntry =
  | { kind: 'occurrence'; key: string; occurrence: ActionItemOccurrence }
  | { kind: 'collapsed'; key: 'collapsed-occurrences'; count: number };

/** The collapsed middle row's count copy, with correct Occurrence pluralization. */
export function collapsedOccurrencesLabel(count: number): string {
  return `${count} more ${count === 1 ? 'Occurrence' : 'Occurrences'} · Show all`;
}

export function occurrenceListEntries(
  occurrences: ActionItemOccurrence[],
  oldestUnfinishedDueDate: string | undefined,
  showAll: boolean,
): OccurrenceListEntry[] {
  const occurrenceEntry = (occurrence: ActionItemOccurrence): OccurrenceListEntry => ({
    kind: 'occurrence',
    key: occurrence.dueDate,
    occurrence,
  });

  if (showAll || occurrences.length <= OCCURRENCE_HISTORY_INLINE_LIMIT) {
    return occurrences.map(occurrenceEntry);
  }

  const recent = occurrences.slice(-OCCURRENCE_HISTORY_RECENT_COUNT);
  const recentDates = new Set(recent.map((occurrence) => occurrence.dueDate));
  const entries: OccurrenceListEntry[] = [];
  const oldestUnfinished = occurrences.find(
    (occurrence) => occurrence.dueDate === oldestUnfinishedDueDate,
  );
  let visibleCount = recent.length;

  if (oldestUnfinished && !recentDates.has(oldestUnfinished.dueDate)) {
    entries.push(occurrenceEntry(oldestUnfinished));
    visibleCount += 1;
  }

  const hiddenCount = occurrences.length - visibleCount;
  if (hiddenCount > 0) {
    entries.push({ kind: 'collapsed', key: 'collapsed-occurrences', count: hiddenCount });
  }
  entries.push(...recent.map(occurrenceEntry));
  return entries;
}

/** The full calendar date used for Occurrence rows and targeted actions. */
export function formatOccurrenceDate(iso: string): string {
  return new Intl.DateTimeFormat('en-GB', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(new Date(`${iso}T00:00:00Z`));
}

/** A Date as a local `YYYY-MM-DD`, matching the shared projection's calendar-day rule. */
export function localIsoDate(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}
