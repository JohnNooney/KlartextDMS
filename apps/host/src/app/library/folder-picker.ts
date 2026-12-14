import { Component, computed, input, output } from '@angular/core';
import type { FolderNode, FolderTree } from '../data/folder-tree';

interface PickerRow {
  id: string | null;
  name: string;
  depth: number;
  disabled: boolean;
}

/**
 * The tree picker (issue #33) shared by **Move to…** and the upload dialog's
 * destination: the whole Folder tree, always expanded, with "Documents" as
 * the root. `disabledIds` greys out individual targets while leaving their
 * descendants available; `disabledSubtreeIds` greys out a Folder and
 * everything below it (the cycle guard when moving Folders).
 */
@Component({
  selector: 'app-folder-picker',
  templateUrl: './folder-picker.html',
  styleUrl: './folder-picker.scss',
})
export class FolderPicker {
  readonly tree = input.required<FolderTree>();
  /** The selected Folder id — `null` is root. */
  readonly value = input<string | null>(null);
  /** Individual unavailable targets; their descendants remain available. */
  readonly disabledIds = input<ReadonlySet<string>>(new Set());
  /** Unavailable subtrees — a target and every descendant below it. */
  readonly disabledSubtreeIds = input<ReadonlySet<string>>(new Set());
  /** Whether the synthetic root ("Documents") is an unavailable destination. */
  readonly disabledRoot = input(false);
  readonly valueChange = output<string | null>();

  protected readonly rows = computed<PickerRow[]>(() => {
    const disabled = this.disabledIds();
    const disabledSubtrees = this.disabledSubtreeIds();
    const rows: PickerRow[] = [
      { id: null, name: 'Documents', depth: 0, disabled: this.disabledRoot() },
    ];
    const walk = (nodes: FolderNode[], depth: number, blocked: boolean): void => {
      for (const node of nodes) {
        const isBlocked = blocked || disabledSubtrees.has(node.folder.id);
        rows.push({
          id: node.folder.id,
          name: node.folder.name,
          depth,
          disabled:
            isBlocked || disabled.has(node.folder.id) || node.folder.status === 'deleting',
        });
        walk(node.folders, depth + 1, isBlocked);
      }
    };
    walk(this.tree().folders, 1, false);
    return rows;
  });
}
