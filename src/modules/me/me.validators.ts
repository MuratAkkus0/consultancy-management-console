import z from "zod";
import { SUPPORTED_LOCALES } from "../../lib/locale.js";
import {
  educationLevelEnum,
  maritalStatusEnum,
  userGenderEnum,
} from "../../db/index.js";
import {
  certificateSchema,
  consultantCertificateSchema,
  educationSchema,
  experienceSchema,
  referenceSchema,
  skillSchema,
  targetProgramSchema,
} from "../../db/types.js";

// Fields on the `users` table that a user is allowed to change about itself.
// Deliberately excludes email, role and status (privileged / identity fields).
const userSelfFields = z
  .object({
    firstName: z.string().trim().min(1).max(40),
    lastName: z.string().trim().min(1).max(40),
    phone: z.string().trim().max(20),
    image: z.url(),
    birthDate: z.coerce.date(),
    birthPlace: z.string().trim().max(100),
    gender: z.enum(userGenderEnum.enumValues),
    preferredLanguage: z.enum(SUPPORTED_LOCALES),
    timezone: z.string().trim().max(50),
  })
  .partial();

const atLeastOneGroup = (data: Record<string, unknown>) =>
  Object.values(data).some(
    (group) =>
      group !== undefined &&
      typeof group === "object" &&
      group !== null &&
      Object.keys(group).length > 0,
  );

export const editStudentSelfSchema = z
  .object({
    user: userSelfFields,
    studentProfile: z
      .object({
        nationality: z.string().trim().max(50),
        hasGreenPassport: z.boolean(),
        passportNumber: z.string().trim().max(50),
        currentEducationLevel: z.enum(educationLevelEnum.enumValues),
        lastGraduatedEducationLevel: z.enum(educationLevelEnum.enumValues),
        currentSchool: z.string().trim().max(200),
        currentFieldOfStudy: z.string().trim(),
        graduationYear: z.number().int().min(1950).max(2100),
        // `gpa` is stored as a numeric column (string in the DB driver);
        // accept a number from the client and normalise to a 2-decimal string.
        gpa: z
          .number()
          .min(0)
          .max(4)
          .transform((n) => n.toFixed(2)),
        targetPrograms: z.array(targetProgramSchema),
        targetEducationLevel: z.enum(educationLevelEnum.enumValues),
        preferedStartDate: z.iso.date(),
        financeSource: z.string().trim(),
        budgetRange: z.string().trim().max(50),
        appliedVisaBefore: z.boolean(),
        currentlyInVisaProcess: z.boolean(),
        countryOfResidence: z.string().trim(),
        cityOfResidence: z.string().trim(),
        additionalInfo: z.string().trim(),
        // CV sections (each PATCH replaces the whole array).
        educations: z.array(educationSchema),
        experiences: z.array(experienceSchema),
        skills: z.array(skillSchema),
        certificates: z.array(certificateSchema),
        references: z.array(referenceSchema),
        // Single CV fields.
        maritalStatus: z.enum(maritalStatusEnum.enumValues),
        driversLicense: z.string().trim().max(50),
        linkedin: z.url(),
        github: z.url(),
        portfolio: z.url(),
      })
      .partial(),
  })
  .partial()
  .refine(atLeastOneGroup, {
    message: "At least one field must be provided.",
  });

export const editConsultantSelfSchema = z
  .object({
    user: userSelfFields,
    consultantProfile: z
      .object({
        bio: z.string().trim(),
        yearsOfExperience: z.number().int().min(0).max(80),
        specializations: z.array(z.string().trim()),
        languagesSpoken: z.array(z.string().trim()),
        education: z.string().trim(),
        certifications: z.array(consultantCertificateSchema),
        // A consultant may toggle its own availability, but never its
        // capacity (`maxActiveStudents`) — that is an admin decision.
        isAvailable: z.boolean(),
      })
      .partial(),
  })
  .partial()
  .refine(atLeastOneGroup, {
    message: "At least one field must be provided.",
  });

export const editAdminSelfSchema = z
  .object({
    user: userSelfFields,
    adminProfile: z
      .object({
        notes: z.array(z.string().trim()),
      })
      .partial(),
  })
  .partial()
  .refine(atLeastOneGroup, {
    message: "At least one field must be provided.",
  });

const base64UrlSchema = (maxLength: number) =>
  z
    .string()
    .max(maxLength)
    .regex(/^[A-Za-z0-9_-]+={0,2}$/);

const pushEndpointSchema = z.url({ protocol: /^https$/ }).max(2048);

// Mirrors PushSubscription.toJSON(). Real keys are far shorter than the caps
// (p256dh ~87 chars, auth ~22); the caps only bound abusive input.
export const createPushSubscriptionSchema = z.object({
  endpoint: pushEndpointSchema,
  expirationTime: z.number().int().nonnegative().nullable().optional(),
  keys: z.object({
    p256dh: base64UrlSchema(256),
    auth: base64UrlSchema(64),
  }),
});

export const deletePushSubscriptionSchema = z.object({
  endpoint: pushEndpointSchema,
});
