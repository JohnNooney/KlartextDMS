/**
 * Best-effort execution over a hand-picked Library selection (issue #194):
 * every member is attempted once, duplicates count once, and one member's
 * failure neither stops nor rolls back the others. The ordered result is the
 * caller's input for one aggregate report and retry-of-failed-members.
 */
export interface DocumentOperationOutcome {
  readonly succeeded: readonly string[];
  readonly failed: readonly string[];
  readonly total: number;
}

export async function runBestEffortDocumentOperation(
  documentIds: readonly string[],
  operation: (documentId: string) => Promise<void>,
): Promise<DocumentOperationOutcome> {
  const members = [...new Set(documentIds)];
  const succeeded: string[] = [];
  const failed: string[] = [];
  for (const documentId of members) {
    try {
      await operation(documentId);
      succeeded.push(documentId);
    } catch {
      failed.push(documentId);
    }
  }
  return { succeeded, failed, total: members.length };
}

/** Document count copy shared by the Library selection action surfaces and toasts. */
export function documentCountLabel(count: number): string {
  return `${count} ${count === 1 ? 'document' : 'documents'}`;
}
