// The single list of editable website pages (AKK-322). Adding a page means
// adding its key here (and, optionally, seed fixtures for it).
export const PUBLIC_PAGE_KEYS = [
  "home",
  "services",
  "pricing",
  "about",
  "contact",
  "success-stories",
  "blog-page",
  "header",
  "footer",
  "global-seo",
] as const;

// Legal pages: only an admin may read (in the panel) or change them.
export const LEGAL_PAGE_KEYS = ["impressum", "datenschutz", "agb"] as const;

export const SITE_PAGE_KEYS = [...PUBLIC_PAGE_KEYS, ...LEGAL_PAGE_KEYS] as const;

export type SitePageKey = (typeof SITE_PAGE_KEYS)[number];
export type LegalPageKey = (typeof LEGAL_PAGE_KEYS)[number];

export const isLegalPageKey = (key: string): key is LegalPageKey =>
  (LEGAL_PAGE_KEYS as readonly string[]).includes(key);

// Blog cover images and author avatars.
export const CONTENT_IMAGE_MIME_TYPES = [
  "image/jpeg",
  "image/png",
  "image/webp",
] as const;
export type ContentImageMimeType = (typeof CONTENT_IMAGE_MIME_TYPES)[number];

export const MAX_CONTENT_IMAGE_SIZE_BYTES = 5 * 1024 * 1024; // 5 MB

export const IMAGE_EXT_BY_MIME: Record<ContentImageMimeType, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
};

export const CONTENT_IMAGE_PURPOSES = ["blog-cover", "author-avatar"] as const;
export type ContentImagePurpose = (typeof CONTENT_IMAGE_PURPOSES)[number];

// Every content image lives under this prefix; nothing else in the bucket can
// be served by the public media endpoint.
export const CONTENT_IMAGE_PREFIX = "site-content/";

export const IMAGE_FOLDER_BY_PURPOSE: Record<ContentImagePurpose, string> = {
  "blog-cover": "blog-covers",
  "author-avatar": "author-avatars",
};

// Exactly the keys createImageUpload generates.
export const CONTENT_IMAGE_KEY_PATTERN =
  /^site-content\/(blog-covers|author-avatars)\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(jpg|png|webp)$/;

export const MAX_MARKDOWN_LENGTH = 100_000;
// Serialized size cap of one page's content JSON.
export const MAX_PAGE_CONTENT_LENGTH = 200_000;
// Request body limit for the content routes (the app default is 100kb, which
// a 100k-character Markdown body in UTF-8 can exceed).
export const CONTENT_JSON_BODY_LIMIT = "1mb";

export const SITE_CONTENT_BASE_PATH = "/api/v1/site-content";

// True for the management routes, which parse their own (larger) JSON body
// after auth. Express matches routes case-insensitively, so compare likewise.
export const isSiteContentPath = (path: string): boolean => {
  const p = path.toLowerCase();
  return p === SITE_CONTENT_BASE_PATH || p.startsWith(`${SITE_CONTENT_BASE_PATH}/`);
};

export const SLUG_PATTERN = /^[a-z0-9-]+$/;
