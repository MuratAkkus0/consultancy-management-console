import z from "zod";
import { CONTENT_LOCALES } from "../../db/index.js";
import {
  CONTENT_IMAGE_KEY_PATTERN,
  CONTENT_IMAGE_MIME_TYPES,
  CONTENT_IMAGE_PURPOSES,
  MAX_CONTENT_IMAGE_SIZE_BYTES,
  MAX_MARKDOWN_LENGTH,
  MAX_PAGE_CONTENT_LENGTH,
  SITE_PAGE_KEYS,
  SLUG_PATTERN,
} from "./site_content.constants.js";

export const localeSchema = z.enum(CONTENT_LOCALES);
export const pageKeySchema = z.enum(SITE_PAGE_KEYS);
export const contentStatusSchema = z.enum(["draft", "published"]);

export const slugSchema = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .regex(SLUG_PATTERN, "Use lowercase letters, digits and hyphens only.");

const imageKeySchema = z
  .string()
  .regex(CONTENT_IMAGE_KEY_PATTERN, "Unknown image key.");

// ---------------------------------------------------------------- params

export const pageParamsSchema = z.object({
  pageKey: pageKeySchema,
  locale: localeSchema,
});

export const publicPageParamsSchema = z.object({ pageKey: pageKeySchema });

export const slugParamSchema = z.object({ slug: slugSchema });

// ---------------------------------------------------------------- queries

export const localeQuerySchema = z.object({
  locale: localeSchema.default("tr"),
});

export const pageListQuerySchema = z.object({
  locale: localeSchema.optional(),
});

export const publicBlogListQuerySchema = z.object({
  locale: localeSchema.default("tr"),
  category: slugSchema.optional(),
  page: z.coerce.number().int().positive().default(1),
  limit: z.coerce.number().int().positive().max(50).default(12),
});

export const blogPostListQuerySchema = z.object({
  locale: localeSchema.optional(),
  status: contentStatusSchema.optional(),
  categoryId: z.uuid().optional(),
  page: z.coerce.number().int().positive().default(1),
  limit: z.coerce.number().int().positive().max(100).default(20),
});

// ---------------------------------------------------------------- pages

// Page bodies are structured section JSON (hero, sections, CTAs, SEO). The
// shape differs per page and is owned by the frontend, so the API only
// requires an object and caps its size.
export const pageContentSchema = z
  .record(z.string(), z.unknown())
  .refine((value) => JSON.stringify(value).length <= MAX_PAGE_CONTENT_LENGTH, {
    message: `Content is larger than ${MAX_PAGE_CONTENT_LENGTH} characters.`,
  });

export const putPageSchema = z.object({
  content: pageContentSchema,
  // Omitted: a new page starts as draft, an existing one keeps its status.
  status: contentStatusSchema.optional(),
});

// ---------------------------------------------------------------- blog

const optionalText = (max: number) =>
  z.string().trim().max(max).nullable().optional();

export const createBlogPostSchema = z.object({
  locale: localeSchema,
  title: z.string().trim().min(1).max(300),
  slug: slugSchema,
  excerpt: optionalText(1000),
  bodyMarkdown: z.string().max(MAX_MARKDOWN_LENGTH).default(""),
  coverImageKey: imageKeySchema.nullable().optional(),
  categoryId: z.uuid().nullable().optional(),
  authorId: z.uuid().nullable().optional(),
  metaTitle: optionalText(300),
  metaDescription: optionalText(500),
  status: contentStatusSchema.default("draft"),
});

export const updateBlogPostSchema = createBlogPostSchema
  .omit({ status: true })
  .extend({ bodyMarkdown: z.string().max(MAX_MARKDOWN_LENGTH) })
  .partial()
  .refine((data) => Object.keys(data).length > 0, {
    message: "At least one field must be provided.",
  });

const localizedNameSchema = z
  .object({
    tr: z.string().trim().min(1).max(100),
    en: z.string().trim().min(1).max(100),
    de: z.string().trim().min(1).max(100),
  })
  .partial()
  .refine((name) => Object.keys(name).length > 0, {
    message: "At least one locale name is required.",
  });

export const createCategorySchema = z.object({
  slug: slugSchema,
  name: localizedNameSchema,
});

export const updateCategorySchema = createCategorySchema
  .partial()
  .refine((data) => Object.keys(data).length > 0, {
    message: "At least one field must be provided.",
  });

export const createAuthorSchema = z.object({
  name: z.string().trim().min(1).max(200),
  bio: optionalText(2000),
  avatarKey: imageKeySchema.nullable().optional(),
  userId: z.uuid().nullable().optional(),
});

export const updateAuthorSchema = createAuthorSchema
  .partial()
  .refine((data) => Object.keys(data).length > 0, {
    message: "At least one field must be provided.",
  });

// ---------------------------------------------------------------- uploads

export const createImageUploadSchema = z.object({
  purpose: z.enum(CONTENT_IMAGE_PURPOSES),
  mimeType: z.enum(CONTENT_IMAGE_MIME_TYPES),
  sizeBytes: z.number().int().positive().max(MAX_CONTENT_IMAGE_SIZE_BYTES),
});

// ---------------------------------------------------------------- consultants

export const contentPermissionSchema = z.object({
  canManageContent: z.boolean(),
});

export type PutPageDTO = z.infer<typeof putPageSchema>;
export type CreateBlogPostDTO = z.infer<typeof createBlogPostSchema>;
export type UpdateBlogPostDTO = z.infer<typeof updateBlogPostSchema>;
export type CreateCategoryDTO = z.infer<typeof createCategorySchema>;
export type UpdateCategoryDTO = z.infer<typeof updateCategorySchema>;
export type CreateAuthorDTO = z.infer<typeof createAuthorSchema>;
export type UpdateAuthorDTO = z.infer<typeof updateAuthorSchema>;
export type CreateImageUploadDTO = z.infer<typeof createImageUploadSchema>;
export type PublicBlogListQuery = z.infer<typeof publicBlogListQuerySchema>;
export type BlogPostListQuery = z.infer<typeof blogPostListQuerySchema>;
