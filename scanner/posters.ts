import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";
import { fetchBinary } from "./http.ts";
import type { ScanSnapshot } from "./types.ts";

const THUMB_WIDTH = 360;
const THUMB_HEIGHT = 540;
const ALWAYS_FALLBACK_HOSTS = new Set(["kinomaxtomsk.ru"]);

function posterFileName(url: string): string {
  return `${crypto.createHash("sha1").update(url).digest("hex").slice(0, 16)}.jpg`;
}

async function mapPool<T, R>(items: T[], concurrency: number, worker: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  async function run(): Promise<void> {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await worker(items[index]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => run()));
  return results;
}

async function downloadPoster(url: string): Promise<{ buffer: Buffer | null; flaky: boolean }> {
  let lastError: unknown;
  const attempts = ALWAYS_FALLBACK_HOSTS.has(new URL(url).hostname) ? 8 : 3;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      const image = await fetchBinary(url, 15_000, 4);
      return { buffer: image.buffer, flaky: attempt > 0 };
    } catch (error) {
      lastError = error;
    }
  }
  console.warn(`Не удалось скачать постер ${url}: ${lastError instanceof Error ? lastError.message : String(lastError)}`);
  return { buffer: null, flaky: true };
}

async function writeThumb(buffer: Buffer, target: string): Promise<void> {
  await sharp(buffer)
    .rotate()
    .resize({
      width: THUMB_WIDTH,
      height: THUMB_HEIGHT,
      fit: "inside",
      withoutEnlargement: true,
    })
    .jpeg({ quality: 74, mozjpeg: true })
    .toFile(target);
}

export async function attachPosterFallbacks(
  snapshot: ScanSnapshot,
  postersDir: string,
): Promise<{ bundled: number; failed: number; checked: number }> {
  await fs.mkdir(postersDir, { recursive: true });
  const urls = [
    ...new Set(
      snapshot.films
        .map((film) => film.posterUrl)
        .filter((url): url is string => Boolean(url && /^https:\/\//i.test(url))),
    ),
  ];

  const fallbackByUrl = new Map<string, string>();
  let bundled = 0;
  let failed = 0;

  await mapPool(urls, 4, async (url) => {
    const host = new URL(url).hostname;
    const downloaded = await downloadPoster(url);
    const needsFallback = !downloaded.buffer || downloaded.flaky || ALWAYS_FALLBACK_HOSTS.has(host);
    if (!needsFallback) return;
    if (!downloaded.buffer) {
      failed += 1;
      return;
    }
    const fileName = posterFileName(url);
    const target = path.join(postersDir, fileName);
    try {
      await writeThumb(downloaded.buffer, target);
      fallbackByUrl.set(url, `./posters/${fileName}`);
      bundled += 1;
      console.warn(`Постер сохранён локально: ${url}`);
    } catch (error) {
      failed += 1;
      console.warn(`Не удалось подготовить миниатюру ${url}: ${error instanceof Error ? error.message : String(error)}`);
    }
  });

  for (const cinema of snapshot.cinemas) {
    for (const film of cinema.films) {
      film.posterFallbackUrl = film.posterUrl ? fallbackByUrl.get(film.posterUrl) ?? film.posterFallbackUrl ?? null : null;
    }
  }
  for (const film of snapshot.films) {
    film.posterFallbackUrl = film.posterUrl ? fallbackByUrl.get(film.posterUrl) ?? film.posterFallbackUrl ?? null : null;
  }

  return { bundled, failed, checked: urls.length };
}
