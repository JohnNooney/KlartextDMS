import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IdentifiedActionItem, MonthlyActionItemDoneState } from '@klartext/bus-contract';
import { actionItemStates, doneSender, sessionProbe, setActionItemDone } from './session-store';

// Issue #188 / ADR 0013: the Guest's optimistic aggregate row action targets
// one Occurrence — Mark done the oldest unfinished one, Undo the latest Done
// one — and sends that date to the Host.
describe('session-store monthly Occurrence Done writes', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 9, 22, 9));
  });
  afterEach(() => {
    actionItemStates.value = {};
    doneSender.value = null;
    vi.useRealTimers();
  });

  const item: IdentifiedActionItem = {
    id: 'ai_rent',
    text: 'Pay rent',
    sourceQuote: 'Miete',
    timing: {
      kind: 'RECURRING',
      cadence: 'MONTHLY',
      dayOfMonth: 25,
      scheduleLabel: 'Monthly by the 25th',
    },
  };
  const state = (doneOccurrences: Record<string, string>): MonthlyActionItemDoneState => ({
    trackingFrom: '2026-09-01',
    scheduleFingerprint: 'RECURRING:MONTHLY:dayOfMonth=25',
    doneOccurrences: Object.fromEntries(
      Object.entries(doneOccurrences).map(([dueDate, doneAt]) => [dueDate, { doneAt }]),
    ),
  });

  it('Mark done optimistically targets the oldest unfinished Occurrence', () => {
    actionItemStates.value = { [item.id]: state({}) };
    const send = vi.fn();
    doneSender.value = send;

    setActionItemDone(item, true);

    const written = actionItemStates.value[item.id] as MonthlyActionItemDoneState;
    expect(Object.keys(written.doneOccurrences)).toEqual(['2026-09-25']);
    expect(send).toHaveBeenCalledWith(item.id, true, '2026-09-25');
  });

  it('aggregate Undo optimistically reopens the latest Done Occurrence only', () => {
    actionItemStates.value = {
      [item.id]: state({
        '2026-09-25': '2026-09-25T08:00:00.000Z',
        '2026-10-25': '2026-10-20T08:00:00.000Z',
      }),
    };
    const send = vi.fn();
    doneSender.value = send;

    setActionItemDone(item, false);

    const written = actionItemStates.value[item.id] as MonthlyActionItemDoneState;
    expect(written.doneOccurrences).toEqual({
      '2026-09-25': { doneAt: '2026-09-25T08:00:00.000Z' },
    });
    expect(send).toHaveBeenCalledWith(item.id, false, '2026-10-25');
  });

  it('per-Occurrence Undo optimistically reopens exactly that visible Done Occurrence', () => {
    actionItemStates.value = {
      [item.id]: state({
        '2026-09-25': '2026-09-25T08:00:00.000Z',
        '2026-10-25': '2026-10-20T08:00:00.000Z',
      }),
    };
    const send = vi.fn();
    doneSender.value = send;

    setActionItemDone(item, false, '2026-09-25');

    const written = actionItemStates.value[item.id] as MonthlyActionItemDoneState;
    expect(written.doneOccurrences).toEqual({
      '2026-10-25': { doneAt: '2026-10-20T08:00:00.000Z' },
    });
    expect(send).toHaveBeenCalledWith(item.id, false, '2026-09-25');
  });

  it('refuses locally to mark a non-oldest unfinished Occurrence done', () => {
    const before = state({});
    actionItemStates.value = { [item.id]: before };
    const send = vi.fn();
    doneSender.value = send;

    // The oldest unfinished Occurrence is 2026-09-25; the detail never offers
    // this later target, and the store does not honor it if asked anyway.
    setActionItemDone(item, true, '2026-10-25');

    expect(actionItemStates.value[item.id]).toEqual(before);
    expect(send).not.toHaveBeenCalled();
  });

  it('the authoritative Host push rolls back an optimistic Occurrence write', () => {
    const authoritative = state({});
    actionItemStates.value = { [item.id]: authoritative };

    setActionItemDone(item, true, '2026-09-25');
    expect(
      Object.keys((actionItemStates.value[item.id] as MonthlyActionItemDoneState).doneOccurrences),
    ).toEqual(['2026-09-25']);

    sessionProbe.actionItemStatesApplied({ [item.id]: authoritative });

    expect(actionItemStates.value[item.id]).toEqual(authoritative);
  });
});
