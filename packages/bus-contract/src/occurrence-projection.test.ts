import { describe, expect, it } from 'vitest';
import {
  actionUrgency,
  applyDoneOccurrence,
  isDone,
  isValidOccurrenceDueDate,
  projectActionItem,
  removeDoneOccurrence,
  scheduleFingerprint,
  type ActionItem,
  type ActionTiming,
  type MonthlyActionItemDoneState,
} from './index.js';

const TODAY = new Date(2026, 9, 22); // Thu 22 Oct 2026, local

const monthlyTiming = (dayOfMonth: number): ActionTiming => ({
  kind: 'RECURRING',
  cadence: 'MONTHLY',
  dayOfMonth,
  scheduleLabel: 'Monthly rent',
});

const monthlyItem = (dayOfMonth: number): Pick<ActionItem, 'timing'> => ({
  timing: monthlyTiming(dayOfMonth),
});

const monthlyState = (
  dayOfMonth: number,
  trackingFrom: string,
  doneOccurrences: Record<string, string> = {},
): MonthlyActionItemDoneState => ({
  trackingFrom,
  scheduleFingerprint: scheduleFingerprint(monthlyTiming(dayOfMonth))!,
  doneOccurrences: Object.fromEntries(
    Object.entries(doneOccurrences).map(([dueDate, doneAt]) => [dueDate, { doneAt }]),
  ),
});

const dates = (projection: ReturnType<typeof projectActionItem>) =>
  projection.occurrences.map((occurrence) => occurrence.dueDate);

describe('projectActionItem — clamped monthly Occurrences', () => {
  it('clamps a day-of-month beyond the month length to month-end', () => {
    const projection = projectActionItem(
      monthlyItem(31),
      monthlyState(31, '2026-01-01'),
      new Date(2026, 3, 15),
    );

    expect(dates(projection)).toEqual(['2026-01-31', '2026-02-28', '2026-03-31', '2026-04-30']);
  });

  it('clamps February 29th to February 28th outside leap years', () => {
    const projection = projectActionItem(
      monthlyItem(29),
      monthlyState(29, '2027-01-01'),
      new Date(2027, 1, 10),
    );

    expect(dates(projection)).toEqual(['2027-01-29', '2027-02-28']);
  });

  it('keeps February 29th in leap years', () => {
    const projection = projectActionItem(
      monthlyItem(29),
      monthlyState(29, '2028-01-01'),
      new Date(2028, 1, 10),
    );

    expect(dates(projection)).toEqual(['2028-01-29', '2028-02-29']);
  });

  it('starts tracking at the first clamped Occurrence on or after trackingFrom', () => {
    const projection = projectActionItem(
      monthlyItem(5),
      monthlyState(5, '2026-10-10'),
      new Date(2026, 10, 1),
    );

    expect(dates(projection)).toEqual(['2026-11-05']);
  });

  it('includes the next Occurrence on or after today and no later Occurrences', () => {
    const projection = projectActionItem(
      monthlyItem(3),
      monthlyState(3, '2026-10-01'),
      TODAY,
    );

    expect(dates(projection)).toEqual(['2026-10-03', '2026-11-03']);
  });

  it('includes today’s Occurrence without already adding the following Occurrence', () => {
    const projection = projectActionItem(
      monthlyItem(22),
      monthlyState(22, '2026-10-01'),
      TODAY,
    );

    expect(dates(projection)).toEqual(['2026-10-22']);
  });
});

describe('projectActionItem — sparse Done/Missed/Pending derivation', () => {
  it('derives unfinished past Occurrences as Missed and future ones as Pending without persisting them', () => {
    const projection = projectActionItem(
      monthlyItem(25),
      monthlyState(25, '2026-09-01'),
      TODAY,
    );

    expect(projection.occurrences).toEqual([
      { dueDate: '2026-09-25', state: 'missed' },
      { dueDate: '2026-10-25', state: 'pending' },
    ]);
    expect(projection.missedCount).toBe(1);
    expect(projection.done).toBe(false);
  });

  it('reads sparse Done entries by exact dueDate and keeps their doneAt provenance', () => {
    const projection = projectActionItem(
      monthlyItem(25),
      monthlyState(25, '2026-09-01', { '2026-09-25': '2026-09-25T12:00:00.000Z' }),
      TODAY,
    );

    expect(projection.occurrences[0]).toEqual({
      dueDate: '2026-09-25',
      state: 'done',
      doneAt: '2026-09-25T12:00:00.000Z',
    });
    expect(projection.missedCount).toBe(0);
  });

  it('the oldest unfinished Occurrence drives aggregate Urgency and dueDate', () => {
    const projection = projectActionItem(
      monthlyItem(5),
      monthlyState(5, '2026-09-01', { '2026-09-05': '2026-09-05T12:00:00.000Z' }),
      TODAY,
    );

    expect(projection.oldestUnfinishedOccurrence?.dueDate).toBe('2026-10-05');
    expect(projection.urgency).toBe('overdue');
    expect(projection.dueDate).toBe('2026-10-05');
  });

  it('a newer Done Occurrence never hides an older miss', () => {
    const projection = projectActionItem(
      monthlyItem(5),
      monthlyState(5, '2026-09-01', { '2026-10-05': '2026-10-05T12:00:00.000Z' }),
      TODAY,
    );

    expect(projection.urgency).toBe('overdue');
    expect(projection.dueDate).toBe('2026-09-05');
    expect(projection.oldestUnfinishedOccurrence?.dueDate).toBe('2026-09-05');
    expect(projection.latestDoneOccurrence?.dueDate).toBe('2026-10-05');
    expect(projection.done).toBe(false);
  });

  it('is aggregate Done only when every tracked Occurrence is Done', () => {
    const allDone = projectActionItem(
      monthlyItem(25),
      monthlyState(25, '2026-10-01', { '2026-10-25': '2026-10-20T12:00:00.000Z' }),
      TODAY,
    );

    expect(allDone.done).toBe(true);
    expect(allDone.oldestUnfinishedOccurrence).toBeNull();
    expect(allDone.latestDoneOccurrence?.dueDate).toBe('2026-10-25');
    expect(allDone.dueDate).toBe('2026-10-25');
    expect(allDone.urgency).toBe('thisWeek');
  });

  it('an early Done Occurrence returns automatically when the next Occurrence enters the projection', () => {
    const state = monthlyState(25, '2026-10-01', {
      '2026-10-25': '2026-10-20T12:00:00.000Z',
    });

    expect(projectActionItem(monthlyItem(25), state, TODAY).done).toBe(true);
    const returned = projectActionItem(monthlyItem(25), state, new Date(2026, 9, 26));
    expect(returned.done).toBe(false);
    expect(returned.oldestUnfinishedOccurrence?.dueDate).toBe('2026-11-25');
    expect(returned.urgency).toBe('later');
  });

  it('exposes the aggregate Mark done and Undo targets', () => {
    const projection = projectActionItem(
      monthlyItem(5),
      monthlyState(5, '2026-08-01', {
        '2026-09-05': '2026-09-05T12:00:00.000Z',
        '2026-10-05': '2026-10-05T12:00:00.000Z',
      }),
      TODAY,
    );

    // Pending Mark done targets the oldest unfinished Occurrence.
    expect(projection.oldestUnfinishedOccurrence?.dueDate).toBe('2026-08-05');
    // Aggregate Undo targets the latest Done Occurrence.
    expect(projection.latestDoneOccurrence?.dueDate).toBe('2026-10-05');
  });
});

describe('projectActionItem — non-computable timing', () => {
  it('keeps FIXED_DATE, NOTICE_PERIOD, and NONE behavior unchanged, with no Occurrences', () => {
    expect(
      projectActionItem({ timing: { kind: 'FIXED_DATE', dueDate: '2026-10-24' } }, undefined, TODAY),
    ).toMatchObject({
      urgency: 'thisWeek',
      label: 'Due in 2 days',
      dueDate: '2026-10-24',
      done: false,
      occurrences: [],
    });
    expect(
      projectActionItem(
        { timing: { kind: 'NOTICE_PERIOD', duration: 3, unit: 'MONTHS', anchor: 'moving out' } },
        undefined,
        TODAY,
      ),
    ).toMatchObject({ urgency: 'later', label: '3 months’ notice · moving out', dueDate: null, occurrences: [] });
    expect(projectActionItem({ timing: { kind: 'NONE' } }, undefined, TODAY)).toMatchObject({
      urgency: 'noDate',
      label: null,
      dueDate: null,
      occurrences: [],
    });
  });

  it('does not treat the mere presence of monthly state as Done for a non-computable item', () => {
    const projection = projectActionItem(
      { timing: { kind: 'NONE' } },
      monthlyState(25, '2026-10-01'),
      TODAY,
    );

    expect(projection.done).toBe(false);
    expect(projection.occurrences).toEqual([]);
    expect(projection.urgency).toBe('noDate');
  });

  it('keeps uncomputable recurrences Done until undone through their simple doneAt mark', () => {
    const projection = projectActionItem(
      { timing: { kind: 'RECURRING', cadence: 'WEEKLY', scheduleLabel: 'Weekly' } },
      { doneAt: '2026-10-20T12:00:00.000Z' },
      TODAY,
    );

    expect(projection).toMatchObject({
      done: true,
      urgency: 'later',
      label: 'Weekly',
      dueDate: null,
      occurrences: [],
      missedCount: 0,
    });
  });
});

describe('scheduleFingerprint', () => {
  it('is stable for the same monthly schedule and changes with dayOfMonth, not the presentational label', () => {
    expect(scheduleFingerprint(monthlyTiming(25))).toBe(scheduleFingerprint(monthlyTiming(25)));
    expect(
      scheduleFingerprint({
        kind: 'RECURRING',
        cadence: 'MONTHLY',
        dayOfMonth: 25,
        scheduleLabel: 'Rent due',
      }),
    ).toBe(scheduleFingerprint(monthlyTiming(25)));
    expect(scheduleFingerprint(monthlyTiming(25))).not.toBe(scheduleFingerprint(monthlyTiming(26)));
  });

  it('is null for non-computable timing', () => {
    expect(scheduleFingerprint({ kind: 'NONE' })).toBeNull();
    expect(
      scheduleFingerprint({ kind: 'RECURRING', cadence: 'WEEKLY', dayOfMonth: 25, scheduleLabel: 'weekly' }),
    ).toBeNull();
    expect(
      scheduleFingerprint({ kind: 'RECURRING', cadence: 'MONTHLY', scheduleLabel: 'loose' }),
    ).toBeNull();
  });
});

describe('isValidOccurrenceDueDate', () => {
  const item = monthlyItem(31);
  const state = monthlyState(31, '2026-01-20');

  it('accepts an actual clamped Occurrence from the baseline through the projection horizon', () => {
    expect(isValidOccurrenceDueDate(item, state, '2026-01-31', new Date(2026, 0, 15))).toBe(true);
    expect(isValidOccurrenceDueDate(item, state, '2026-02-28', new Date(2026, 1, 1))).toBe(true);
  });

  it('accepts the leap-year February clamp', () => {
    expect(isValidOccurrenceDueDate(item, state, '2028-02-29', new Date(2028, 1, 1))).toBe(true);
  });

  it('rejects dates off the clamped schedule', () => {
    expect(isValidOccurrenceDueDate(item, state, '2026-02-27', new Date(2026, 0, 15))).toBe(false);
    expect(isValidOccurrenceDueDate(item, state, '2026-02-29', new Date(2026, 0, 15))).toBe(false);
  });

  it('rejects Occurrences before the tracking baseline', () => {
    expect(isValidOccurrenceDueDate(item, state, '2025-12-31', new Date(2026, 0, 15))).toBe(false);
    const midMonthItem = monthlyItem(15);
    const midMonthState = monthlyState(15, '2026-01-20');
    expect(isValidOccurrenceDueDate(midMonthItem, midMonthState, '2026-01-15', new Date(2026, 0, 21))).toBe(false);
    expect(isValidOccurrenceDueDate(midMonthItem, midMonthState, '2026-02-15', new Date(2026, 0, 21))).toBe(true);
  });

  it('rejects Occurrences beyond the next Occurrence on or after today', () => {
    expect(isValidOccurrenceDueDate(item, state, '2026-03-31', new Date(2026, 0, 15))).toBe(false);
  });

  it('rejects malformed dates and non-computable timing', () => {
    expect(isValidOccurrenceDueDate(item, state, '31 Jan 2026', new Date(2026, 0, 15))).toBe(false);
    expect(
      isValidOccurrenceDueDate({ timing: { kind: 'NONE' } }, state, '2026-01-31', new Date(2026, 0, 15)),
    ).toBe(false);
  });
});

describe('compatibility wrappers', () => {
  it('isDone delegates aggregate monthly Done to the shared projection', () => {
    const state = monthlyState(25, '2026-10-01', {
      '2026-10-25': '2026-10-20T12:00:00.000Z',
    });

    expect(isDone(monthlyItem(25), state, TODAY)).toBe(true);
    expect(isDone(monthlyItem(25), state, new Date(2026, 9, 26))).toBe(false);
  });

  it('actionUrgency delegates state-aware monthly Urgency to the shared projection', () => {
    const state = monthlyState(5, '2026-09-01');

    expect(actionUrgency(monthlyTiming(5), TODAY, state)).toEqual({
      urgency: 'overdue',
      label: 'Due 5 Sept 2026 · Monthly rent',
      dueDate: '2026-09-05',
    });
  });
});

describe('sparse Done Occurrence writes', () => {
  it('applyDoneOccurrence adds one entry immutably in canonical form, retaining sparse history', () => {
    const before = monthlyState(25, '2026-09-01', {
      '2026-09-25': '2026-09-25T12:00:00.000Z',
    });
    const after = applyDoneOccurrence(before, '2026-10-25', new Date('2026-10-20T12:00:00.000Z'));

    expect(before.doneOccurrences).toEqual({
      '2026-09-25': { doneAt: '2026-09-25T12:00:00.000Z' },
    });
    expect(after).toEqual({
      trackingFrom: '2026-09-01',
      scheduleFingerprint: before.scheduleFingerprint,
      doneOccurrences: {
        '2026-09-25': { doneAt: '2026-09-25T12:00:00.000Z' },
        '2026-10-25': { doneAt: '2026-10-20T12:00:00.000Z' },
      },
    });
    expect(after).not.toBe(before);
  });

  it('removeDoneOccurrence removes only the targeted entry immutably', () => {
    const before = monthlyState(25, '2026-10-01', {
      '2026-09-25': '2026-09-25T12:00:00.000Z',
      '2026-10-25': '2026-10-20T12:00:00.000Z',
    });
    const after = removeDoneOccurrence(before, '2026-10-25');

    expect(before.doneOccurrences['2026-10-25']).toBeDefined();
    expect(after.doneOccurrences).toEqual({
      '2026-09-25': { doneAt: '2026-09-25T12:00:00.000Z' },
    });
    expect(after).not.toBe(before);
  });
});
