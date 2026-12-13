import { Component, computed, input, output, signal } from '@angular/core';
import {
  documentCount,
  type BatchCandidates,
  type BatchCriterion,
  type BatchSelectionEligibility,
} from '../bus/batch-reanalysis';
import type { DocumentRecord } from '../data/document';
import { folderAncestry, type FolderRecord } from '../data/folder';
import { ModalSurface } from './modal-surface';

interface CriterionRow {
  key: BatchCriterion;
  label: string;
  hint: string;
}

/** The radio rows, in default-selection order (issue #159). */
const CRITERIA: readonly CriterionRow[] = [
  {
    key: 'outdated',
    label: 'Outdated format',
    hint: 'Analyzed in an earlier format — no dates on Action Items.',
  },
  { key: 'failed', label: "Couldn't analyze", hint: 'The last analysis failed.' },
  { key: 'all', label: 'All documents', hint: 'Every analyzed document, including up-to-date ones.' },
];

/** Above this many members the dialog warns about time and AI quota. */
const LARGE_BATCH = 50;

/**
 * The Batch re-analysis dialog (issues #159/#193, ADR 0015): either pick a
 * criterion over the browsed Folder's subtree (the whole library at root), or
 * confirm a hand-picked Library selection. Selection mode omits the criteria
 * radios but keeps the eligible count and title list, exclusion disclosure,
 * Done/Reminder warning, and large-batch quota warning. Warns when members
 * carry Done marks (#144) and when the batch is large.
 */
@Component({
  selector: 'app-batch-reanalysis-dialog',
  templateUrl: './batch-reanalysis-dialog.html',
  styleUrls: ['./dialogs.scss', './batch-reanalysis-dialog.scss'],
  imports: [ModalSurface],
})
export class BatchReanalysisDialog {
  /** Recursive criteria input; `null` in Library-selection mode. */
  readonly candidates = input<BatchCandidates | null>(null);
  /** The eligible/excluded split of a hand-picked Library selection. */
  readonly selection = input<BatchSelectionEligibility | null>(null);
  /** Every hand-picked member before eligibility exclusions. */
  readonly selectionCount = input(0);
  /** The scope's Folder — `null` at root. */
  readonly scope = input<FolderRecord | null>(null);
  readonly folders = input<readonly FolderRecord[]>([]);
  readonly started = output<BatchCriterion>();
  readonly startedSelected = output<void>();
  readonly closed = output<void>();

  protected readonly criteria = CRITERIA;
  protected readonly largeBatch = LARGE_BATCH;
  private readonly picked = signal<BatchCriterion | null>(null);
  protected readonly listOpen = signal(false);
  protected readonly excludedOpen = signal(false);

  protected readonly selected = computed<BatchCriterion | null>(() => {
    const candidates = this.candidates();
    if (candidates === null) return null;
    const picked = this.picked();
    if (picked !== null && candidates[picked].length > 0) return picked;
    return CRITERIA.find(({ key }) => candidates[key].length > 0)?.key ?? null;
  });

  protected readonly members = computed(() => {
    const selection = this.selection();
    if (selection !== null) return selection.eligible;
    const selected = this.selected();
    const candidates = this.candidates();
    return selected === null || candidates === null ? [] : candidates[selected];
  });

  protected readonly excluded = computed(() => this.selection()?.excluded ?? []);

  protected readonly withDone = computed(
    () => this.members().filter((doc) => doneCount(doc) > 0).length,
  );

  protected readonly doneCount = doneCount;
  protected readonly plural = documentCount;

  protected count(criterion: BatchCriterion): number {
    return this.candidates()?.[criterion].length ?? 0;
  }

  protected pick(criterion: BatchCriterion): void {
    this.picked.set(criterion);
  }

  /** The member's Folder path below the scope — "Nebenkosten › 2025"; empty when directly in it. */
  protected relativePath(doc: DocumentRecord): string {
    const chain = folderAncestry(this.folders(), doc.folderId);
    const scopeId = this.scope()?.id;
    const below = scopeId === undefined ? chain : chain.slice(chain.findIndex((f) => f.id === scopeId) + 1);
    return below.map((f) => f.name).join(' › ');
  }

  protected start(): void {
    if (this.selection() !== null) {
      if (this.members().length > 0) this.startedSelected.emit();
      return;
    }
    const selected = this.selected();
    if (selected !== null) this.started.emit(selected);
  }
}

function doneCount(doc: DocumentRecord): number {
  return Object.keys(doc.actionItemStates ?? {}).length;
}
