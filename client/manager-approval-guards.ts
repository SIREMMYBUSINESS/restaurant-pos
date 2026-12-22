/** Shared client-side validation for fresh staff PIN entry and approval review state. */
export function isValidStaffPin(value: string): boolean {
  return /^\d{6,12}$/.test(value);
}

/** Approval is enabled only when the loaded order is exactly the revision proposed. */
export function hasMatchingApprovalRevision(expectedRevision: number, currentRevision: number | undefined): boolean {
  return Number.isSafeInteger(expectedRevision) && expectedRevision > 0 &&
    Number.isSafeInteger(currentRevision) && currentRevision === expectedRevision;
}
