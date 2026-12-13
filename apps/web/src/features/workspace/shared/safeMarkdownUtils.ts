import { defaultUrlTransform, type UrlTransform } from "react-markdown";
import { defaultSchema } from "rehype-sanitize";

const SAFE_RASTER_DATA_IMAGE_RE =
  /^data:image\/(?:png|jpe?g|gif|webp|avif|bmp|x-icon|vnd\.microsoft\.icon|ico)(?:;[^,]*)?,/i;

export const SAFE_MARKDOWN_SANITIZE_SCHEMA = {
  ...defaultSchema,
  protocols: {
    ...defaultSchema.protocols,
    src: [...(defaultSchema.protocols?.src ?? []), "data", "blob"],
  },
};

export const SAFE_DOC_SANITIZE_SCHEMA = {
  ...SAFE_MARKDOWN_SANITIZE_SCHEMA,
  attributes: {
    ...SAFE_MARKDOWN_SANITIZE_SCHEMA.attributes,
    code: [
      ...(SAFE_MARKDOWN_SANITIZE_SCHEMA.attributes?.code ?? []),
      ["className", /^language-[a-z0-9_+-]+$/i, "math-inline", "math-display"],
    ],
    span: [
      ...(SAFE_MARKDOWN_SANITIZE_SCHEMA.attributes?.span ?? []),
      ["className", "math-inline"],
    ],
    div: [
      ...(SAFE_MARKDOWN_SANITIZE_SCHEMA.attributes?.div ?? []),
      ["className", "math-display"],
    ],
  },
};

/**
 * Only allows same-origin relative paths (`/...`, excluding protocol-relative `//`),
 * raster `data:image/*` (strictly excluding SVG), and `blob:` URLs.
 * Blocks all external `http:`/`https:` image requests to prevent tracking/SSRF leaks.
 */
export function isSafeImageSrc(src: string | undefined): src is string {
  if (!src) {
    return false;
  }
  const normalized = src.replace(/[\t\r\n]/g, "").trim();
  if (normalized.length === 0) {
    return false;
  }
  if (normalized.startsWith("/")) {
    return !normalized.startsWith("//") && !normalized.startsWith("/\\");
  }
  const lower = normalized.toLowerCase();
  if (lower.startsWith("data:")) {
    return SAFE_RASTER_DATA_IMAGE_RE.test(normalized);
  }
  if (lower.startsWith("blob:")) {
    return true;
  }
  return false;
}

export function isSafeLinkHref(href: string | undefined): href is string {
  if (!href) {
    return false;
  }
  const normalized = href.replace(/[\t\r\n]/g, "").trim();
  if (normalized.length === 0) {
    return false;
  }
  if (normalized.startsWith("#")) {
    return true;
  }
  if (normalized.startsWith("/")) {
    return !normalized.startsWith("//") && !normalized.startsWith("/\\");
  }
  try {
    const parsed = new URL(normalized);
    return (
      parsed.protocol === "https:" ||
      parsed.protocol === "http:" ||
      parsed.protocol === "mailto:"
    );
  } catch {
    return false;
  }
}

export const safeMarkdownUrlTransform: UrlTransform = (url, key, node) => {
  if (key === "src" && node.tagName === "img") {
    return isSafeImageSrc(url) ? url.trim() : "";
  }
  return defaultUrlTransform(url);
};
