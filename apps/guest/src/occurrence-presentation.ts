/**
 * Guest-local import surface for the shared Occurrence presentation rules
 * (issues #190/#191). The rules live with the shared Action Item projection
 * in `@klartext/bus-contract` so Host and Guest disclose the same history.
 */
export {
  collapsedOccurrencesLabel,
  formatOccurrenceDate,
  localIsoDate,
  occurrenceListEntries,
  OCCURRENCE_HISTORY_INLINE_LIMIT,
  OCCURRENCE_HISTORY_RECENT_COUNT,
} from '@klartext/bus-contract';
export type { OccurrenceListEntry } from '@klartext/bus-contract';
