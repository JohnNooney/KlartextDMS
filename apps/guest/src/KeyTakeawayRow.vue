<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import {
  projectActionItem,
  type ActionItemDoneState,
  type ActionItemOccurrence,
  type ActionTiming,
  type KeyTakeaway,
  type Urgency,
} from '@klartext/bus-contract';
import ActionItemOccurrenceRow from './ActionItemOccurrenceRow.vue';
import {
  collapsedOccurrencesLabel,
  formatOccurrenceDate,
  occurrenceListEntries,
} from './occurrence-presentation';

// One row in the panel's grouped Key Takeaway lists (issue #75, prototype
// variant C2): the plain-English text and a trailing page label. Selecting
// the row reveals its German source quote; `divider` draws the inset
// separator between rows. Action Item rows lead with the "Add reminder"
// affordance (issue #122) and the compact circular Done check (issue #144).
// Monthly Action Items keep that aggregate row shape; their tracked
// Occurrences are progressive disclosure inside the row (issue #190), never
// one row per Occurrence.
const props = defineProps<{
  takeaway: KeyTakeaway & { timing?: ActionTiming };
  /** Offers the Action Item's "Add reminder" button (issue #122). */
  remindable?: boolean;
  /** Offers the Action Item's "Mark done" check (issue #144). */
  checkable?: boolean;
  /** The Action Item's persisted state — monthly Urgency is state-aware (ADR 0013). */
  actionItemState?: ActionItemDoneState;
  /** The local calendar date of the displayed Extraction, used to explain re-analysis history. */
  extractionDateIso?: string;
  /** A Done row (issue #144): checked, muted, no chip or reminder. */
  done?: boolean;
  selected?: boolean;
  divider?: boolean;
}>();
const emit = defineEmits<{
  select: [];
  remind: [];
  toggleDone: [];
  occurrenceDone: [occurrenceDueDate: string];
  occurrenceUndone: [occurrenceDueDate: string];
}>();

// Timing chip per Action Item (issue #118): text and Urgency tint from the
// shared rules (ADR 0012, issue #133) — red Overdue, orange This week,
// neutral otherwise, exactly as the Host's attention sheet. NONE and Key
// Takeaways get no chip.
const CHIP_TINTS: Record<Urgency, string> = {
  overdue: 'bg-kt-danger-tint text-kt-danger-text',
  thisWeek: 'bg-kt-warning-tint text-kt-warning-text',
  later: 'bg-kt-fill text-kt-text-muted',
  noDate: 'bg-kt-fill text-kt-text-muted',
};

const projection = computed(() => {
  const timing = props.takeaway.timing;
  if (!timing) return null;
  return projectActionItem({ timing }, props.actionItemState, new Date());
});

const timingChip = computed(() => {
  if (!projection.value || props.done) return null;
  const { urgency, label } = projection.value;
  return label === null ? null : { urgency, label, tint: CHIP_TINTS[urgency] };
});

const occurrences = computed(() => projection.value?.occurrences ?? []);
const hasOccurrenceDetail = computed(() => occurrences.value.length > 0);
const occurrencesOpen = ref(false);
const showAllOccurrences = ref(false);
// A reused row component (same list position in a newly applied Extraction)
// still starts its detail collapsed.
watch(
  () => props.takeaway,
  () => {
    occurrencesOpen.value = false;
    showAllOccurrences.value = false;
  },
);
const occurrenceEntries = computed(() =>
  occurrenceListEntries(
    occurrences.value,
    projection.value?.oldestUnfinishedOccurrence?.dueDate,
    showAllOccurrences.value,
  ),
);

function isOldestUnfinished(occurrence: ActionItemOccurrence): boolean {
  return occurrence.dueDate === projection.value?.oldestUnfinishedOccurrence?.dueDate;
}

const trackingFrom = computed(() =>
  props.actionItemState && 'trackingFrom' in props.actionItemState
    ? props.actionItemState.trackingFrom
    : null,
);

// A re-analysis keeps the schedule's original Document-date baseline (ADR
// 0013). The displayed Extraction date is only a proxy for detecting that
// re-analysis — the Session carries no separate Document date — so the copy
// anchors the exact history start at trackingFrom and explains the original
// Document-date behavior without suppressing the note when the proxy matches.
const documentDateExplanation = computed(() => {
  if (
    trackingFrom.value === null ||
    props.extractionDateIso === undefined ||
    trackingFrom.value >= props.extractionDateIso ||
    (projection.value?.missedCount ?? 0) === 0
  ) {
    return null;
  }
  return `Occurrence history starts ${formatOccurrenceDate(trackingFrom.value)}. Re-analysis keeps history from the original Document date rather than starting it today.`;
});
</script>

<template>
  <li
    class="relative"
    :class="selected ? 'bg-kt-accent-tint' : 'hover:bg-kt-fill'"
  >
    <span
      v-if="divider"
      aria-hidden="true"
      class="absolute right-0 top-0 h-px bg-kt-border"
      :class="remindable ? 'left-13' : 'left-4'"
    ></span>
    <div class="flex items-start">
      <button
        v-if="checkable"
        type="button"
        role="checkbox"
        :aria-checked="done"
        class="ml-kt-3 mr-kt-1 mt-kt-3 grid size-8 shrink-0 place-items-center rounded-full text-kt-text-muted hover:bg-kt-fill hover:text-kt-accent"
        :class="{ 'text-kt-accent': done }"
        :title="done ? 'Mark not done' : 'Mark done'"
        :aria-label="done ? 'Mark not done' : 'Mark done'"
        @click="emit('toggleDone')"
      >
        <svg v-if="done" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="8.5"/><path d="m8.5 12.2 2.4 2.4 4.6-4.9"/></svg>
        <svg v-else width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="8.5"/></svg>
      </button>
      <button
        v-if="remindable && !done"
        type="button"
        class="mr-kt-2 mt-kt-3 grid size-8 shrink-0 place-items-center rounded-kt-sm text-kt-text-muted hover:bg-kt-fill hover:text-kt-accent"
        title="Add reminder"
        aria-label="Add reminder"
        @click="emit('remind')"
      >
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="3.5" y="5" width="17" height="16" rx="2.5"/><path d="M8 3v4M16 3v4M3.5 10h17"/><path d="M12 13v4M10 15h4"/></svg>
      </button>
      <button
        type="button"
        class="grid min-w-0 flex-1 grid-cols-[1fr_auto] items-start gap-kt-3 py-kt-3 pr-kt-4 text-left"
        :class="[remindable || checkable ? 'pl-0' : 'pl-kt-4', done ? 'text-kt-text-faint' : '']"
        :aria-expanded="done ? undefined : selected"
        @click="emit('select')"
      >
        <span class="min-w-0">
          <span class="text-kt-sm">{{ takeaway.text }}</span>
          <span
            v-if="timingChip"
            data-timing-chip
            :data-urgency="timingChip.urgency"
            class="mt-kt-1 block w-fit rounded-full px-kt-2 py-px text-kt-xs font-medium"
            :class="timingChip.tint"
            >{{ timingChip.label }}</span
          >
          <blockquote
            v-if="selected"
            lang="de"
            class="mt-kt-2 border-l-2 border-kt-border-strong pl-kt-3 text-kt-sm italic text-kt-text-muted"
          >
            “{{ takeaway.sourceQuote }}”
          </blockquote>
        </span>
        <span v-if="takeaway.page" class="mt-0.5 whitespace-nowrap text-kt-xs text-kt-accent"
          >p. {{ takeaway.page }}</span
        >
      </button>
    </div>

    <div
      v-if="hasOccurrenceDetail"
      class="border-t border-kt-border pb-kt-3 pl-13 pr-kt-4 pt-kt-2"
      :class="done ? 'text-kt-text-faint' : ''"
      data-occurrence-detail
    >
      <button
        type="button"
        class="flex items-center gap-kt-1 rounded-kt-sm py-kt-1 text-kt-xs font-medium text-kt-text-muted hover:text-kt-accent"
        :aria-expanded="occurrencesOpen"
        @click="occurrencesOpen = !occurrencesOpen"
      >
        <svg
          width="12"
          height="12"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="1.8"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
          class="transition-transform"
          :class="{ 'rotate-90': occurrencesOpen }"
        ><path d="m9 6 6 6-6 6"/></svg>
        Occurrence detail
      </button>
      <div v-if="occurrencesOpen" class="mt-kt-1">
        <p
          v-if="documentDateExplanation"
          class="mb-kt-2 rounded-kt-sm bg-kt-fill px-kt-2 py-kt-1 text-kt-xs text-kt-text-muted"
        >
          {{ documentDateExplanation }}
        </p>
        <ol class="space-y-kt-1">
          <template v-for="entry in occurrenceEntries" :key="entry.key">
            <li
              v-if="entry.kind === 'collapsed'"
              class="text-kt-xs"
            >
              <button
                type="button"
                class="rounded-kt-sm px-kt-2 py-kt-1 font-medium text-kt-accent hover:bg-kt-fill"
                @click="showAllOccurrences = true"
              >
                {{ collapsedOccurrencesLabel(entry.count) }}
              </button>
            </li>
            <ActionItemOccurrenceRow
              v-else
              :occurrence="entry.occurrence"
              :actionable="isOldestUnfinished(entry.occurrence)"
              @mark-done="emit('occurrenceDone', entry.occurrence.dueDate)"
              @undo="emit('occurrenceUndone', entry.occurrence.dueDate)"
            />
          </template>
        </ol>
      </div>
    </div>
  </li>
</template>
