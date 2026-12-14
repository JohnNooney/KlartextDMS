/**
 * Action Item Urgency and Done projection (ADRs 0012/0013): the single
 * definition of how soon an Action Item's timing comes due, whether it is
 * Done, and how each tracked monthly Occurrence stands, derived at read time
 * against `today` and shared so the Host and Guest read it identically.
 */
import type { ActionItem, ActionTiming, NoticeUnit } from './extraction.js';

const DAY_MS = 86_400_000;
const WEEK_DAYS = 7;
const NOTICE_UNITS: Record<NoticeUnit, string> = {
  DAYS: 'day',
  WEEKS: 'week',
  MONTHS: 'month',
  YEARS: 'year',
};

export type Urgency = 'overdue' | 'thisWeek' | 'later' | 'noDate';

/** The user-facing name of each Urgency bucket, most urgent first. */
export const URGENCY_LABELS: Record<Urgency, string> = {
  overdue: 'Overdue',
  thisWeek: 'This week',
  later: 'Later',
  noDate: 'No date',
};

export interface ActionUrgency {
  urgency: Urgency;
  /** The timing label both apps show: "Due in 3 days", "Due 31 Jul 2024", "3 months’ notice · moving out"; `null` for `NONE`. */
  label: string | null;
  /**
   * The aggregate `YYYY-MM-DD` driving Urgency — normally the next due date,
   * but a monthly backlog's oldest unfinished Occurrence.
   */
  dueDate: string | null;
}

/** One tracked monthly Occurrence's stored Done mark. */
export interface DoneOccurrenceState {
  /** When the user marked that Occurrence — an ISO timestamp; provenance, never read for ordering. */
  doneAt: string;
}

/** Sparse Done history, keyed by the Occurrence's actual clamped `YYYY-MM-DD` due date. */
export type DoneOccurrenceStates = Record<string, DoneOccurrenceState>;

/**
 * The canonical persisted state of a computable monthly Action Item (ADR
 * 0013). Pending and Missed Occurrences are derived, never persisted.
 * Pre-cutover Documents instead carry the simple legacy shape below until
 * the Host migration slice writes this canonical sparse shape.
 */
export interface MonthlyActionItemDoneState {
  /** First local calendar day from which this schedule is tracked (`YYYY-MM-DD`). */
  trackingFrom: string;
  /** The schedule shape this state belongs to, from `scheduleFingerprint`. */
  scheduleFingerprint: string;
  /** Sparse per-Occurrence Done history. */
  doneOccurrences: DoneOccurrenceStates;
}

/**
 * The persisted state of every Action Item without a computable monthly
 * Occurrence schedule: one reversible Done mark.
 */
export interface SimpleActionItemDoneState {
  /** When the user marked it — an ISO timestamp; its presence is the Done mark, the timestamp itself is provenance. */
  doneAt: string;
  /**
   * Transitional pre-cutover watermark for monthly items; retired as the canonical model.
   * @deprecated Read only until the Host migration slice writes sparse monthly state.
   */
  doneThrough?: string;
}

/**
 * An Action Item's persisted state (ADR 0013): one map entry per simple Done
 * mark or monthly tracking baseline on the DocumentRecord, keyed by the
 * content-hash `actionItemId`.
 */
export type ActionItemDoneState = SimpleActionItemDoneState | MonthlyActionItemDoneState;

/** A Document's Action Item states: `users/{uid}/documents/{documentId}.actionItemStates`. */
export type ActionItemStates = Record<string, ActionItemDoneState>;

export type ActionItemOccurrenceState = 'done' | 'missed' | 'pending';

/** One tracked monthly Occurrence as Host and Guest render it. */
export interface ActionItemOccurrence {
  /** The actual clamped due date identifying the Occurrence (`YYYY-MM-DD`). */
  dueDate: string;
  state: ActionItemOccurrenceState;
  /** Present iff `state` is Done. */
  doneAt?: string;
}

/**
 * Everything an aggregate Action Item row needs (ADR 0012/0013): Urgency,
 * timing label, aggregate due date and Done, plus the tracked Occurrence
 * detail progressive disclosure renders. Non-monthly timings have no
 * Occurrences but carry the same aggregate fields.
 */
export interface ActionItemProjection extends ActionUrgency {
  /** Aggregate Done: every tracked monthly Occurrence is Done, or a non-computable item has its simple mark. */
  done: boolean;
  /** Monthly tracked Occurrences from `trackingFrom` through the projection horizon, chronological. */
  occurrences: ActionItemOccurrence[];
  /** The pending Mark done target: the oldest tracked Occurrence not yet Done. */
  oldestUnfinishedOccurrence: ActionItemOccurrence | null;
  /**
   * The latest tracked Done Occurrence — the aggregate Undo target when the
   * row itself is Done.
   */
  latestDoneOccurrence: ActionItemOccurrence | null;
  /** How many unfinished tracked Occurrences are before today. */
  missedCount: number;
}

/** Whether an item's `timing` is a computable recurrence (`MONTHLY` + a valid `dayOfMonth`). */
function isComputableRecurrence(
  timing: ActionTiming,
): timing is ActionTiming & { kind: 'RECURRING'; cadence: 'MONTHLY'; dayOfMonth: number } {
  return (
    timing.kind === 'RECURRING' &&
    timing.cadence === 'MONTHLY' &&
    timing.dayOfMonth !== undefined &&
    Number.isInteger(timing.dayOfMonth) &&
    timing.dayOfMonth >= 1 &&
    timing.dayOfMonth <= 31
  );
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isMonthlyState(state: ActionItemDoneState | undefined): state is MonthlyActionItemDoneState {
  if (!state) return false;
  const candidate = state as Partial<MonthlyActionItemDoneState>;
  return (
    typeof candidate.trackingFrom === 'string' &&
    isIsoDate(candidate.trackingFrom) &&
    typeof candidate.scheduleFingerprint === 'string' &&
    isObject(candidate.doneOccurrences)
  );
}

/**
 * The shared Action Item projection (ADR 0012). For a computable monthly
 * recurrence with canonical state, tracked Occurrences run from the first
 * clamped Occurrence on or after `trackingFrom` through the next Occurrence
 * on/after today inclusive — and no later Occurrences. The oldest unfinished
 * tracked Occurrence drives aggregate Urgency and `dueDate`; when every one
 * is Done, the current horizon Occurrence still supplies the row's timing.
 *
 * A computable monthly item whose pre-cutover state has no canonical
 * baseline keeps the transitional timing-only projection and `doneThrough`
 * read rule until the Host's migration slice writes the sparse shape.
 */
export function projectActionItem(
  item: Pick<ActionItem, 'timing'>,
  state: ActionItemDoneState | undefined,
  today: Date,
): ActionItemProjection {
  const todayIso = localIso(today);
  const base = timingUrgency(item.timing, todayIso);

  if (!isComputableRecurrence(item.timing)) {
    return {
      ...base,
      // A canonical monthly entry has no root doneAt. Its mere presence must
      // not make a non-computable item Done — only an explicit simple mark does.
      done: simpleDoneAt(state) !== undefined,
      occurrences: [],
      oldestUnfinishedOccurrence: null,
      latestDoneOccurrence: null,
      missedCount: 0,
    };
  }

  if (!isMonthlyState(state)) {
    // Transitional pre-cutover read: no tracking baseline exists yet, so the
    // legacy next-occurrence projection and doneThrough watermark remain the
    // only honest reading. Once the sparse state exists, the branch below owns
    // monthly aggregate behavior.
    const dueDate = nextOccurrence(item.timing.dayOfMonth, todayIso);
    return {
      ...base,
      done: state?.doneThrough !== undefined && dueDate <= state.doneThrough,
      occurrences: [],
      oldestUnfinishedOccurrence: null,
      latestDoneOccurrence: null,
      missedCount: 0,
    };
  }

  const horizon = nextOccurrence(item.timing.dayOfMonth, todayIso);
  const occurrenceDates = trackedOccurrenceDates(
    item.timing.dayOfMonth,
    state.trackingFrom,
    horizon,
  );
  const occurrences = occurrenceDates.map((dueDate): ActionItemOccurrence => {
    const done = readDoneOccurrence(state.doneOccurrences[dueDate]);
    if (done) return { dueDate, state: 'done', doneAt: done.doneAt };
    return { dueDate, state: dueDate < todayIso ? 'missed' : 'pending' };
  });

  const oldestUnfinishedOccurrence = occurrences.find((occurrence) => occurrence.state !== 'done') ?? null;
  let latestDoneOccurrence: ActionItemOccurrence | null = null;
  for (const occurrence of occurrences) {
    if (occurrence.state === 'done') latestDoneOccurrence = occurrence;
  }
  const missedCount = occurrences.filter((occurrence) => occurrence.state === 'missed').length;
  const done = occurrences.length > 0 && oldestUnfinishedOccurrence === null;

  // An unfinished backlog drives the row. In the early-Done case there is no
  // unfinished Occurrence, so the horizon Occurrence (always the last tracked
  // one) still gives the row its date and Urgency without reading as missed.
  const drivingDueDate =
    oldestUnfinishedOccurrence?.dueDate ?? occurrences.at(-1)?.dueDate ?? horizon;
  const days = daysBetween(todayIso, drivingDueDate);
  const urgency = bucket(days);
  const label =
    urgency === 'later'
      ? item.timing.scheduleLabel
      : `${dueLabel(days, drivingDueDate)} · ${item.timing.scheduleLabel}`;

  return {
    urgency,
    label,
    dueDate: drivingDueDate,
    done,
    occurrences,
    oldestUnfinishedOccurrence,
    latestDoneOccurrence,
    missedCount,
  };
}

/**
 * Buckets an Action Item's timing against `today` (local calendar day) and
 * labels it. This compatibility wrapper delegates to `projectActionItem`;
 * pass `state` whenever the caller has it — monthly Urgency is state-aware.
 */
export function actionUrgency(
  timing: ActionTiming,
  today: Date,
  state?: ActionItemDoneState,
): ActionUrgency {
  const projection = projectActionItem({ timing }, state, today);
  return { urgency: projection.urgency, label: projection.label, dueDate: projection.dueDate };
}

/**
 * The single definition of whether an Action Item is Done today (ADR 0013).
 * Compatibility wrapper over `projectActionItem`; non-computable timing keeps
 * its Done-until-undone behavior, while canonical monthly state is aggregate
 * Done only when every tracked Occurrence is Done.
 */
export function isDone(
  item: Pick<ActionItem, 'timing'>,
  state: ActionItemDoneState | undefined,
  today: Date,
): boolean {
  return projectActionItem(item, state, today).done;
}

/**
 * The transitional Done mark the pre-v2.1 write path stores: `doneAt` plus,
 * for a computable recurrence, the legacy `doneThrough` watermark. New sparse
 * monthly writes use `applyDoneOccurrence` instead; this helper remains so
 * existing callers compile until the Host write slice migrates them.
 * @deprecated Transitional legacy write shape — sparse monthly helpers are the canonical model.
 */
export function doneMark(item: Pick<ActionItem, 'timing'>, now: Date): ActionItemDoneState {
  if (isComputableRecurrence(item.timing)) {
    return {
      doneAt: now.toISOString(),
      doneThrough: nextOccurrence(item.timing.dayOfMonth, localIso(now)),
    };
  }
  return { doneAt: now.toISOString() };
}

/**
 * Stable fingerprint of the computable monthly schedule a sparse state
 * belongs to. It deliberately excludes `scheduleLabel`, which is presentational;
 * a changed cadence or `dayOfMonth` produces a different fingerprint. `null`
 * means the timing is not computable and has no Occurrence schedule.
 */
export function scheduleFingerprint(timing: ActionTiming): string | null {
  if (!isComputableRecurrence(timing)) return null;
  return `RECURRING:MONTHLY:dayOfMonth=${timing.dayOfMonth}`;
}

/**
 * Validates a targeted Occurrence write against the clamped monthly schedule,
 * tracking baseline, and projection horizon (the next Occurrence on/after
 * `today`, inclusive). This is a pure check only — the Host write path owns
 * authorization and persistence.
 */
export function isValidOccurrenceDueDate(
  item: Pick<ActionItem, 'timing'>,
  state: ActionItemDoneState | undefined,
  occurrenceDueDate: string,
  today: Date,
): boolean {
  if (!isComputableRecurrence(item.timing)) return false;
  if (!isMonthlyState(state) || !isIsoDate(occurrenceDueDate)) return false;
  const horizon = nextOccurrence(item.timing.dayOfMonth, localIso(today));
  if (occurrenceDueDate > horizon) return false;
  const firstTracked = firstOccurrenceOnOrAfter(item.timing.dayOfMonth, state.trackingFrom);
  if (occurrenceDueDate < firstTracked) return false;
  return occurrenceDueDate === occurrenceInMonth(
    item.timing.dayOfMonth,
    Number(occurrenceDueDate.slice(0, 4)),
    Number(occurrenceDueDate.slice(5, 7)),
  );
}

/**
 * Returns a new canonical sparse state with one Occurrence marked Done. The
 * input is never mutated, and transitional root `doneAt`/`doneThrough` fields
 * are not carried into the canonical write shape. Validate the date first
 * with `isValidOccurrenceDueDate`.
 */
export function applyDoneOccurrence(
  state: MonthlyActionItemDoneState,
  occurrenceDueDate: string,
  doneAt: Date | string,
): MonthlyActionItemDoneState {
  return {
    trackingFrom: state.trackingFrom,
    scheduleFingerprint: state.scheduleFingerprint,
    doneOccurrences: {
      ...state.doneOccurrences,
      [occurrenceDueDate]: {
        doneAt: doneAt instanceof Date ? doneAt.toISOString() : doneAt,
      },
    },
  };
}

/**
 * Returns a new canonical sparse state with one Occurrence's Done mark
 * removed. Other sparse history is retained verbatim and the input is never
 * mutated.
 */
export function removeDoneOccurrence(
  state: MonthlyActionItemDoneState,
  occurrenceDueDate: string,
): MonthlyActionItemDoneState {
  const doneOccurrences = { ...state.doneOccurrences };
  delete doneOccurrences[occurrenceDueDate];
  return {
    trackingFrom: state.trackingFrom,
    scheduleFingerprint: state.scheduleFingerprint,
    doneOccurrences,
  };
}

/**
 * The next clamped date carrying `dayOfMonth` on or after `todayIso`
 * (`YYYY-MM-DD`). Every month has an Occurrence: a day beyond the month's
 * length clamps to its last day, including leap-year February.
 */
export function nextOccurrence(dayOfMonth: number, todayIso: string): string {
  return firstOccurrenceOnOrAfter(dayOfMonth, todayIso);
}

/** Occurrence dates from the first one on/after `trackingFrom` through `horizon`, inclusive. */
function trackedOccurrenceDates(dayOfMonth: number, trackingFrom: string, horizon: string): string[] {
  const first = firstOccurrenceOnOrAfter(dayOfMonth, trackingFrom);
  if (first > horizon) return [];
  const dates: string[] = [];
  let year = Number(first.slice(0, 4));
  let month = Number(first.slice(5, 7));
  for (;;) {
    const current = occurrenceInMonth(dayOfMonth, year, month);
    if (current > horizon) return dates;
    dates.push(current);
    month += 1;
    if (month === 13) {
      month = 1;
      year += 1;
    }
  }
}

function firstOccurrenceOnOrAfter(dayOfMonth: number, iso: string): string {
  let year = Number(iso.slice(0, 4));
  let month = Number(iso.slice(5, 7));
  let candidate = occurrenceInMonth(dayOfMonth, year, month);
  if (candidate >= iso) return candidate;
  month += 1;
  if (month === 13) {
    month = 1;
    year += 1;
  }
  candidate = occurrenceInMonth(dayOfMonth, year, month);
  return candidate;
}

function occurrenceInMonth(dayOfMonth: number, year: number, month: number): string {
  return `${year}-${pad2(month)}-${pad2(Math.min(dayOfMonth, daysInMonth(year, month)))}`;
}

function readDoneOccurrence(value: DoneOccurrenceState | undefined): DoneOccurrenceState | null {
  return value && typeof value.doneAt === 'string' ? value : null;
}

/** Runtime-tolerant read of the simple mark, including any extra root field on a malformed monthly entry. */
function simpleDoneAt(state: ActionItemDoneState | undefined): string | undefined {
  if (!state || !('doneAt' in state) || typeof state.doneAt !== 'string') return undefined;
  return state.doneAt;
}

function timingUrgency(timing: ActionTiming, todayIso: string): ActionUrgency {
  switch (timing.kind) {
    case 'FIXED_DATE': {
      const days = daysBetween(todayIso, timing.dueDate);
      return { urgency: bucket(days), label: dueLabel(days, timing.dueDate), dueDate: timing.dueDate };
    }
    case 'RECURRING': {
      if (!isComputableRecurrence(timing)) {
        return { urgency: 'later', label: timing.scheduleLabel, dueDate: null };
      }
      const dueDate = nextOccurrence(timing.dayOfMonth, todayIso);
      const days = daysBetween(todayIso, dueDate);
      const urgency = bucket(days);
      const label = urgency === 'thisWeek' ? `${dueLabel(days, dueDate)} · ${timing.scheduleLabel}` : timing.scheduleLabel;
      return { urgency, label, dueDate };
    }
    case 'NOTICE_PERIOD': {
      const { duration, unit, anchor } = timing;
      const word = NOTICE_UNITS[unit] + (duration === 1 ? '’s' : 's’');
      return { urgency: 'later', label: `${duration} ${word} notice · ${anchor}`, dueDate: null };
    }
    case 'NONE':
      return { urgency: 'noDate', label: null, dueDate: null };
  }
}

function bucket(days: number): Urgency {
  return days < 0 ? 'overdue' : days <= WEEK_DAYS ? 'thisWeek' : 'later';
}

/** Relative inside the week window either side of today, absolute beyond it. */
function dueLabel(days: number, iso: string): string {
  if (days === 0) return 'Due today';
  if (days === -1) return 'Due yesterday';
  if (days === 1) return 'Due tomorrow';
  if (days < 0 && days >= -WEEK_DAYS) return `Due ${-days} days ago`;
  if (days > 0 && days <= WEEK_DAYS) return `Due in ${days} days`;
  return `Due ${utcDate(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' })}`;
}

function daysBetween(fromIso: string, toIso: string): number {
  return Math.round((utcDate(toIso).getTime() - utcDate(fromIso).getTime()) / DAY_MS);
}

function utcDate(iso: string): Date {
  return new Date(`${iso}T00:00:00Z`);
}

function isIsoDate(iso: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return false;
  const year = Number(iso.slice(0, 4));
  const month = Number(iso.slice(5, 7));
  const day = Number(iso.slice(8, 10));
  return month >= 1 && month <= 12 && day >= 1 && day <= daysInMonth(year, month);
}

function daysInMonth(year: number, month: number): number {
  switch (month) {
    case 2:
      return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0) ? 29 : 28;
    case 4:
    case 6:
    case 9:
    case 11:
      return 30;
    default:
      return 31;
  }
}

function localIso(date: Date): string {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

/**
 * Occurrence progressive-disclosure rules shared by Host and Guest (issues
 * #190/#191): short intentional histories render whole; longer ones lead
 * with the oldest unfinished Occurrence and the five most recent tracked
 * Occurrences, with the middle behind one explicit Show all row.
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
  return localIso(date);
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}
