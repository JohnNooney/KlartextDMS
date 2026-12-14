import { mount } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ExtractionRecord,
  IdentifiedActionItem,
  MonthlyActionItemDoneState,
} from '@klartext/bus-contract';
import { goldenFixtureMessages } from '@klartext/bus-contract';
import ExtractionPanel from './ExtractionPanel.vue';

// Issue #190 / ADR 0013: Guest Action Item rows stay aggregate; their tracked
// monthly Occurrences are progressive disclosure with targeted Mark done and
// per-Occurrence Undo.
describe('Guest Occurrence detail (issue #190)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 9, 22, 9));
  });
  afterEach(() => vi.useRealTimers());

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

  function monthlyState(
    trackingFrom: string,
    doneDates: string[] = [],
  ): MonthlyActionItemDoneState {
    return {
      trackingFrom,
      scheduleFingerprint: 'RECURRING:MONTHLY:dayOfMonth=25',
      doneOccurrences: Object.fromEntries(
        doneDates.map((dueDate) => [dueDate, { doneAt: `${dueDate}T08:00:00.000Z` }]),
      ),
    };
  }

  function extraction(createdAt = new Date(2026, 9, 20)): ExtractionRecord {
    return {
      ...goldenFixtureMessages.AI_PROCESSING_SUCCESS.payload.extraction,
      extractionStatus: 'COMPLETE',
      actionItems: [item],
      keyTakeaways: [],
      createdAt: { seconds: Math.floor(createdAt.getTime() / 1000), nanoseconds: 0 },
    } as ExtractionRecord;
  }

  function mountPanel(
    state: MonthlyActionItemDoneState,
    createdAt?: Date,
  ): ReturnType<typeof mount> {
    return mount(ExtractionPanel, {
      props: {
        extraction: extraction(createdAt),
        actionItemStates: { [item.id]: state },
      },
    });
  }

  async function expandDetail(wrapper: ReturnType<typeof mount>) {
    const toggle = wrapper.find('[data-occurrence-detail] > button');
    expect(toggle.text()).toContain('Occurrence detail');
    expect(toggle.attributes('aria-expanded')).toBe('false');
    await toggle.trigger('click');
    expect(toggle.attributes('aria-expanded')).toBe('true');
    return toggle;
  }

  it('starts collapsed and expands a short history in full with Done, Missed, and Pending labels', async () => {
    const wrapper = mountPanel(monthlyState('2026-08-01', ['2026-09-25']));
    expect(wrapper.findAll('[data-occurrence-row]')).toHaveLength(0);

    await expandDetail(wrapper);

    const rows = wrapper.findAll('[data-occurrence-row]');
    expect(rows).toHaveLength(3);
    expect(rows.map((row) => row.find('time').text())).toEqual([
      '25 August 2026',
      '25 September 2026',
      '25 October 2026',
    ]);
    expect(rows.map((row) => row.find('[data-occurrence-state]').text())).toEqual([
      'Missed',
      'Done',
      'Pending',
    ]);
    expect(wrapper.text()).not.toContain('Show all');
  });

  it('truncates a long history to the oldest unfinished Occurrence plus the five most recent', async () => {
    const wrapper = mountPanel(monthlyState('2025-01-01'));
    await expandDetail(wrapper);

    const rows = wrapper.findAll('[data-occurrence-row]');
    expect(rows).toHaveLength(6);
    expect(rows.map((row) => row.find('time').text())).toEqual([
      '25 January 2025',
      '25 June 2026',
      '25 July 2026',
      '25 August 2026',
      '25 September 2026',
      '25 October 2026',
    ]);
    expect(wrapper.text()).toContain('16 more Occurrences · Show all');
    expect(wrapper.text()).not.toContain('25 February 2026');
  });

  it('Show all reveals the complete intentional history', async () => {
    const wrapper = mountPanel(monthlyState('2025-01-01'));
    await expandDetail(wrapper);

    const showAll = wrapper.findAll('button').find((button) =>
      button.text().includes('16 more Occurrences · Show all'),
    );
    await showAll!.trigger('click');

    expect(wrapper.findAll('[data-occurrence-row]')).toHaveLength(22);
    expect(wrapper.text()).toContain('25 February 2026');
    expect(wrapper.text()).not.toContain('more Occurrences · Show all');
  });

  it('makes the oldest unfinished Mark done target explicit and emits its date', async () => {
    const wrapper = mountPanel(monthlyState('2026-08-01'));
    await expandDetail(wrapper);

    const markDone = wrapper.findAll('button').find((button) =>
      button.text().startsWith('Mark ') && button.text().endsWith(' done'),
    );
    expect(markDone?.text()).toBe('Mark 25 August 2026 done');
    await markDone!.trigger('click');

    expect(wrapper.emitted('doneToggled')).toEqual([[item, true, '2026-08-25']]);
  });

  it('keeps non-oldest unfinished Occurrences display-only', async () => {
    const wrapper = mountPanel(monthlyState('2026-08-01'));
    await expandDetail(wrapper);

    const markButtons = wrapper
      .findAll('[data-occurrence-row] button')
      .filter((button) => button.text().startsWith('Mark '));
    expect(markButtons.map((button) => button.text())).toEqual(['Mark 25 August 2026 done']);
    expect(wrapper.text()).toContain('25 October 2026');
  });

  it('gives every visible Done Occurrence its own targeted Undo', async () => {
    const wrapper = mountPanel(monthlyState('2026-08-01', ['2026-09-25']));
    await expandDetail(wrapper);

    const undo = wrapper.find('button[aria-label="Undo 25 September 2026"]');
    expect(undo.exists()).toBe(true);
    await undo.trigger('click');

    expect(wrapper.emitted('doneToggled')).toEqual([[item, false, '2026-09-25']]);
  });

  it('keeps detail available on a fully Done aggregate row, whose aggregate Undo stays untargeted', async () => {
    const wrapper = mountPanel(
      monthlyState('2026-08-01', ['2026-08-25', '2026-09-25', '2026-10-25']),
    );
    const doneGroup = wrapper.findAll('button').find((button) => button.text().includes('Done (1)'));
    await doneGroup!.trigger('click');

    await expandDetail(wrapper);
    expect(wrapper.findAll('[data-occurrence-row]')).toHaveLength(3);
    expect(wrapper.findAll('button[aria-label^="Undo "]')).toHaveLength(3);

    await wrapper.find('button[aria-label="Mark not done"]').trigger('click');
    expect(wrapper.emitted('doneToggled')).toEqual([[item, false]]);
  });

  it('uses trackingFrom as the history start in the re-analysis backlog explanation', async () => {
    // extraction.createdAt is only the available re-analysis proxy; the copy
    // anchors the visible history at trackingFrom (10 January), not at the
    // first clamped Occurrence (25 January) or the Extraction date.
    const wrapper = mountPanel(monthlyState('2025-01-10'), new Date(2026, 9, 20));
    await expandDetail(wrapper);

    expect(wrapper.text()).toContain(
      'Occurrence history starts 10 January 2025. Re-analysis keeps history from the original Document date rather than starting it today.',
    );
  });
});
