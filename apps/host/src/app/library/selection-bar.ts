import { Component, computed, input, output, signal } from '@angular/core';
import type { DocumentRecord } from '../data/document';

/**
 * The selection mode's bottom chrome (issue #193): a centred pill on desktop
 * with an on-demand picked-set popover, and a collapsed chip on phones that
 * expands into a bottom sheet. Both presentations carry the hand-picked set's
 * Re-analyze, Move and Delete actions (issues #193/#194).
 */
@Component({
  selector: 'app-library-selection-bar',
  templateUrl: './selection-bar.html',
  styleUrl: './selection-bar.scss',
})
export class LibrarySelectionBar {
  /** Picked members in current-grid order. */
  readonly documents = input.required<readonly DocumentRecord[]>();
  /** Whether the current grid has anything "Select all in this view" can pick. */
  readonly canSelectAll = input(false);
  /** Whether the current grid has Re-analyze-eligible Outdated Extractions. */
  readonly canSelectOutdated = input(false);
  /** A batch is already running or draining. */
  readonly busy = input(false);

  readonly cancelled = output<void>();
  readonly cleared = output<void>();
  readonly removeRequested = output<string>();
  readonly allSelected = output<void>();
  readonly outdatedSelected = output<void>();
  readonly reanalyzeRequested = output<void>();
  readonly moveRequested = output<void>();
  readonly deleteRequested = output<void>();

  protected readonly desktopListOpen = signal(false);
  protected readonly phoneSheetOpen = signal(false);
  protected readonly count = computed(() => this.documents().length);

  protected cancel(): void {
    this.desktopListOpen.set(false);
    this.phoneSheetOpen.set(false);
    this.cancelled.emit();
  }
}
