import { Component, computed, input, output } from '@angular/core';
import {
  collapsedOccurrencesLabel,
  formatOccurrenceDate,
  occurrenceListEntries,
  type ActionItemOccurrence,
  type ActionItemOccurrenceState,
  type OccurrenceListEntry,
} from '@klartext/bus-contract';
import type { AttentionItem } from './attention-overview';

/**
 * One aggregate Action Item row's progressive Occurrence detail (issue
 * #191). The attention panel owns whether the detail and its Show all
 * disclosure are open; this component owns the shared history presentation
 * and reports the targeted Occurrence write the user asks for.
 */
@Component({
  selector: 'app-attention-occurrences',
  templateUrl: './attention-occurrences.html',
  styleUrl: './attention-occurrences.scss',
  host: {
    class: 'sheet-occurrences',
    '[attr.data-occurrence-detail]': 'true',
  },
})
export class AttentionOccurrences {
  readonly item = input.required<AttentionItem>();
  readonly open = input.required<boolean>();
  readonly showAll = input.required<boolean>();
  readonly toggleRequested = output<void>();
  readonly showAllRequested = output<void>();
  readonly occurrenceDoneToggled = output<{ done: boolean; occurrenceDueDate: string }>();

  protected readonly occurrenceStateLabels: Record<ActionItemOccurrenceState, string> = {
    done: 'Done',
    missed: 'Missed',
    pending: 'Pending',
  };

  protected readonly entries = computed<OccurrenceListEntry[]>(() =>
    occurrenceListEntries(
      this.item().occurrences,
      this.item().oldestUnfinishedOccurrence?.dueDate,
      this.showAll(),
    ),
  );

  /** The shared re-analysis backlog explanation — anchored at trackingFrom, as in the Guest. */
  protected readonly documentDateExplanation = computed(() => {
    const item = this.item();
    if (
      item.trackingFrom === null ||
      item.trackingFrom >= item.extractionDateIso ||
      item.missedCount === 0
    ) {
      return null;
    }
    return `Occurrence history starts ${formatOccurrenceDate(item.trackingFrom)}. Re-analysis keeps history from the original Document date rather than starting it today.`;
  });

  protected isOldestUnfinished(occurrence: ActionItemOccurrence): boolean {
    return occurrence.dueDate === this.item().oldestUnfinishedOccurrence?.dueDate;
  }

  protected occurrenceDate(occurrence: ActionItemOccurrence): string {
    return formatOccurrenceDate(occurrence.dueDate);
  }

  protected collapsedOccurrencesLabel(count: number): string {
    return collapsedOccurrencesLabel(count);
  }

  protected markOccurrenceDone(occurrenceDueDate: string): void {
    this.occurrenceDoneToggled.emit({ done: true, occurrenceDueDate });
  }

  protected undoOccurrence(occurrenceDueDate: string): void {
    this.occurrenceDoneToggled.emit({ done: false, occurrenceDueDate });
  }
}
