// Content management (AKK-322): admin, or a consultant with
// can_manage_content. Legal pages are admin-only (checked per page).
import express, { Router } from "express";
import type { z } from "zod";
import { requireAuth } from "../../middleware/auth.middleware.js";
import {
  validateBody,
  validateParams,
  validateQuery,
} from "../../middleware/validate.middleware.js";
import { uuidParamSchema } from "../../lib/validators.js";
import { registerRoute, type RouteDoc } from "../../lib/openapi.js";
import { requireContentManager } from "./site_content.access.js";
import { CONTENT_JSON_BODY_LIMIT } from "./site_content.constants.js";
import { siteContentController as c } from "./site_content.controller.js";
import {
  blogPostListQuerySchema,
  createAuthorSchema,
  createBlogPostSchema,
  createCategorySchema,
  createImageUploadSchema,
  pageListQuerySchema,
  pageParamsSchema,
  putPageSchema,
  updateAuthorSchema,
  updateBlogPostSchema,
  updateCategorySchema,
} from "./site_content.validators.js";

const router = Router();
const BASE = "/api/v1/site-content";

// Every route below needs a content manager; the permission is read from the
// database on each request.
// The JSON parser runs only after both checks (see app.ts).
router.use(
  requireAuth,
  requireContentManager,
  express.json({ limit: CONTENT_JSON_BODY_LIMIT }),
);

const ERRORS = {
  401: { description: "Not authenticated" },
  403: {
    description:
      "Not an admin or a consultant with the content permission (legal pages: admin only)",
  },
} as const;

const doc = (
  method: RouteDoc["method"],
  path: string,
  summary: string,
  request: RouteDoc["request"] | undefined,
  responses: RouteDoc["responses"],
) =>
  registerRoute({
    method,
    path: `${BASE}${path}`,
    tags: ["Site content"],
    summary,
    ...(request ? { request } : {}),
    responses: { ...responses, ...ERRORS },
  });

const ok = (description: string) => ({ 200: { description } });
const created = (description: string) => ({
  201: { description },
  400: { description: "Validation error" },
});
const notFound = (what: string) => ({ 404: { description: `${what} not found` } });
const params = (schema: z.ZodType) => ({ params: schema });

// ---------------------------------------------------------------- pages

doc("get", "/pages", "List pages (status per locale, no content)", { query: pageListQuerySchema }, ok("Pages"));
router.get("/pages", validateQuery(pageListQuerySchema), c.listPages);

doc("get", "/pages/:pageKey/:locale", "Get a page (any status)", params(pageParamsSchema), {
  ...ok("The page"),
  ...notFound("Page"),
});
router.get("/pages/:pageKey/:locale", validateParams(pageParamsSchema), c.getPage);

doc(
  "put",
  "/pages/:pageKey/:locale",
  "Create or replace a page's content",
  { params: pageParamsSchema, body: putPageSchema },
  { ...ok("The saved page"), 400: { description: "Validation error" } },
);
router.put(
  "/pages/:pageKey/:locale",
  validateParams(pageParamsSchema),
  validateBody(putPageSchema),
  c.putPage,
);

doc("post", "/pages/:pageKey/:locale/publish", "Publish a page", params(pageParamsSchema), {
  ...ok("The published page"),
  ...notFound("Page"),
});
router.post("/pages/:pageKey/:locale/publish", validateParams(pageParamsSchema), c.publishPage);

doc("post", "/pages/:pageKey/:locale/unpublish", "Unpublish a page (back to draft)", params(pageParamsSchema), {
  ...ok("The page, now draft"),
  ...notFound("Page"),
});
router.post("/pages/:pageKey/:locale/unpublish", validateParams(pageParamsSchema), c.unpublishPage);

// ---------------------------------------------------------------- blog posts

doc("get", "/blog/posts", "List blog posts (all statuses)", { query: blogPostListQuerySchema }, ok("Paginated posts"));
router.get("/blog/posts", validateQuery(blogPostListQuerySchema), c.listPosts);

doc("post", "/blog/posts", "Create a blog post", { body: createBlogPostSchema }, {
  ...created("Post created"),
  409: { description: "Slug already used in this locale" },
});
router.post("/blog/posts", validateBody(createBlogPostSchema), c.createPost);

doc("get", "/blog/posts/:id", "Get a blog post", params(uuidParamSchema), {
  ...ok("The post"),
  ...notFound("Post"),
});
router.get("/blog/posts/:id", validateParams(uuidParamSchema), c.getPost);

doc("patch", "/blog/posts/:id", "Update a blog post", { params: uuidParamSchema, body: updateBlogPostSchema }, {
  ...ok("Post updated"),
  ...notFound("Post"),
  409: { description: "Slug already used in this locale" },
});
router.patch(
  "/blog/posts/:id",
  validateParams(uuidParamSchema),
  validateBody(updateBlogPostSchema),
  c.updatePost,
);

doc("post", "/blog/posts/:id/publish", "Publish a blog post", params(uuidParamSchema), {
  ...ok("Post published"),
  ...notFound("Post"),
});
router.post("/blog/posts/:id/publish", validateParams(uuidParamSchema), c.publishPost);

doc("post", "/blog/posts/:id/unpublish", "Unpublish a blog post", params(uuidParamSchema), {
  ...ok("Post unpublished"),
  ...notFound("Post"),
});
router.post("/blog/posts/:id/unpublish", validateParams(uuidParamSchema), c.unpublishPost);

doc("delete", "/blog/posts/:id", "Delete a blog post", params(uuidParamSchema), {
  ...ok("Post deleted"),
  ...notFound("Post"),
});
router.delete("/blog/posts/:id", validateParams(uuidParamSchema), c.deletePost);

// ---------------------------------------------------------------- categories

doc("get", "/blog/categories", "List categories (all locale names)", undefined, ok("Categories"));
router.get("/blog/categories", c.listCategories);

doc("post", "/blog/categories", "Create a category", { body: createCategorySchema }, {
  ...created("Category created"),
  409: { description: "Slug already used" },
});
router.post("/blog/categories", validateBody(createCategorySchema), c.createCategory);

doc("patch", "/blog/categories/:id", "Update a category", { params: uuidParamSchema, body: updateCategorySchema }, {
  ...ok("Category updated"),
  ...notFound("Category"),
  409: { description: "Slug already used" },
});
router.patch(
  "/blog/categories/:id",
  validateParams(uuidParamSchema),
  validateBody(updateCategorySchema),
  c.updateCategory,
);

doc("delete", "/blog/categories/:id", "Delete a category (posts keep existing, uncategorised)", params(uuidParamSchema), {
  ...ok("Category deleted"),
  ...notFound("Category"),
});
router.delete("/blog/categories/:id", validateParams(uuidParamSchema), c.deleteCategory);

// ---------------------------------------------------------------- authors

doc("get", "/blog/authors", "List authors", undefined, ok("Authors"));
router.get("/blog/authors", c.listAuthors);

doc("post", "/blog/authors", "Create an author", { body: createAuthorSchema }, created("Author created"));
router.post("/blog/authors", validateBody(createAuthorSchema), c.createAuthor);

doc("patch", "/blog/authors/:id", "Update an author", { params: uuidParamSchema, body: updateAuthorSchema }, {
  ...ok("Author updated"),
  ...notFound("Author"),
});
router.patch(
  "/blog/authors/:id",
  validateParams(uuidParamSchema),
  validateBody(updateAuthorSchema),
  c.updateAuthor,
);

doc("delete", "/blog/authors/:id", "Delete an author (posts keep existing, without author)", params(uuidParamSchema), {
  ...ok("Author deleted"),
  ...notFound("Author"),
});
router.delete("/blog/authors/:id", validateParams(uuidParamSchema), c.deleteAuthor);

// ---------------------------------------------------------------- uploads

doc(
  "post",
  "/uploads",
  "Start an image upload (blog cover / author avatar); returns a presigned POST",
  { body: createImageUploadSchema },
  created("Key and presigned POST (url + fields)"),
);
router.post("/uploads", validateBody(createImageUploadSchema), c.createImageUpload);

export default router;
