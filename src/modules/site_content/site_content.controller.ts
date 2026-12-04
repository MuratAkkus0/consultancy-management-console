import type { Request, Response } from "express";
import type { ContentLocale } from "../../db/index.js";
import type { UuidParam } from "../../lib/validators.js";
import { assertCanAccessPage, getContentAccess } from "./site_content.access.js";
import type { SitePageKey } from "./site_content.constants.js";
import {
  publicContentService,
  siteContentService,
} from "./site_content.service.js";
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

// Express 5 forwards rejected promises to the error handler, so the handlers
// need no try/catch.

interface PageParams {
  pageKey: SitePageKey;
  locale: ContentLocale;
}

const pageParams = (req: Request) => req.params as unknown as PageParams;
const idParam = (req: Request) => (req.params as unknown as UuidParam).id;
const userId = (req: Request) => req.user!.id;

export const publicContentController = {
  getPage: async (req: Request, res: Response) => {
    const { pageKey } = req.params as unknown as { pageKey: SitePageKey };
    const { locale } = req.query as unknown as { locale: ContentLocale };
    res.json(await publicContentService.getPage(pageKey, locale));
  },
  listPosts: async (req: Request, res: Response) => {
    const query = req.query as unknown as PublicBlogListQuery;
    const { data, total } = await publicContentService.listPosts(query);
    res.json({
      data,
      pagination: { page: query.page, limit: query.limit, total },
    });
  },
  getPost: async (req: Request, res: Response) => {
    const { slug } = req.params as unknown as { slug: string };
    const { locale } = req.query as unknown as { locale: ContentLocale };
    res.json(await publicContentService.getPost(slug, locale));
  },
  listCategories: async (req: Request, res: Response) => {
    const { locale } = req.query as unknown as { locale: ContentLocale };
    res.json({ data: await publicContentService.listCategories(locale) });
  },
  sitemap: async (_req: Request, res: Response) => {
    res.json({ data: await publicContentService.sitemap() });
  },
  media: async (req: Request, res: Response) => {
    const { key } = req.params as unknown as { key: string[] };
    const url = await publicContentService.getMediaUrl(key.join("/"));
    // Images are embedded cross-origin by the website; helmet's default
    // same-origin CORP would block them.
    res.set("Cross-Origin-Resource-Policy", "cross-origin");
    // Shorter than the signed URL lifetime, so a cached redirect never
    // points at an expired link.
    res.set("Cache-Control", "public, max-age=60");
    res.redirect(302, url);
  },
};

export const siteContentController = {
  // ---- pages
  listPages: async (req: Request, res: Response) => {
    const { locale } = req.query as unknown as { locale?: ContentLocale };
    const { canEditLegal } = getContentAccess(res);
    res.json({ data: await siteContentService.listPages(locale, canEditLegal) });
  },
  getPage: async (req: Request, res: Response) => {
    const { pageKey, locale } = pageParams(req);
    assertCanAccessPage(res, pageKey);
    res.json(await siteContentService.getPage(pageKey, locale));
  },
  putPage: async (req: Request, res: Response) => {
    const { pageKey, locale } = pageParams(req);
    assertCanAccessPage(res, pageKey);
    res.json(
      await siteContentService.putPage(
        pageKey,
        locale,
        req.body as PutPageDTO,
        userId(req),
      ),
    );
  },
  publishPage: async (req: Request, res: Response) => {
    const { pageKey, locale } = pageParams(req);
    assertCanAccessPage(res, pageKey);
    res.json(
      await siteContentService.setPageStatus(pageKey, locale, "published", userId(req)),
    );
  },
  unpublishPage: async (req: Request, res: Response) => {
    const { pageKey, locale } = pageParams(req);
    assertCanAccessPage(res, pageKey);
    res.json(
      await siteContentService.setPageStatus(pageKey, locale, "draft", userId(req)),
    );
  },

  // ---- posts
  listPosts: async (req: Request, res: Response) => {
    const query = req.query as unknown as BlogPostListQuery;
    const { data, total } = await siteContentService.listPosts(query);
    res.json({
      data,
      pagination: { page: query.page, limit: query.limit, total },
    });
  },
  getPost: async (req: Request, res: Response) => {
    res.json(await siteContentService.getPost(idParam(req)));
  },
  createPost: async (req: Request, res: Response) => {
    res
      .status(201)
      .json(
        await siteContentService.createPost(
          req.body as CreateBlogPostDTO,
          userId(req),
        ),
      );
  },
  updatePost: async (req: Request, res: Response) => {
    res.json(
      await siteContentService.updatePost(
        idParam(req),
        req.body as UpdateBlogPostDTO,
        userId(req),
      ),
    );
  },
  publishPost: async (req: Request, res: Response) => {
    res.json(
      await siteContentService.setPostStatus(idParam(req), "published", userId(req)),
    );
  },
  unpublishPost: async (req: Request, res: Response) => {
    res.json(
      await siteContentService.setPostStatus(idParam(req), "draft", userId(req)),
    );
  },
  deletePost: async (req: Request, res: Response) => {
    res.json(await siteContentService.deletePost(idParam(req)));
  },

  // ---- categories
  listCategories: async (_req: Request, res: Response) => {
    res.json({ data: await siteContentService.listCategories() });
  },
  createCategory: async (req: Request, res: Response) => {
    res
      .status(201)
      .json(await siteContentService.createCategory(req.body as CreateCategoryDTO));
  },
  updateCategory: async (req: Request, res: Response) => {
    res.json(
      await siteContentService.updateCategory(
        idParam(req),
        req.body as UpdateCategoryDTO,
      ),
    );
  },
  deleteCategory: async (req: Request, res: Response) => {
    res.json(await siteContentService.deleteCategory(idParam(req)));
  },

  // ---- authors
  listAuthors: async (_req: Request, res: Response) => {
    res.json({ data: await siteContentService.listAuthors() });
  },
  createAuthor: async (req: Request, res: Response) => {
    res
      .status(201)
      .json(await siteContentService.createAuthor(req.body as CreateAuthorDTO));
  },
  updateAuthor: async (req: Request, res: Response) => {
    res.json(
      await siteContentService.updateAuthor(idParam(req), req.body as UpdateAuthorDTO),
    );
  },
  deleteAuthor: async (req: Request, res: Response) => {
    res.json(await siteContentService.deleteAuthor(idParam(req)));
  },

  // ---- uploads
  createImageUpload: async (req: Request, res: Response) => {
    res
      .status(201)
      .json(
        await siteContentService.createImageUpload(req.body as CreateImageUploadDTO),
      );
  },
};
