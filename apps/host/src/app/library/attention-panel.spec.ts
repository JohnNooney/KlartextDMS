import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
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
  ...overrides,
});

const groups = (items: AttentionItem[]): AttentionGroup[] =>
  items.length
    ? [{ key: 'thisWeek', label: 'This week', items }]
    : [];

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
