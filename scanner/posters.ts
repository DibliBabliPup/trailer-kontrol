import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";
import { fetchBinary } from "./http.ts";
import type { ScanSnapshot } from "./types.ts";

const THUMB_WIDTH = 360;
const THUMB_HEIGHT = 540;
const ALWAYS_FALLBACK_HOSTS = new Set(["kinomaxtomsk.ru"]);
const POSTER_BUDGET_MS = 18_000;
const POSTER_DOWNLOAD_TIMEOUT_MS = 6_000;
const PREVIOUS_POSTER_TIMEOUT_MS = 5_000;

function posterFileName(url: string): string {
  return `${crypto.createHash("sha1").update(url).digest("hex").slice(0, 16)}.jpg`;
}

function hostOf(url: string): string | null {
  try {
    return new URL(url).hostname;
  } catch {
    return null;
  }
}

function isFlakyPoster(url: string | null | undefined): boolean {
  if (!url) return false;
  const host = hostOf(url);
  return Boolean(host && ALWAYS_FALLBACK_HOSTS.has(host));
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

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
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

function localPosterPath(fallbackUrl: string): string | null {
  const trimmed = fallbackUrl.replace(/^\.\//, "");
  if (!trimmed.startsWith("posters/") || trimmed.includes("..")) return null;
  return trimmed.slice("posters/".length);
}

async function restorePublishedFallbacks(
  previous: ScanSnapshot | null | undefined,
  postersDir: string,
  liveBaseUrl: string | undefined,
  deadlineAt: number,
): Promise<Map<string, string>> {
  const restored = new Map<string, string>();
  if (!previous) return restored;

  const previousByKey = new Map(previous.films.map((film) => [film.key, film]));
  const needed = new Map<string, string>();

  for (const film of previous.films) {
    const fallback = film.posterFallbackUrl;
    if (!fallback) continue;
    const fileName = localPosterPath(fallback);
    if (!fileName) continue;
    needed.set(fileName, fallback.startsWith("./") ? fallback : `./${fallback.replace(/^\.\//, "")}`);
    if (film.posterUrl) restored.set(film.posterUrl, needed.get(fileName)!);
    restored.set(`key:${film.key}`, needed.get(fileName)!);
  }

  for (const film of previous.cinemas.flatMap((cinema) => cinema.films)) {
    const fallback = film.posterFallbackUrl;
    if (!fallback || !film.posterUrl) continue;
    const fileName = localPosterPath(fallback);
    if (!fileName) continue;
    needed.set(fileName, fallback.startsWith("./") ? fallback : `./posters/${fileName}`);
    restored.set(film.posterUrl, needed.get(fileName)!);
  }

  await mapPool([...needed.entries()], 4, async ([fileName, publicPath]) => {
    const target = path.join(postersDir, fileName);
    if (await fileExists(target)) return;
    if (Date.now() >= deadlineAt || !liveBaseUrl) return;
    const remote = new URL(publicPath.replace(/^\.\//, ""), liveBaseUrl.endsWith("/") ? liveBaseUrl : `${liveBaseUrl}/`);
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), PREVIOUS_POSTER_TIMEOUT_MS);
      try {
        const response = await fetch(remote, { signal: controller.signal, redirect: "follow" });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const buffer = Buffer.from(await response.arrayBuffer());
        if (buffer.length < 32) throw new Error("Пустой файл постера");
        await fs.writeFile(target, buffer);
        console.warn(`Повторно использован опубликованный постер: ${publicPath}`);
      } finally {
        clearTimeout(timer);
      }
    } catch (error) {
      console.warn(
        `Не удалось взять опубликованный постер ${publicPath}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  });

  for (const [key, film] of previousByKey) {
    if (film.posterFallbackUrl && localPosterPath(film.posterFallbackUrl)) {
      const fileName = localPosterPath(film.posterFallbackUrl)!;
      if (await fileExists(path.join(postersDir, fileName))) {
        restored.set(`key:${key}`, `./posters/${fileName}`);
        if (film.posterUrl) restored.set(film.posterUrl, `./posters/${fileName}`);
      }
    }
  }

  return restored;
}

async function downloadPoster(url: string, deadlineAt: number): Promise<Buffer | null> {
  try {
    const image = await fetchBinary(url, POSTER_DOWNLOAD_TIMEOUT_MS, 0, deadlineAt);
    return image.buffer;
  } catch (error) {
    console.warn(`Не удалось скачать постер ${url}: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

function alternatePosterUrl(snapshot: ScanSnapshot, filmKey: string, primary: string | null): string | null {
  const film = snapshot.films.find((item) => item.key === filmKey);
  if (!film) return null;
  const urls = [
    ...new Set(
      snapshot.cinemas
        .flatMap((cinema) => cinema.films)
        .filter((card) => {
          const sameFilm =
            (film.kinopoiskId && card.kinopoiskId === film.kinopoiskId) || card.title === film.title;
          return sameFilm && card.posterUrl && card.posterUrl !== primary && !isFlakyPoster(card.posterUrl);
        })
        .map((card) => card.posterUrl as string),
    ),
  ];
  return urls[0] ?? null;
}

export async function attachPosterFallbacks(
  snapshot: ScanSnapshot,
  postersDir: string,
  options: {
    previous?: ScanSnapshot | null;
    liveBaseUrl?: string;
  } = {},
): Promise<{ bundled: number; failed: number; checked: number; reused: number; skipped: number }> {
  await fs.mkdir(postersDir, { recursive: true });
  const deadlineAt = Date.now() + POSTER_BUDGET_MS;
  const restored = await restorePublishedFallbacks(options.previous, postersDir, options.liveBaseUrl, deadlineAt);

  const fallbackByUrl = new Map<string, string>();
  let bundled = 0;
  let failed = 0;
  let reused = 0;
  let skipped = 0;

  const filmsNeedingFallback = snapshot.films.filter((film) => film.posterUrl && isFlakyPoster(film.posterUrl));

  await mapPool(filmsNeedingFallback, 4, async (film) => {
    const posterUrl = film.posterUrl!;
    const previousFallback = restored.get(posterUrl) ?? restored.get(`key:${film.key}`) ?? null;
    if (previousFallback) {
      const fileName = localPosterPath(previousFallback);
      if (fileName && (await fileExists(path.join(postersDir, fileName)))) {
        fallbackByUrl.set(posterUrl, previousFallback);
        reused += 1;
        return;
      }
    }

    const alternate = alternatePosterUrl(snapshot, film.key, posterUrl);
    if (alternate) {
      fallbackByUrl.set(posterUrl, alternate);
      reused += 1;
      return;
    }

    if (Date.now() >= deadlineAt) {
      skipped += 1;
      return;
    }

    const buffer = await downloadPoster(posterUrl, deadlineAt);
    if (!buffer) {
      failed += 1;
      return;
    }
    const fileName = posterFileName(posterUrl);
    const target = path.join(postersDir, fileName);
    try {
      await writeThumb(buffer, target);
      fallbackByUrl.set(posterUrl, `./posters/${fileName}`);
      bundled += 1;
      console.warn(`Постер сохранён локально: ${posterUrl}`);
    } catch (error) {
      failed += 1;
      console.warn(`Не удалось подготовить миниатюру ${posterUrl}: ${error instanceof Error ? error.message : String(error)}`);
    }
  });

  if (Date.now() >= deadlineAt) {
    skipped += snapshot.films.filter((film) => film.posterUrl && isFlakyPoster(film.posterUrl) && !fallbackByUrl.has(film.posterUrl)).length;
  }

  for (const cinema of snapshot.cinemas) {
    for (const film of cinema.films) {
      if (!film.posterUrl) {
        film.posterFallbackUrl = film.posterFallbackUrl ?? null;
        continue;
      }
      film.posterFallbackUrl =
        fallbackByUrl.get(film.posterUrl) ??
        restored.get(film.posterUrl) ??
        film.posterFallbackUrl ??
        null;
    }
  }
  for (const film of snapshot.films) {
    if (!film.posterUrl) {
      film.posterFallbackUrl = film.posterFallbackUrl ?? null;
      continue;
    }
    const alternate = alternatePosterUrl(snapshot, film.key, film.posterUrl);
    film.posterFallbackUrl =
      fallbackByUrl.get(film.posterUrl) ??
      restored.get(film.posterUrl) ??
      restored.get(`key:${film.key}`) ??
      film.posterFallbackUrl ??
      alternate ??
      null;
  }

  return { bundled, failed, checked: filmsNeedingFallback.length, reused, skipped };
}
