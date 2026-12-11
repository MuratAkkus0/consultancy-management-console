import z from "zod";

// null switches that purge off (needs confirmDisable); a missing key leaves it
// unchanged. Ranges follow design-b B2 and the Aegis addendum.
export const updateRetentionSettingsSchema = z
  .object({
    documentsAfterCaseClosedDays: z
      .number()
      .int()
      .min(30)
      .max(730)
      .nullable()
      .optional(),
    accountDataAfterCaseClosedDays: z
      .number()
      .int()
      .min(30)
      .max(3650)
      .nullable()
      .optional(),
    inactivityMonths: z.number().int().min(6).max(120).nullable().optional(),
    confirmDisable: z.boolean().optional(),
  })
  .strict();

export const retentionHoldSchema = z
  .object({ until: z.iso.datetime().nullable() })
  .strict();
