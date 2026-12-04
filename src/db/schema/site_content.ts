// Public website content (AKK-322): page bodies and the blog. Replaces the
// former headless CMS. Rich text is stored as Markdown and sanitized by the
// frontend when it renders.
import {
  index,
  jsonb,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { relations } from "drizzle-orm";
import { users } from "./auth.js";

export const CONTENT_LOCALES = ["tr", "en", "de"] as const;
export type ContentLocale = (typeof CONTENT_LOCALES)[number];

export const contentLocaleEnum = pgEnum("content_locale", CONTENT_LOCALES);
export const contentStatusEnum = pgEnum("content_status", [
  "draft",
  "published",
]);

// Category names per locale, e.g. { tr: "Vize", en: "Visa", de: "Visum" }.
export type LocalizedText = Partial<Record<ContentLocale, string | undefined>>;

// No soft delete here: content rows are either live or gone.
const contentTimestamps = {
  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date()),
};

export const sitePagesTable = pgTable(
  "site_pages",
  {
    id: uuid().primaryKey().defaultRandom(),
    // Validated against SITE_PAGE_KEYS by the API; text so a new page needs
    // no enum migration.
    pageKey: text("page_key").notNull(),
    locale: contentLocaleEnum().notNull(),
    content: jsonb().$type<Record<string, unknown>>().notNull(),
    status: contentStatusEnum().notNull().default("draft"),
    updatedBy: uuid("updated_by").references(() => users.id, {
      onDelete: "set null",
    }),
    ...contentTimestamps,
  },
  (t) => [uniqueIndex("site_pages_page_key_locale_uq").on(t.pageKey, t.locale)],
);

export const blogCategoriesTable = pgTable("blog_categories", {
  id: uuid().primaryKey().defaultRandom(),
  slug: text().notNull().unique(),
  name: jsonb().$type<LocalizedText>().notNull(),
  ...contentTimestamps,
});

export const blogAuthorsTable = pgTable("blog_authors", {
  id: uuid().primaryKey().defaultRandom(),
  name: text().notNull(),
  bio: text(),
  avatarKey: text("avatar_key"),
  userId: uuid("user_id").references(() => users.id, { onDelete: "set null" }),
  ...contentTimestamps,
});

export const blogPostsTable = pgTable(
  "blog_posts",
  {
    id: uuid().primaryKey().defaultRandom(),
    locale: contentLocaleEnum().notNull(),
    title: text().notNull(),
    slug: text().notNull(),
    excerpt: text(),
    bodyMarkdown: text("body_markdown").notNull().default(""),
    coverImageKey: text("cover_image_key"),
    categoryId: uuid("category_id").references(() => blogCategoriesTable.id, {
      onDelete: "set null",
    }),
    authorId: uuid("author_id").references(() => blogAuthorsTable.id, {
      onDelete: "set null",
    }),
    status: contentStatusEnum().notNull().default("draft"),
    publishedAt: timestamp("published_at", { withTimezone: true }),
    metaTitle: text("meta_title"),
    metaDescription: text("meta_description"),
    createdBy: uuid("created_by").references(() => users.id, {
      onDelete: "set null",
    }),
    updatedBy: uuid("updated_by").references(() => users.id, {
      onDelete: "set null",
    }),
    ...contentTimestamps,
  },
  (t) => [
    uniqueIndex("blog_posts_slug_locale_uq").on(t.slug, t.locale),
    index("blog_posts_public_list_idx").on(t.locale, t.status, t.publishedAt),
  ],
);

export const blogPostsRelations = relations(blogPostsTable, ({ one }) => ({
  category: one(blogCategoriesTable, {
    fields: [blogPostsTable.categoryId],
    references: [blogCategoriesTable.id],
  }),
  author: one(blogAuthorsTable, {
    fields: [blogPostsTable.authorId],
    references: [blogAuthorsTable.id],
  }),
}));

export const blogCategoriesRelations = relations(
  blogCategoriesTable,
  ({ many }) => ({ posts: many(blogPostsTable) }),
);

export const blogAuthorsRelations = relations(blogAuthorsTable, ({ many }) => ({
  posts: many(blogPostsTable),
}));
