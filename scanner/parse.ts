const AGE_RATING_RE = /\(\s*\d+\s*\+\s*\)/g;

export function decodeHtml(value: string): string {
  return value
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCharCode(parseInt(code, 16)));
}

export function cleanTitle(value: unknown): string {
  if (typeof value !== "string") return "";
  return decodeHtml(value).replace(/\s+/g, " ").trim();
}

export function normalizeTitle(value: string): string {
  return cleanTitle(value)
    .toLowerCase()
    .replace(AGE_RATING_RE, " ")
    .replace(/\b\d+\+\b/g, " ")
    .replace(/[«»""„“”"'`]/g, "")
    .replace(/[.,:;!?()[\]{}]/g, " ")
    .replace(/[-–—]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function isNonEmptyUrl(value: unknown): value is string {
  return typeof value === "string" && /^https?:\/\//i.test(value.trim());
}

export function trailerFromVideo(video: unknown): { hasTrailer: boolean; hq: string | null; lq: string | null } {
  if (!video || typeof video !== "object") {
    return { hasTrailer: false, hq: null, lq: null };
  }
  const record = video as Record<string, unknown>;
  const hq = isNonEmptyUrl(record.hq) ? record.hq.trim() : isNonEmptyUrl(record.HQ) ? String(record.HQ).trim() : null;
  const lq = isNonEmptyUrl(record.lq) ? record.lq.trim() : isNonEmptyUrl(record.LQ) ? String(record.LQ).trim() : null;
  return { hasTrailer: Boolean(hq || lq), hq, lq };
}

export function toAsciiUrl(url: string): string {
  const parsed = new URL(url);
  return parsed.toString();
}

export function absoluteUrl(baseUrl: string, maybePath: unknown): string | null {
  if (typeof maybePath !== "string" || !maybePath.trim()) return null;
  let value = maybePath.trim();
  if (value.includes("_live_") || value.endsWith(".mp4") || value.includes("noposter")) return null;
  if (/^\d+_(?:big|mid|small)_[^/]+\.jpe?g$/i.test(value)) {
    value = `/upload/filmbase/posters/${value}`;
  }
  try {
    const url = new URL(value, `${baseUrl.replace(/\/$/, "")}/`);
    if (/^\/\d+_(?:big|mid|small)_[^/]+\.jpe?g$/i.test(url.pathname)) {
      url.pathname = `/upload/filmbase/posters${url.pathname}`;
    }
    return url.toString();
  } catch {
    return null;
  }
}

function sliceJsonValue(source: string, start: number): string | null {
  const opener = source[start];
  if (opener !== "{" && opener !== "[") return null;
  const closer = opener === "{" ? "}" : "]";
  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = start; i < source.length; i += 1) {
    const ch = source[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === opener) depth += 1;
    if (ch === closer) {
      depth -= 1;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  return null;
}

export function extractNextFlight(html: string): string {
  const chunks: string[] = [];
  const marker = "self.__next_f.push(";
  let index = 0;

  while (index < html.length) {
    const found = html.indexOf(marker, index);
    if (found < 0) break;
    const start = found + marker.length;
    if (html[start] !== "[") {
      index = start;
      continue;
    }
    const raw = sliceJsonValue(html, start);
    if (!raw) {
      index = start + 1;
      continue;
    }
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed) && typeof parsed[1] === "string") {
        chunks.push(parsed[1]);
      }
    } catch {
      // Ignore malformed flight chunks and keep scanning.
    }
    index = start + raw.length;
  }

  return chunks.join("");
}

export function extractJsonAfter<T>(source: string, key: string): T | null {
  const found = source.indexOf(key);
  if (found < 0) return null;
  let cursor = found + key.length;
  while (cursor < source.length && source[cursor] !== "[" && source[cursor] !== "{") {
    cursor += 1;
  }
  if (cursor >= source.length) return null;
  const raw = sliceJsonValue(source, cursor);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export function extractJsonLdMovies(html: string): Record<string, unknown>[] {
  const movies: Record<string, unknown>[] = [];
  const re = /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(html))) {
    try {
      const parsed = JSON.parse(match[1]) as unknown;
      const items = Array.isArray(parsed) ? parsed : [parsed];
      for (const item of items) {
        if (item && typeof item === "object" && (item as { "@type"?: string })["@type"] === "Movie") {
          movies.push(item as Record<string, unknown>);
        }
      }
    } catch {
      // Ignore invalid JSON-LD blocks.
    }
  }
  return movies;
}

export function trailerFromFilmPage(html: string): {
  hasTrailer: boolean;
  trailerUrl: string | null;
  title: string | null;
  posterUrl: string | null;
} {
  const movies = extractJsonLdMovies(html);
  const movie = movies[0];
  let trailerUrl: string | null = null;
  if (movie && Array.isArray(movie.trailer) && movie.trailer[0] && typeof movie.trailer[0] === "object") {
    const contentUrl = (movie.trailer[0] as { contentUrl?: unknown }).contentUrl;
    if (isNonEmptyUrl(contentUrl)) trailerUrl = contentUrl.trim();
  }

  const swiperIndex = html.indexOf("filmBaseSwiper");
  const swiperHtml = swiperIndex >= 0 ? html.slice(swiperIndex, swiperIndex + 2500) : "";
  const bailout = swiperHtml.includes("BAILOUT_TO_CLIENT_SIDE_RENDERING");
  const hasPosterImg = /<img[\s>]/i.test(swiperHtml);
  const hasTrailer = Boolean(trailerUrl) || bailout;
  const noTrailer = !trailerUrl && hasPosterImg && !bailout;

  return {
    hasTrailer: noTrailer ? false : hasTrailer,
    trailerUrl,
    title: movie && typeof movie.name === "string" ? cleanTitle(movie.name) : null,
    posterUrl: movie && typeof movie.image === "string" ? movie.image : null,
  };
}

export function parseKinopoiskId(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return value;
  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    const parsed = Number(value.trim());
    return parsed > 0 ? parsed : null;
  }
  return null;
}
