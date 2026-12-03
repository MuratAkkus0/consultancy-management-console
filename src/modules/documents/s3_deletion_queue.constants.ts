// Shared by the worker and the dead-letter check. Kept in a module without
// runtime imports so the check does not load the S3 client.

// A row that reaches this many failed attempts is no longer claimed: it stays
// in the table as a dead letter for manual follow-up.
export const MAX_ATTEMPTS = 5;
