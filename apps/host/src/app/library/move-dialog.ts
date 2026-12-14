import { Component, computed, input, output, signal } from '@angular/core';
import type { FolderTree } from '../data/folder-tree';
import { ModalSurface } from './modal-surface';
import { FolderPicker } from './folder-picker';

/**
 * ⋮ → Move to… for a Document or Folder (issues #16, #33): the shared tree
 * picker. `disabledIds` carries a Folder's own subtree so cycles can't be
 * picked.
 */
@Component({
  selector: 'app-move-dialog',
  templateUrl: './move-dialog.html',
  styleUrl: './dialogs.scss',
  imports: [FolderPicker, ModalSurface],
})
export class MoveDialog {
  /** The moved item's display name. */
  readonly label = input.required<string>();
  readonly tree = input.required<FolderTree>();
  /** Where the item lives now — preselected. */
  readonly current = input<string | null>(null);
  readonly disabledIds = input<ReadonlySet<string>>(new Set());
  /** Library selection Move disables the current Folder rather than confirming a no-op (#194). */
  readonly disableCurrent = input(false);
  /** The commit button's copy — single-item moves keep the historic "Move". */
  readonly actionLabel = input('Move');
  /** The chosen Folder id — `null` is root ("Documents"). */
  readonly moved = output<string | null>();
  readonly closed = output<void>();

  /** `undefined` = untouched; the picker shows `current`. */
  protected readonly choice = signal<string | null | undefined>(undefined);
  protected readonly chosenTarget = computed(() =>
    this.choice() === undefined ? this.current() : this.choice()!,
  );
  /**
   * The current Folder is one unavailable row; unlike a moved Folder's cycle
   * guard, its descendants stay valid destinations.
   */
  protected readonly currentDisabledIds = computed(() => {
    const current = this.current();
    return this.disableCurrent() && current !== null ? new Set([current]) : new Set<string>();
  });
  protected readonly currentDisabled = computed(
    () => this.disableCurrent() && this.chosenTarget() === this.current(),
  );
}
