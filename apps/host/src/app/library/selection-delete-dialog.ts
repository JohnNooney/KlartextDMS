import { Component, computed, input, output } from '@angular/core';
import type { DocumentRecord } from '../data/document';
import { documentCountLabel } from './selected-documents';
import { ModalSurface } from './modal-surface';

/**
 * The collective Library selection Delete confirmation (issue #194): one
 * dialog for the whole hand-picked set — count, expandable title list and the
 * permanent PDF + Extraction teardown — with no per-Document chain or typed
 * confirmation.
 */
@Component({
  selector: 'app-selection-delete-dialog',
  templateUrl: './selection-delete-dialog.html',
  styleUrl: './dialogs.scss',
  imports: [ModalSurface],
})
export class SelectionDeleteDialog {
  /** The hand-picked Documents snapshot shown and committed together. */
  readonly documents = input.required<readonly DocumentRecord[]>();
  readonly confirmed = output<void>();
  readonly closed = output<void>();

  protected readonly count = computed(() => this.documents().length);
  protected readonly countLabel = computed(() => documentCountLabel(this.count()));
}
