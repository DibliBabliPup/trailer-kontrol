import type { CinemaConfig, CinemaScanResult, FilmCard, FilmSection } from "./types.ts";
import { fetchText, remainingMs } from "./http.ts";
import {
  absoluteUrl,
  cleanTitle,
  extractJsonAfter,
  extractNextFlight,
  parseKinopoiskId,
  toAsciiUrl,
  trailerFromFilmPage,
  trailerFromVideo,
} from "./parse.ts";

const PAGE_TIMEOUT_MS = 10_000;
const FILM_TIMEOUT_MS = 8_000;
const CINEMA_ATTEMPTS = 2;
const CINEMA_BUDGET_MS = 28_000;

interface RawListingFilm {
  filmbase_id?: unknown;
  kinopoisk_id?: unknown;
  title?: unknown;
  name?: unknown;
  name_raw?: unknown;
  movie_name?: unknown;
  movie_name_db?: unknown;
  preview?: unknown;
  preview_big?: unknown;
  movie_image_path_big?: unknown;
  movie_image_path_middle?: unknown;
  video?: unknown;
  trailers?: unknown;
}

function filmTitle(raw: RawListingFilm): string {
  return (
    cleanTitle(raw.title) ||
    cleanTitle(raw.movie_name) ||
    cleanTitle(raw.name_raw) ||
    cleanTitle(raw.movie_name_db) ||
    cleanTitle(raw.name) ||
    "Без названия"
  );
}

function filmPoster(cinema: CinemaConfig, raw: RawListingFilm): string | null {
  return (
    absoluteUrl(cinema.baseUrl, raw.movie_image_path_big) ||
    absoluteUrl(cinema.baseUrl, raw.preview) ||
    absoluteUrl(cinema.baseUrl, raw.preview_big) ||
    absoluteUrl(cinema.baseUrl, raw.movie_image_path_middle)
  );
}

function toCard(
  cinema: CinemaConfig,
  raw: RawListingFilm,
  section: FilmSection,
): FilmCard | null {
  const filmbaseId = Number(raw.filmbase_id);
  if (!Number.isFinite(filmbaseId) || filmbaseId <= 0) return null;

  const trailer = trailerFromVideo(raw.video ?? raw.trailers);
  const title = filmTitle(raw);
  const filmUrl = `${cinema.unicodeUrl.replace(/\/$/, "")}/filmbase/${filmbaseId}/`;

  return {
    cinemaId: cinema.id,
    filmbaseId,
    title,
    titleRaw: title,
    kinopoiskId: parseKinopoiskId(raw.kinopoisk_id),
    section,
    posterUrl: filmPoster(cinema, raw),
    posterFallbackUrl: null,
    filmUrl,
    hasTrailer: trailer.hasTrailer,
    trailerUrl: trailer.hq || trailer.lq,
    trailerUrlLq: trailer.lq,
    source: "listing",
  };
}

function uniqueCards(cards: FilmCard[]): FilmCard[] {
  const seen = new Set<string>();
  const result: FilmCard[] = [];
  for (const card of cards) {
    const key = `${card.section}:${card.filmbaseId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(card);
  }
  return result;
}

function parseHomepage(cinema: CinemaConfig, html: string): FilmCard[] | null {
  const flight = extractNextFlight(html);
  if (!flight) return null;
  const now = extractJsonAfter<RawListingFilm[]>(flight, '"daySchedule":');
  const soon = extractJsonAfter<RawListingFilm[]>(flight, '"soonFilms":');
  if (!now && !soon) return null;

  const cards: FilmCard[] = [];
  for (const item of now ?? []) {
    const card = toCard(cinema, item, "now");
    if (card) cards.push(card);
  }
  const nowIds = new Set(cards.map((card) => card.filmbaseId));
  for (const item of soon ?? []) {
    const card = toCard(cinema, item, "soon");
    if (card && !nowIds.has(card.filmbaseId)) cards.push(card);
  }
  return uniqueCards(cards);
}

function parseAffiche(cinema: CinemaConfig, html: string, section: FilmSection): FilmCard[] | null {
  const flight = extractNextFlight(html);
  if (!flight) return null;
  const list = extractJsonAfter<RawListingFilm[]>(flight, '"afficheList":');
  if (!list) return null;
  return uniqueCards(
    list
      .map((item) => toCard(cinema, item, section))
      .filter((card): card is FilmCard => Boolean(card)),
  );
}

async function loadListing(
  cinema: CinemaConfig,
  deadlineAt: number,
): Promise<{ cards: FilmCard[]; pages: string[] }> {
  const homeUrl = toAsciiUrl(`${cinema.baseUrl.replace(/\/$/, "")}/`);
  try {
    const home = await fetchText(homeUrl, PAGE_TIMEOUT_MS, 1, deadlineAt);
    const cards = parseHomepage(cinema, home.text);
    if (cards && cards.length > 0) {
      return { cards, pages: ["/"] };
    }
  } catch (error) {
    if (!(error instanceof Error)) throw error;
  }

  const scheduleUrl = toAsciiUrl(`${cinema.baseUrl.replace(/\/$/, "")}/schedule/`);
  try {
    const schedule = await fetchText(scheduleUrl, PAGE_TIMEOUT_MS, 1, deadlineAt);
    const cards = parseHomepage(cinema, schedule.text);
    if (cards && cards.length > 0) {
      return { cards, pages: ["/schedule/"] };
    }
  } catch {
    // Fall through to affiche pages.
  }

  const nowUrl = toAsciiUrl(`${cinema.baseUrl.replace(/\/$/, "")}/affiche/`);
  const soonUrl = toAsciiUrl(`${cinema.baseUrl.replace(/\/$/, "")}/affiche/soon/`);
  const [nowPage, soonPage] = await Promise.all([
    fetchText(nowUrl, PAGE_TIMEOUT_MS, 1, deadlineAt),
    fetchText(soonUrl, PAGE_TIMEOUT_MS, 1, deadlineAt),
  ]);
  const nowCards = parseAffiche(cinema, nowPage.text, "now") ?? [];
  const soonCards = parseAffiche(cinema, soonPage.text, "soon") ?? [];
  const nowIds = new Set(nowCards.map((card) => card.filmbaseId));
  const cards = uniqueCards([...nowCards, ...soonCards.filter((card) => !nowIds.has(card.filmbaseId))]);
  if (cards.length === 0) {
    throw new Error("Не удалось извлечь карточки «Сейчас в кино» и «Скоро в кино»");
  }
  return { cards, pages: ["/affiche/", "/affiche/soon/"] };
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
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, () => run());
  await Promise.all(runners);
  return results;
}

async function deepVerify(cinema: CinemaConfig, cards: FilmCard[]): Promise<FilmCard[]> {
  return mapPool(cards, 4, async (card) => {
    const url = toAsciiUrl(`${cinema.baseUrl.replace(/\/$/, "")}/filmbase/${card.filmbaseId}/`);
    try {
      const page = await fetchText(url, FILM_TIMEOUT_MS, 0);
      const verified = trailerFromFilmPage(page.text);
      return {
        ...card,
        title: verified.title || card.title,
        posterUrl: verified.posterUrl || card.posterUrl,
        hasTrailer: verified.hasTrailer,
        trailerUrl: verified.trailerUrl || card.trailerUrl,
        source: "film-page" as const,
      };
    } catch {
      return card;
    }
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function cinemaTimeoutResult(cinema: CinemaConfig, started: number, attemptedAt: string): CinemaScanResult {
  return {
    cinemaId: cinema.id,
    name: cinema.name,
    city: cinema.city,
    baseUrl: cinema.baseUrl,
    unicodeUrl: cinema.unicodeUrl,
    status: "error",
    error: `Таймаут проверки ${CINEMA_BUDGET_MS} мс`,
    checkedAt: attemptedAt,
    lastSuccessAt: null,
    lastAttemptAt: attemptedAt,
    durationMs: Date.now() - started,
    films: [],
    nowCount: 0,
    soonCount: 0,
    missingTrailerCount: 0,
    sourcePages: [],
  };
}

async function scanCinemaOnce(cinema: CinemaConfig, deep = false, deadlineAt = Date.now() + CINEMA_BUDGET_MS): Promise<CinemaScanResult> {
  const started = Date.now();
  const attemptedAt = new Date().toISOString();
  try {
    if ((remainingMs(deadlineAt) ?? CINEMA_BUDGET_MS) <= 250) {
      throw new Error(`Таймаут проверки ${CINEMA_BUDGET_MS} мс`);
    }
    const listing = await loadListing(cinema, deadlineAt);
    if (listing.cards.length === 0) {
      throw new Error("Сайт вернул пустой список фильмов");
    }
    const films = deep ? await deepVerify(cinema, listing.cards) : listing.cards;
    if (films.length === 0) {
      throw new Error("Сайт вернул пустой список фильмов");
    }
    const nowCount = films.filter((film) => film.section === "now").length;
    const soonCount = films.filter((film) => film.section === "soon").length;
    const missingTrailerCount = films.filter((film) => !film.hasTrailer).length;
    return {
      cinemaId: cinema.id,
      name: cinema.name,
      city: cinema.city,
      baseUrl: cinema.baseUrl,
      unicodeUrl: cinema.unicodeUrl,
      status: "ok",
      error: null,
      checkedAt: attemptedAt,
      lastSuccessAt: attemptedAt,
      lastAttemptAt: attemptedAt,
      durationMs: Date.now() - started,
      films,
      nowCount,
      soonCount,
      missingTrailerCount,
      sourcePages: listing.pages,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      cinemaId: cinema.id,
      name: cinema.name,
      city: cinema.city,
      baseUrl: cinema.baseUrl,
      unicodeUrl: cinema.unicodeUrl,
      status: "error",
      error: message,
      checkedAt: attemptedAt,
      lastSuccessAt: null,
      lastAttemptAt: attemptedAt,
      durationMs: Date.now() - started,
      films: [],
      nowCount: 0,
      soonCount: 0,
      missingTrailerCount: 0,
      sourcePages: [],
    };
  }
}

export async function scanCinema(cinema: CinemaConfig, deep = false): Promise<CinemaScanResult> {
  const started = Date.now();
  const attemptedAt = new Date().toISOString();
  const deadlineAt = started + CINEMA_BUDGET_MS;

  const run = async (): Promise<CinemaScanResult> => {
    let last = await scanCinemaOnce(cinema, deep, deadlineAt);
    for (let attempt = 1; attempt < CINEMA_ATTEMPTS && last.status !== "ok"; attempt += 1) {
      if ((remainingMs(deadlineAt) ?? 0) <= 800) break;
      await sleep(400 * attempt);
      last = await scanCinemaOnce(cinema, deep, deadlineAt);
    }
    if (last.status !== "ok" && Date.now() - started >= CINEMA_BUDGET_MS) {
      return cinemaTimeoutResult(cinema, started, attemptedAt);
    }
    return last;
  };

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      run(),
      new Promise<CinemaScanResult>((resolve) => {
        timer = setTimeout(() => resolve(cinemaTimeoutResult(cinema, started, attemptedAt)), CINEMA_BUDGET_MS);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function scanCinemas(
  cinemas: CinemaConfig[],
  options: {
    concurrency?: number;
    deep?: boolean;
    onSiteStart?: (cinema: CinemaConfig) => void;
    onSiteDone?: (result: CinemaScanResult) => void;
  } = {},
): Promise<CinemaScanResult[]> {
  const concurrency = options.concurrency ?? 6;
  return mapPool(cinemas, concurrency, async (cinema) => {
    options.onSiteStart?.(cinema);
    const result = await scanCinema(cinema, options.deep ?? false);
    options.onSiteDone?.(result);
    return result;
  });
}
