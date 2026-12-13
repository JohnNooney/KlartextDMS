import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IdentifiedActionItem, MonthlyActionItemDoneState } from '@klartext/bus-contract';
import { actionItemStates, doneSender, setActionItemDone } from './session-store';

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
});
