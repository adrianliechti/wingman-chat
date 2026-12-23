/** Chromium reports an OPFS database it cannot open or write as InvalidStateError. */
export function isStorageUnavailable(error: unknown): boolean {
  if (error instanceof AggregateError) return error.errors.some(isStorageUnavailable);
  if (error instanceof Error && error.cause !== undefined) return isStorageUnavailable(error.cause);
  return error instanceof DOMException && error.name === "InvalidStateError";
}
