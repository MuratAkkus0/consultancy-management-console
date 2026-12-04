// Public website content (AKK-322). No session; only published rows.
import { Router } from "express";
import {
  validateParams,
  validateQuery,
} from "../../middleware/validate.middleware.js";
import { registerRoute } from "../../lib/openapi.js";
import { publicContentController as c } from "./site_content.controller.js";
import {
  localeQuerySchema,
  publicBlogListQuerySchema,
  publicPageParamsSchema,
  slugParamSchema,
} from "./site_content.validators.js";

const router = Router();
const BASE = "/api/v1/public";
const TAGS = ["Public content"];

registerRoute({
  method: "get",
  path: `${BASE}/pages/:pageKey`,
  tags: TAGS,
  summary: "Get a published page",
  isPublic: true,
  request: { params: publicPageParamsSchema, query: localeQuerySchema },
  responses: {
    200: { description: "{ pageKey, locale, content, updatedAt }" },
    400: { description: "Unknown page key or locale" },
    404: { description: "No published page for this key and locale" },
  },
});
router.get(
  "/pages/:pageKey",
  validateParams(publicPageParamsSchema),
  validateQuery(localeQuerySchema),
  c.getPage,
);

registerRoute({
  method: "get",
  path: `${BASE}/blog`,
  tags: TAGS,
  summary: "List published blog posts",
  isPublic: true,
  request: { query: publicBlogListQuerySchema },
  responses: { 200: { description: "Paginated published posts (no body)" } },
});
router.get("/blog", validateQuery(publicBlogListQuerySchema), c.listPosts);

// Static segments before /blog/:slug.
registerRoute({
  method: "get",
  path: `${BASE}/blog/categories`,
  tags: TAGS,
  summary: "List blog categories with names in one locale",
  isPublic: true,
  request: { query: localeQuerySchema },
  responses: { 200: { description: "Categories" } },
});
router.get("/blog/categories", validateQuery(localeQuerySchema), c.listCategories);

registerRoute({
  method: "get",
  path: `${BASE}/blog/sitemap`,
  tags: TAGS,
  summary: "Published posts for the sitemap (slug, locale, updatedAt)",
  isPublic: true,
  responses: { 200: { description: "Sitemap entries" } },
});
router.get("/blog/sitemap", c.sitemap);

registerRoute({
  method: "get",
  path: `${BASE}/blog/:slug`,
  tags: TAGS,
  summary: "Get a published blog post by slug",
  isPublic: true,
  request: { params: slugParamSchema, query: localeQuerySchema },
  responses: {
    200: { description: "The post with its Markdown body" },
    404: { description: "No published post with this slug in this locale" },
  },
});
router.get(
  "/blog/:slug",
  validateParams(slugParamSchema),
  validateQuery(localeQuerySchema),
  c.getPost,
);

registerRoute({
  method: "get",
  path: `${BASE}/media/:key`,
  tags: TAGS,
  summary: "Content image: redirects to a short-lived signed S3 URL",
  isPublic: true,
  responses: {
    302: { description: "Redirect to the image" },
    404: { description: "Not a content image key" },
  },
});
router.get("/media/*key", c.media);

export default router;
