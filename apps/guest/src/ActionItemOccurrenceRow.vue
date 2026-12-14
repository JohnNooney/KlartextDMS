<script setup lang="ts">
import { computed } from 'vue';
import type { ActionItemOccurrence, ActionItemOccurrenceState } from '@klartext/bus-contract';
import { formatOccurrenceDate } from './occurrence-presentation';

// One tracked Occurrence inside an Action Item row's progressive disclosure
// (issue #190). Done Occurrences always carry their own Undo; only the
// aggregate row's oldest unfinished Occurrence is actionable — every other
// unfinished Occurrence is display-only (ADR 0013).
const props = defineProps<{
  occurrence: ActionItemOccurrence;
  /** True only for the oldest unfinished Occurrence. */
  actionable?: boolean;
}>();
const emit = defineEmits<{ markDone: []; undo: [] }>();

const STATE_LABELS: Record<ActionItemOccurrenceState, string> = {
  done: 'Done',
  missed: 'Missed',
  pending: 'Pending',
};

const dateLabel = computed(() => formatOccurrenceDate(props.occurrence.dueDate));
const stateLabel = computed(() => STATE_LABELS[props.occurrence.state]);
</script>

<template>
  <li class="flex flex-wrap items-center gap-x-kt-2 gap-y-kt-1 text-kt-xs" data-occurrence-row>
    <time :datetime="occurrence.dueDate" class="min-w-32 text-kt-text">{{ dateLabel }}</time>
    <span
      data-occurrence-state
      class="rounded-full px-kt-2 py-px font-medium"
      :class="{
        'bg-kt-fill text-kt-text-muted': occurrence.state === 'pending',
        'bg-kt-danger-tint text-kt-danger-text': occurrence.state === 'missed',
        'bg-kt-accent-tint text-kt-accent': occurrence.state === 'done',
      }"
    >{{ stateLabel }}</span>
    <span class="flex-1" aria-hidden="true"></span>
    <button
      v-if="occurrence.state === 'done'"
      type="button"
      class="rounded-kt-sm px-kt-2 py-kt-1 font-medium text-kt-accent hover:bg-kt-fill"
      :aria-label="`Undo ${dateLabel}`"
      @click="emit('undo')"
    >
      Undo
    </button>
    <button
      v-else-if="actionable"
      type="button"
      class="rounded-kt-sm px-kt-2 py-kt-1 font-medium text-kt-accent hover:bg-kt-fill"
      @click="emit('markDone')"
    >
      Mark {{ dateLabel }} done
    </button>
  </li>
</template>
