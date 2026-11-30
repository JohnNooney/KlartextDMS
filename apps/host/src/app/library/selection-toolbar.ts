import { Component, computed, inject } from '@angular/core';
import { BatchReanalysis } from '../bus/batch-reanalysis';
import { SelectionProto } from './selection-prototype';

/**
 * PROTOTYPE (issue #176) — variant A's selection header, swapped into the
 * library toolbar while the mode is active: exit affordance, count, the
 * Select all / Select outdated helpers, and the bulk actions. On phones the
 * actions move to the bottom bar, leaving count + helpers + Done here.
 */
@Component({
  selector: 'app-selection-toolbar',
  templateUrl: './selection-toolbar.html',
  styleUrl: './selection-toolbar.scss',
})
export class SelectionToolbar {
  protected readonly sel = inject(SelectionProto);
  private readonly batch = inject(BatchReanalysis);

  protected readonly batchBusy = computed(
    () => this.batch.progress().running || this.batch.finishing(),
  );
}
