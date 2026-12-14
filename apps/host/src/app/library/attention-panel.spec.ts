import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ActionItemOccurrence, ActionItemOccurrenceState } from '@klartext/bus-contract';
import { AttentionPanel } from './attention-panel';
import type { AttentionGroup, AttentionItem } from './attention-overview';

const item = (id: string, text: string, overrides: Partial<AttentionItem> = {}): AttentionItem => ({
  id,
  text,
  documentId: `doc-${id}`,
  documentTitle: 'Mietvertrag 2024',
  path: 'Verträge / Wohnung',
  page: 3,
  sourceQuote: 'Quelle',
  timingLabel: 'Due in 3 days · Monthly by the 25th',
  occurrences: [],
  oldestUnfinishedOccurrence: null,
  latestDoneOccurrence: null,
  missedCount: 0,
  trackingFrom: null,
  scheduleLabel: null,
  extractionDateIso: '2026-10-20',
  ...overrides,
});

const groups = (items: AttentionItem[]): AttentionGroup[] =>
  items.length
    ? [
        {
          key: items.some((entry) => entry.missedCount > 0) ? 'overdue' : 'thisWeek',
          label: items.some((entry) => entry.missedCount > 0) ? 'Overdue' : 'This week',
          items,
        },
      ]
    : [];

const occurrence = (
  dueDate: string,
  state: ActionItemOccurrenceState,
): ActionItemOccurrence => ({
  dueDate,
  state,
  ...(state === 'done' ? { doneAt: `${dueDate}T08:00:00.000Z` } : {}),
});

function monthlyItem(
  id: string,
  occurrences: ActionItemOccurrence[],
  overrides: Partial<AttentionItem> = {},
): AttentionItem {
  const oldestUnfinished = occurrences.find((entry) => entry.state !== 'done') ?? null;
  let latestDone: ActionItemOccurrence | null = null;
  for (const entry of occurrences) if (entry.state === 'done') latestDone = entry;
  return item(id, 'Pay rent', {
    occurrences,
    oldestUnfinishedOccurrence: oldestUnfinished,
    latestDoneOccurrence: latestDone,
    missedCount: occurrences.filter((entry) => entry.state === 'missed').length,
    trackingFrom: '2026-08-01',
    scheduleLabel: 'Monthly by the 25th',
    ...overrides,
  });
}

function monthlySeries(count: number): string[] {
  return Array.from({ length: count }, (_, index) => {
    const month = index + 1;
    return `2026-${String(month).padStart(2, '0')}-25`;
  });
}

function stubMobile(matches: boolean): void {
  vi.stubGlobal(
    'matchMedia',
    vi.fn((media: string) => ({
      matches,
      media,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  );
}

async function setup({
  mobile = false,
  items = [item('ai-1', 'Pay the fee')],
  done = [],
  reading = null,
}: {
  mobile?: boolean;
  items?: AttentionItem[];
  done?: AttentionItem[];
  reading?: { read: number; total: number } | null;
} = {}): Promise<ComponentFixture<AttentionPanel>> {
  stubMobile(mobile);
  await TestBed.configureTestingModule({ imports: [AttentionPanel] }).compileComponents();
  const fixture = TestBed.createComponent(AttentionPanel);
  fixture.componentRef.setInput('groups', groups(items));
  fixture.componentRef.setInput('done', done);
  fixture.componentRef.setInput('reading', reading);
  fixture.detectChanges();
  return fixture;
}

const el = (fixture: ComponentFixture<AttentionPanel>): HTMLElement => fixture.nativeElement;

async function openSheet(fixture: ComponentFixture<AttentionPanel>): Promise<HTMLElement> {
  const trigger =
    el(fixture).querySelector<HTMLButtonElement>('.attention-banner') ??
    [...el(fixture).querySelectorAll<HTMLButtonElement>('button')].find((button) =>
      button.textContent!.includes('See All'),
    )!;
  trigger.click();
  fixture.detectChanges();
  return el(fixture).querySelector<HTMLElement>('[role="dialog"]')!;
}

describe('AttentionPanel mobile Count banner (issue #182)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('renders the plural count and See All as one whole-banner button without item detail', async () => {
    const fixture = await setup({
      mobile: true,
      items: [item('ai-1', 'Pay the fee'), item('ai-2', 'Give notice')],
    });
    const banner = el(fixture).querySelector<HTMLButtonElement>('.attention-banner');

    expect(banner).toBeTruthy();
    expect(banner!.textContent).toContain('2 items need your attention');
    expect(banner!.textContent).toContain('See All');
    expect(el(fixture).querySelector('.attention-row')).toBeNull();
    expect(el(fixture).querySelector('.attention-when')).toBeNull();
    expect(el(fixture).querySelector('.attention-toggle')).toBeNull();
    expect(el(fixture).querySelector('.attention-head .chevron')).toBeNull();
    expect(el(fixture).querySelector('.attention-count')).toBeNull();
    expect(el(fixture).querySelector('.attention')!.textContent).not.toMatch(
      /\b\d+ (overdue|this week)\b/i,
    );
  });

  it('uses singular copy for one pending Action Item', async () => {
    const fixture = await setup({ mobile: true });
    expect(el(fixture).querySelector('.attention-banner')!.textContent).toContain(
      '1 item needs your attention',
    );
  });

  it('opens the sheet when the banner itself is activated', async () => {
    const fixture = await setup({ mobile: true });
    el(fixture).querySelector<HTMLButtonElement>('.attention-banner')!.click();
    fixture.detectChanges();

    expect(el(fixture).querySelector('[role="dialog"]')).toBeTruthy();
  });

  it('keeps Reading n of m inside the banner while the Extraction index loads', async () => {
    const fixture = await setup({
      mobile: true,
      items: [],
      reading: { read: 2, total: 5 },
    });
    const banner = el(fixture).querySelector('.attention-banner');

    expect(banner).toBeTruthy();
    expect(banner!.textContent).toContain('0 items need your attention');
    expect(banner!.querySelector('[role="status"]')!.textContent).toContain(
      'Reading 2 of 5 documents…',
    );
  });

  it('renders no banner once reading settles at zero pending Action Items', async () => {
    const fixture = await setup({
      mobile: true,
      items: [],
      done: [item('ai-done', 'Already handled')],
    });

    expect(el(fixture).querySelector('.attention')).toBeNull();
    expect(el(fixture).querySelector('.attention-banner')).toBeNull();
  });

  it('desktop keeps the collapsible top-three card and empty copy', async () => {
    const fixture = await setup({ mobile: false, items: [] });

    expect(el(fixture).querySelector('.attention-banner')).toBeNull();
    expect(el(fixture).querySelector('.attention-toggle')).toBeTruthy();
    expect(el(fixture).textContent).toContain('Nothing needs your attention.');
  });
});

describe('AttentionPanel See All leading-action rows (issue #182)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('leads each pending row with Mark done then Add reminder before the content', async () => {
    const fixture = await setup({ mobile: true });
    const sheet = await openSheet(fixture);
    const row = sheet.querySelector('.sheet-list li')!;
    const controls = [...row.children].map((child) => ({
      classes: child.className,
      label: child.getAttribute('aria-label'),
    }));

    expect(controls[0]).toEqual(expect.objectContaining({ label: 'Mark done' }));
    expect(controls[1]).toEqual(expect.objectContaining({ label: 'Add reminder' }));
    expect(controls[2].classes).toContain('sheet-row');
    expect(row.textContent).toContain('Pay the fee');
  });

  it('keeps Document, deep Folder path, and page together as wrapping row metadata', async () => {
    const fixture = await setup({ mobile: true });
    const sheet = await openSheet(fixture);
    const metadata = sheet.querySelector('.sheet-row .sheet-doc')!;

    expect(metadata.textContent).toContain('Mietvertrag 2024 · Verträge / Wohnung · p. 3');
    expect(metadata.querySelector('.sheet-page')).toBeTruthy();
  });

  it('preserves the collapsed Done group and routes Mark done and Add reminder', async () => {
    const fixture = await setup({
      mobile: true,
      done: [item('ai-done', 'Already handled')],
    });
    const component = fixture.componentInstance;
    const doneEvents: { item: AttentionItem; done: boolean }[] = [];
    const reminders: AttentionItem[] = [];
    component.doneToggled.subscribe((event) => doneEvents.push(event));
    component.reminderRequested.subscribe((reminder) => reminders.push(reminder));

    const sheet = await openSheet(fixture);
    const doneToggle = [...sheet.querySelectorAll<HTMLButtonElement>('button')].find((button) =>
      button.textContent!.includes('Done (1)'),
    )!;
    expect(doneToggle.getAttribute('aria-expanded')).toBe('false');

    const row = sheet.querySelector('.sheet-list li')!;
    row.querySelector<HTMLButtonElement>('.sheet-done-check')!.click();
    fixture.detectChanges();
    expect(sheet.isConnected).toBe(true);

    doneToggle.click();
    fixture.detectChanges();
    const doneRow = [...sheet.querySelectorAll<HTMLElement>('.sheet-done-list li')].find((entry) =>
      entry.textContent!.includes('Already handled'),
    )!;
    doneRow.querySelector<HTMLButtonElement>('.sheet-done-check')!.click();
    fixture.detectChanges();

    row.querySelector<HTMLButtonElement>('.sheet-remind')!.click();
    fixture.detectChanges();

    expect(doneEvents).toEqual([
      { item: expect.objectContaining({ id: 'ai-1' }), done: true },
      { item: expect.objectContaining({ id: 'ai-done' }), done: false },
    ]);
    expect(reminders).toEqual([expect.objectContaining({ id: 'ai-1' })]);
    expect(el(fixture).querySelector('[role="dialog"]')).toBeNull();
  });
});

describe('AttentionPanel Occurrence detail (issue #191)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const shortHistory = [
    occurrence('2026-08-25', 'missed'),
    occurrence('2026-09-25', 'done'),
    occurrence('2026-10-25', 'pending'),
  ];

  const directRows = (sheet: HTMLElement): HTMLElement[] => [
    ...sheet.querySelectorAll<HTMLElement>('.sheet-list'),
  ].flatMap((list) => [...list.children].filter((child) => child.tagName === 'LI') as HTMLElement[]);

  it('keeps the desktop card aggregate-only with missed-count trailing timing and oldest-Occurrence sublabel', async () => {
    const fixture = await setup({
      mobile: false,
      items: [monthlyItem('ai-rent', shortHistory.slice(0, 2).concat(occurrence('2026-10-25', 'pending')))],
    });
    // Make both August and September unfinished so the aggregate trailing state is a count.
    fixture.componentRef.setInput('groups', [
      {
        key: 'overdue',
        label: 'Overdue',
        items: [
          monthlyItem('ai-rent', [
            occurrence('2026-08-25', 'missed'),
            occurrence('2026-09-25', 'missed'),
            occurrence('2026-10-25', 'pending'),
          ]),
        ],
      },
    ]);
    fixture.detectChanges();

    const card = el(fixture).querySelector('.attention')!;
    const row = card.querySelector('.attention-row')!;
    expect(row.querySelector('.attention-when')!.textContent).toBe('2 missed');
    expect(row.querySelector('.attention-subline')!.textContent).toBe(
      '2 missed · oldest 25 Aug · Monthly by the 25th',
    );
    expect(card.querySelector('[data-occurrence-detail]')).toBeNull();
    expect(card.querySelector('.sheet-occurrences-toggle')).toBeNull();
  });

  it('starts See All detail collapsed, then expands a short history in full with state labels', async () => {
    const fixture = await setup({
      items: [monthlyItem('ai-rent', shortHistory)],
    });
    const sheet = await openSheet(fixture);
    const row = directRows(sheet).find((entry) => entry.textContent!.includes('Pay rent'))!;
    const toggle = row.querySelector<HTMLButtonElement>('.sheet-occurrences-toggle')!;

    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(row.querySelectorAll('[data-occurrence-row]')).toHaveLength(0);

    toggle.click();
    fixture.detectChanges();

    const occurrences = [...row.querySelectorAll<HTMLElement>('[data-occurrence-row]')];
    expect(occurrences).toHaveLength(3);
    expect(occurrences.map((entry) => entry.querySelector('time')!.textContent)).toEqual([
      '25 August 2026',
      '25 September 2026',
      '25 October 2026',
    ]);
    expect(occurrences.map((entry) => entry.querySelector('[data-occurrence-state]')!.textContent!.trim())).toEqual([
      'Missed',
      'Done',
      'Pending',
    ]);
    expect(row.textContent).not.toContain('Show all');
  });

  it('truncates a long history to oldest unfinished plus five recent, then Show all reveals the complete history', async () => {
    const occurrences = monthlySeries(10).map((dueDate, index) =>
      occurrence(dueDate, index === 0 ? 'missed' : index === 9 ? 'pending' : 'done'),
    );
    const fixture = await setup({ items: [monthlyItem('ai-rent', occurrences)] });
    const sheet = await openSheet(fixture);
    const row = directRows(sheet).find((entry) => entry.textContent!.includes('Pay rent'))!;
    row.querySelector<HTMLButtonElement>('.sheet-occurrences-toggle')!.click();
    fixture.detectChanges();

    expect(row.querySelectorAll('[data-occurrence-row]')).toHaveLength(6);
    expect([...row.querySelectorAll('[data-occurrence-row] time')].map((time) => time.textContent)).toEqual([
      '25 January 2026',
      '25 June 2026',
      '25 July 2026',
      '25 August 2026',
      '25 September 2026',
      '25 October 2026',
    ]);
    expect(row.textContent).toContain('4 more Occurrences · Show all');
    expect(row.textContent).not.toContain('25 February 2026');

    const showAll = [...row.querySelectorAll<HTMLButtonElement>('button')].find((button) =>
      button.textContent!.includes('4 more Occurrences · Show all'),
    )!;
    showAll.click();
    fixture.detectChanges();

    expect(row.querySelectorAll('[data-occurrence-row]')).toHaveLength(10);
    expect(row.textContent).toContain('25 February 2026');
    expect(row.textContent).not.toContain('more Occurrences · Show all');
  });

  it('targets only the oldest unfinished Occurrence with an explicit Mark done date', async () => {
    const fixture = await setup({ items: [monthlyItem('ai-rent', shortHistory)] });
    const events: { item: AttentionItem; done: boolean; occurrenceDueDate?: string }[] = [];
    fixture.componentInstance.doneToggled.subscribe((event) => events.push(event));
    const sheet = await openSheet(fixture);
    const row = directRows(sheet).find((entry) => entry.textContent!.includes('Pay rent'))!;
    row.querySelector<HTMLButtonElement>('.sheet-occurrences-toggle')!.click();
    fixture.detectChanges();

    const markButtons = [...row.querySelectorAll<HTMLButtonElement>('[data-occurrence-row] button')].filter(
      (button) => button.textContent!.trim().startsWith('Mark '),
    );
    expect(markButtons.map((button) => button.textContent!.trim())).toEqual([
      'Mark 25 August 2026 done',
    ]);
    markButtons[0]!.click();
    fixture.detectChanges();

    expect(events).toEqual([
      { item: expect.objectContaining({ id: 'ai-rent' }), done: true, occurrenceDueDate: '2026-08-25' },
    ]);
  });

  it('gives every visible Done Occurrence its own targeted Undo', async () => {
    const fixture = await setup({ items: [monthlyItem('ai-rent', shortHistory)] });
    const events: { item: AttentionItem; done: boolean; occurrenceDueDate?: string }[] = [];
    fixture.componentInstance.doneToggled.subscribe((event) => events.push(event));
    const sheet = await openSheet(fixture);
    const row = directRows(sheet).find((entry) => entry.textContent!.includes('Pay rent'))!;
    row.querySelector<HTMLButtonElement>('.sheet-occurrences-toggle')!.click();
    fixture.detectChanges();

    const undo = row.querySelector<HTMLButtonElement>('button[aria-label="Undo 25 September 2026"]')!;
    expect(undo).toBeTruthy();
    undo.click();
    fixture.detectChanges();

    expect(events).toEqual([
      { item: expect.objectContaining({ id: 'ai-rent' }), done: false, occurrenceDueDate: '2026-09-25' },
    ]);
  });

  it('keeps detail on a fully Done aggregate row while the aggregate Undo stays untargeted', async () => {
    const doneHistory = shortHistory.map((entry) => occurrence(entry.dueDate, 'done'));
    const fixture = await setup({
      mobile: true,
      items: [item('ai-simple', 'A simple pending item')],
      done: [monthlyItem('ai-rent', doneHistory)],
    });
    const events: { item: AttentionItem; done: boolean; occurrenceDueDate?: string }[] = [];
    fixture.componentInstance.doneToggled.subscribe((event) => events.push(event));
    const sheet = await openSheet(fixture);
    sheet.querySelector<HTMLButtonElement>('.sheet-done-toggle')!.click();
    fixture.detectChanges();

    const row = directRows(sheet).find((entry) => entry.textContent!.includes('Pay rent'))!;
    expect(row.querySelector('.sheet-occurrences-toggle')!.getAttribute('aria-expanded')).toBe('false');
    row.querySelector<HTMLButtonElement>('.sheet-occurrences-toggle')!.click();
    fixture.detectChanges();

    expect(row.querySelectorAll('[data-occurrence-row]')).toHaveLength(3);
    expect(row.querySelectorAll('button[aria-label^="Undo "]')).toHaveLength(3);
    expect([...row.querySelectorAll('[data-occurrence-row] button')].some((button) =>
      button.textContent!.startsWith('Mark '),
    )).toBe(false);

    row.querySelector<HTMLButtonElement>('.sheet-done-check')!.click();
    fixture.detectChanges();
    expect(events).toEqual([{ item: expect.objectContaining({ id: 'ai-rent' }), done: false }]);
  });

  it('explains a re-analysis backlog from the original Document date', async () => {
    const fixture = await setup({ items: [monthlyItem('ai-rent', shortHistory)] });
    const sheet = await openSheet(fixture);
    const row = directRows(sheet).find((entry) => entry.textContent!.includes('Pay rent'))!;
    row.querySelector<HTMLButtonElement>('.sheet-occurrences-toggle')!.click();
    fixture.detectChanges();

    expect(row.textContent).toContain(
      'Occurrence history starts 1 August 2026. Re-analysis keeps history from the original Document date rather than starting it today.',
    );
  });

  it('keeps phone leading actions ahead of content and Occurrence detail inside the content column', async () => {
    const fixture = await setup({ mobile: true, items: [monthlyItem('ai-rent', shortHistory)] });
    const sheet = await openSheet(fixture);
    const row = directRows(sheet).find((entry) => entry.textContent!.includes('Pay rent'))!;
    const children = [...row.children].map((child) => ({
      classes: child.className,
      label: child.getAttribute('aria-label'),
    }));

    expect(children[0]).toEqual(expect.objectContaining({ label: 'Mark done' }));
    expect(children[1]).toEqual(expect.objectContaining({ label: 'Add reminder' }));
    expect(children[2].classes).toContain('sheet-row');
    expect(children[3].classes).toContain('sheet-occurrences');
  });
});
