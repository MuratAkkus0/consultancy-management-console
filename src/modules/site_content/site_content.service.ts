import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, notInArray, sql } from "drizzle-orm";
import createHttpError from "http-errors";
import { db } from "../../db/db.js";
import {
  blogAuthorsTable,
  blogCategoriesTable,
  blogPostsTable,
  sitePagesTable,
  type ContentLocale,
  type LocalizedText,
} from "../../db/index.js";
import { env } from "../../config/env.js";
import { storage } from "../../lib/storage.js";
import {
  isForeignKeyViolation,
  isUniqueViolation,
} from "../../lib/service-helpers.js";
import {
  CONTENT_IMAGE_KEY_PATTERN,
  CONTENT_IMAGE_MIME_TYPES,
  CONTENT_IMAGE_PREFIX,
  IMAGE_EXT_BY_MIME,
  IMAGE_FOLDER_BY_PURPOSE,
  LEGAL_PAGE_KEYS,
  MAX_CONTENT_IMAGE_SIZE_BYTES,
  type SitePageKey,
} from "./site_content.constants.js";
import type {
  BlogPostListQuery,
  CreateAuthorDTO,
  CreateBlogPostDTO,
  CreateCategoryDTO,
  CreateImageUploadDTO,
  PublicBlogListQuery,
  PutPageDTO,
  UpdateAuthorDTO,
  UpdateBlogPostDTO,
  UpdateCategoryDTO,
} from "./site_content.validators.js";

type BlogPostRow = typeof blogPostsTable.$inferSelect;
type CategoryRow = typeof blogCategoriesTable.$inferSelect;
type AuthorRow = typeof blogAuthorsTable.$inferSelect;

// ---------------------------------------------------------------- images

// Stable, public URL of a content image. The endpoint answers with a redirect
// to a short-lived signed S3 GET (the bucket itself stays private), so the
// URL can be cached by the frontend while every S3 link still expires.
export const contentImageUrl = (key: string | null | undefined) =>
  key ? `${env.BETTER_AUTH_URL.replace(/\/$/, "")}/api/v1/public/media/${key}` : null;

// A key the client sends back must point at an image that really was
// uploaded through createImageUpload and stayed within the limits. The
// presigned POST already enforces type and size; this re-checks what S3
// stored, like documents confirm does.
const assertStoredImage = async (key: string | null | undefined) => {
  if (!key) return;
  const head = await storage.headObject(key);
  if (!head.exists) {
    throw createHttpError(400, "The image has not been uploaded.");
  }
  if (
    !head.contentLength ||
    head.contentLength > MAX_CONTENT_IMAGE_SIZE_BYTES ||
    !(CONTENT_IMAGE_MIME_TYPES as readonly string[]).includes(
      head.contentType ?? "",
    )
  ) {
    throw createHttpError(400, "The uploaded image is not a valid image.");
  }
};

const mapWriteError = (err: unknown, conflictMessage: string): never => {
  if (isUniqueViolation(err)) {
    throw createHttpError(409, conflictMessage);
  }
  if (isForeignKeyViolation(err)) {
    throw createHttpError(400, "A referenced category, author or user does not exist.");
  }
  throw err;
};

// ---------------------------------------------------------------- DTOs

const localizedName = (name: LocalizedText, locale: ContentLocale) =>
  name[locale] ?? name.en ?? name.tr ?? name.de ?? "";

const toCategoryDto = (row: CategoryRow) => ({ ...row });

const toAuthorDto = (row: AuthorRow) => ({
  ...row,
  avatarUrl: contentImageUrl(row.avatarKey),
});

const toPostDto = (row: BlogPostRow) => ({
  ...row,
  coverImageUrl: contentImageUrl(row.coverImageKey),
});

type PublicPostRow = BlogPostRow & {
  category: CategoryRow | null;
  author: AuthorRow | null;
};

const toPublicPost = (row: PublicPostRow, withBody: boolean) => ({
  id: row.id,
  locale: row.locale,
  slug: row.slug,
  title: row.title,
  excerpt: row.excerpt,
  ...(withBody ? { bodyMarkdown: row.bodyMarkdown } : {}),
  coverImageUrl: contentImageUrl(row.coverImageKey),
  category: row.category
    ? {
        slug: row.category.slug,
        name: localizedName(row.category.name, row.locale),
      }
    : null,
  author: row.author
    ? {
        name: row.author.name,
        bio: row.author.bio,
        avatarUrl: contentImageUrl(row.author.avatarKey),
      }
    : null,
  metaTitle: row.metaTitle,
  metaDescription: row.metaDescription,
  publishedAt: row.publishedAt,
  updatedAt: row.updatedAt,
});

// ---------------------------------------------------------------- public

export const publicContentService = {
  getPage: async (pageKey: SitePageKey, locale: ContentLocale) => {
    const [page] = await db
      .select({
        pageKey: sitePagesTable.pageKey,
        locale: sitePagesTable.locale,
        content: sitePagesTable.content,
        updatedAt: sitePagesTable.updatedAt,
      })
      .from(sitePagesTable)
      .where(
        and(
          eq(sitePagesTable.pageKey, pageKey),
          eq(sitePagesTable.locale, locale),
          eq(sitePagesTable.status, "published"),
        ),
      )
      .limit(1);

    if (!page) {
      throw createHttpError(404, "Page not found.");
    }
    return page;
  },

  listPosts: async ({ locale, category, page, limit }: PublicBlogListQuery) => {
    let categoryId: string | undefined;
    if (category) {
      const [row] = await db
        .select({ id: blogCategoriesTable.id })
        .from(blogCategoriesTable)
        .where(eq(blogCategoriesTable.slug, category))
        .limit(1);
      if (!row) {
        return { data: [], total: 0 };
      }
      categoryId = row.id;
    }

    const where = and(
      eq(blogPostsTable.locale, locale),
      eq(blogPostsTable.status, "published"),
      categoryId ? eq(blogPostsTable.categoryId, categoryId) : undefined,
    );

    const [rows, total] = await Promise.all([
      db.query.blogPostsTable.findMany({
        where,
        with: { category: true, author: true },
        orderBy: [desc(blogPostsTable.publishedAt), desc(blogPostsTable.id)],
        limit,
        offset: (page - 1) * limit,
      }),
      db.$count(blogPostsTable, where),
    ]);

    return { data: rows.map((row) => toPublicPost(row, false)), total };
  },

  getPost: async (slug: string, locale: ContentLocale) => {
    const row = await db.query.blogPostsTable.findFirst({
      where: and(
        eq(blogPostsTable.slug, slug),
        eq(blogPostsTable.locale, locale),
        eq(blogPostsTable.status, "published"),
      ),
      with: { category: true, author: true },
    });
    if (!row) {
      throw createHttpError(404, "Post not found.");
    }
    return toPublicPost(row, true);
  },

  listCategories: async (locale: ContentLocale) => {
    const rows = await db
      .select()
      .from(blogCategoriesTable)
      .orderBy(asc(blogCategoriesTable.slug));
    return rows.map((row) => ({
      id: row.id,
      slug: row.slug,
      name: localizedName(row.name, locale),
    }));
  },

  sitemap: async () =>
    db
      .select({
        slug: blogPostsTable.slug,
        locale: blogPostsTable.locale,
        updatedAt: blogPostsTable.updatedAt,
      })
      .from(blogPostsTable)
      .where(eq(blogPostsTable.status, "published"))
      .orderBy(asc(blogPostsTable.locale), asc(blogPostsTable.slug)),

  // Signed GET for a content image. Only keys under the content prefix: the
  // same bucket holds private student documents.
  getMediaUrl: async (key: string) => {
    // Only keys createImageUpload can generate; nothing else in the bucket.
    if (!CONTENT_IMAGE_KEY_PATTERN.test(key)) {
      throw createHttpError(404, "Not found.");
    }
    const fileName = key.slice(key.lastIndexOf("/") + 1);
    return storage.getDownloadUrl(key, fileName);
  },
};

// ---------------------------------------------------------------- management

export const siteContentService = {
  // ---- pages
  listPages: async (locale: ContentLocale | undefined, includeLegal: boolean) => {
    return db
      .select({
        id: sitePagesTable.id,
        pageKey: sitePagesTable.pageKey,
        locale: sitePagesTable.locale,
        status: sitePagesTable.status,
        updatedBy: sitePagesTable.updatedBy,
        updatedAt: sitePagesTable.updatedAt,
      })
      .from(sitePagesTable)
      .where(
        and(
          locale ? eq(sitePagesTable.locale, locale) : undefined,
          includeLegal
            ? undefined
            : notInArray(sitePagesTable.pageKey, [...LEGAL_PAGE_KEYS]),
        ),
      )
      .orderBy(asc(sitePagesTable.pageKey), asc(sitePagesTable.locale));
  },

  getPage: async (pageKey: SitePageKey, locale: ContentLocale) => {
    const [page] = await db
      .select()
      .from(sitePagesTable)
      .where(
        and(
          eq(sitePagesTable.pageKey, pageKey),
          eq(sitePagesTable.locale, locale),
        ),
      )
      .limit(1);
    if (!page) {
      throw createHttpError(404, "Page not found.");
    }
    return page;
  },

  putPage: async (
    pageKey: SitePageKey,
    locale: ContentLocale,
    data: PutPageDTO,
    userId: string,
  ) => {
    const [page] = await db
      .insert(sitePagesTable)
      .values({
        pageKey,
        locale,
        content: data.content,
        status: data.status ?? "draft",
        updatedBy: userId,
      })
      .onConflictDoUpdate({
        target: [sitePagesTable.pageKey, sitePagesTable.locale],
        set: {
          content: data.content,
          ...(data.status ? { status: data.status } : {}),
          updatedBy: userId,
          updatedAt: new Date(),
        },
      })
      .returning();
    return page!;
  },

  setPageStatus: async (
    pageKey: SitePageKey,
    locale: ContentLocale,
    status: "draft" | "published",
    userId: string,
  ) => {
    const [page] = await db
      .update(sitePagesTable)
      .set({ status, updatedBy: userId })
      .where(
        and(
          eq(sitePagesTable.pageKey, pageKey),
          eq(sitePagesTable.locale, locale),
        ),
      )
      .returning();
    if (!page) {
      throw createHttpError(404, "Page not found.");
    }
    return page;
  },

  // ---- blog posts
  listPosts: async ({ locale, status, categoryId, page, limit }: BlogPostListQuery) => {
    const where = and(
      locale ? eq(blogPostsTable.locale, locale) : undefined,
      status ? eq(blogPostsTable.status, status) : undefined,
      categoryId ? eq(blogPostsTable.categoryId, categoryId) : undefined,
    );
    const [rows, total] = await Promise.all([
      db
        .select()
        .from(blogPostsTable)
        .where(where)
        .orderBy(desc(blogPostsTable.updatedAt), desc(blogPostsTable.id))
        .limit(limit)
        .offset((page - 1) * limit),
      db.$count(blogPostsTable, where),
    ]);
    return { data: rows.map(toPostDto), total };
  },

  getPost: async (id: string) => {
    const [row] = await db
      .select()
      .from(blogPostsTable)
      .where(eq(blogPostsTable.id, id))
      .limit(1);
    if (!row) {
      throw createHttpError(404, "Post not found.");
    }
    return toPostDto(row);
  },

  createPost: async (data: CreateBlogPostDTO, userId: string) => {
    await assertStoredImage(data.coverImageKey);
    try {
      const [row] = await db
        .insert(blogPostsTable)
        .values({
          ...data,
          publishedAt: data.status === "published" ? new Date() : null,
          createdBy: userId,
          updatedBy: userId,
        })
        .returning();
      return toPostDto(row!);
    } catch (err) {
      return mapWriteError(err, "A post with this slug already exists in this locale.");
    }
  },

  updatePost: async (id: string, data: UpdateBlogPostDTO, userId: string) => {
    await assertStoredImage(data.coverImageKey);
    try {
      const [row] = await db
        .update(blogPostsTable)
        .set({ ...data, updatedBy: userId })
        .where(eq(blogPostsTable.id, id))
        .returning();
      if (!row) {
        throw createHttpError(404, "Post not found.");
      }
      return toPostDto(row);
    } catch (err) {
      return mapWriteError(err, "A post with this slug already exists in this locale.");
    }
  },

  // publishedAt is set on the first publish and kept afterwards, so
  // unpublish + republish does not move a post to the top of the list.
  setPostStatus: async (
    id: string,
    status: "draft" | "published",
    userId: string,
  ) => {
    const [row] = await db
      .update(blogPostsTable)
      .set({
        status,
        updatedBy: userId,
        ...(status === "published"
          ? { publishedAt: sql`coalesce(${blogPostsTable.publishedAt}, now())` }
          : {}),
      })
      .where(eq(blogPostsTable.id, id))
      .returning();
    if (!row) {
      throw createHttpError(404, "Post not found.");
    }
    return toPostDto(row);
  },

  deletePost: async (id: string) => {
    const [row] = await db
      .delete(blogPostsTable)
      .where(eq(blogPostsTable.id, id))
      .returning({ id: blogPostsTable.id });
    if (!row) {
      throw createHttpError(404, "Post not found.");
    }
    return row;
  },

  // ---- categories
  listCategories: async () =>
    (
      await db
        .select()
        .from(blogCategoriesTable)
        .orderBy(asc(blogCategoriesTable.slug))
    ).map(toCategoryDto),

  createCategory: async (data: CreateCategoryDTO) => {
    try {
      const [row] = await db.insert(blogCategoriesTable).values(data).returning();
      return toCategoryDto(row!);
    } catch (err) {
      return mapWriteError(err, "A category with this slug already exists.");
    }
  },

  updateCategory: async (id: string, data: UpdateCategoryDTO) => {
    try {
      const [row] = await db
        .update(blogCategoriesTable)
        .set(data)
        .where(eq(blogCategoriesTable.id, id))
        .returning();
      if (!row) {
        throw createHttpError(404, "Category not found.");
      }
      return toCategoryDto(row);
    } catch (err) {
      return mapWriteError(err, "A category with this slug already exists.");
    }
  },

  // Posts keep existing; their category_id is set to null by the FK.
  deleteCategory: async (id: string) => {
    const [row] = await db
      .delete(blogCategoriesTable)
      .where(eq(blogCategoriesTable.id, id))
      .returning({ id: blogCategoriesTable.id });
    if (!row) {
      throw createHttpError(404, "Category not found.");
    }
    return row;
  },

  // ---- authors
  listAuthors: async () =>
    (await db.select().from(blogAuthorsTable).orderBy(asc(blogAuthorsTable.name))).map(
      toAuthorDto,
    ),

  createAuthor: async (data: CreateAuthorDTO) => {
    await assertStoredImage(data.avatarKey);
    try {
      const [row] = await db.insert(blogAuthorsTable).values(data).returning();
      return toAuthorDto(row!);
    } catch (err) {
      return mapWriteError(err, "This author already exists.");
    }
  },

  updateAuthor: async (id: string, data: UpdateAuthorDTO) => {
    await assertStoredImage(data.avatarKey);
    try {
      const [row] = await db
        .update(blogAuthorsTable)
        .set(data)
        .where(eq(blogAuthorsTable.id, id))
        .returning();
      if (!row) {
        throw createHttpError(404, "Author not found.");
      }
      return toAuthorDto(row);
    } catch (err) {
      return mapWriteError(err, "This author already exists.");
    }
  },

  deleteAuthor: async (id: string) => {
    const [row] = await db
      .delete(blogAuthorsTable)
      .where(eq(blogAuthorsTable.id, id))
      .returning({ id: blogAuthorsTable.id });
    if (!row) {
      throw createHttpError(404, "Author not found.");
    }
    return row;
  },

  // ---- uploads
  // Server-generated key + presigned POST pinned to the image type and the
  // size limit (same infrastructure as documents, AKK-138/146). The client
  // then sends the key as coverImageKey / avatarKey.
  createImageUpload: async ({ purpose, mimeType }: CreateImageUploadDTO) => {
    const key = `${CONTENT_IMAGE_PREFIX}${IMAGE_FOLDER_BY_PURPOSE[purpose]}/${randomUUID()}.${IMAGE_EXT_BY_MIME[mimeType]}`;
    const target = await storage.getUploadUrl(
      key,
      mimeType,
      MAX_CONTENT_IMAGE_SIZE_BYTES,
    );
    return { key, url: contentImageUrl(key), ...target };
  },
};
