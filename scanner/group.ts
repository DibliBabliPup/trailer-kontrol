import type { CinemaScanResult, FilmCard, GroupedCinemaRef, GroupedFilm, ScanSnapshot } from "./types.ts";
import { CINEMAS } from "./cinemas.ts";
import { normalizeTitle } from "./parse.ts";

function posterScore(url: string): number {
  let score = 1;
  if (url.includes("/upload/filmbase/posters/")) score = 3;
  else if (url.includes("/upload/")) score = 2;
  try {
    if (new URL(url).hostname === "kinomaxtomsk.ru") score -= 4;
  } catch {
    // Keep the path-based score when the poster URL is not absolute.
  }
  return score;
}

function pickTitle(cards: FilmCard[]): string {
  const counts = new Map<string, number>();
  for (const card of cards) {
    counts.set(card.title, (counts.get(card.title) ?? 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], "ru"))[0]?.[0] ?? "Без названия";
}

function toRef(card: FilmCard, cinemaName: string, city: string): GroupedCinemaRef {
  return {
    cinemaId: card.cinemaId,
    cinemaName,
    city,
    filmbaseId: card.filmbaseId,
    filmUrl: card.filmUrl,
    section: card.section,
    hasTrailer: card.hasTrailer,
    trailerUrl: card.trailerUrl,
    title: card.title,
  };
}

export function groupFilms(cinemas: CinemaScanResult[]): GroupedFilm[] {
  const cinemaMeta = new Map(cinemas.map((cinema) => [cinema.cinemaId, cinema]));
  const cards = cinemas.flatMap((cinema) => cinema.films);

  const titleToKinopoisk = new Map<string, number>();
  for (const card of cards) {
    if (!card.kinopoiskId) continue;
    const normalized = normalizeTitle(card.title);
    if (normalized && !titleToKinopoisk.has(normalized)) {
      titleToKinopoisk.set(normalized, card.kinopoiskId);
    }
  }

  const groups = new Map<string, FilmCard[]>();
  for (const card of cards) {
    const normalized = normalizeTitle(card.title);
    const kinopoiskId = card.kinopoiskId ?? titleToKinopoisk.get(normalized) ?? null;
    const key = kinopoiskId ? `kp:${kinopoiskId}` : `title:${normalized || card.filmbaseId}`;
    const list = groups.get(key) ?? [];
    list.push(card);
    groups.set(key, list);
  }

  const films: GroupedFilm[] = [];
  for (const [key, groupCards] of groups) {
    const refs = groupCards.map((card) => {
      const cinema = cinemaMeta.get(card.cinemaId);
      return toRef(card, cinema?.name ?? card.cinemaId, cinema?.city ?? "");
    });
    refs.sort((a, b) => `${a.cinemaName} ${a.city}`.localeCompare(`${b.cinemaName} ${b.city}`, "ru"));
    const missing = refs.filter((ref) => !ref.hasTrailer);
    const present = refs.filter((ref) => ref.hasTrailer);
    const kinopoiskId = groupCards.find((card) => card.kinopoiskId)?.kinopoiskId ?? null;
    const posterCandidates = groupCards
      .filter((card) => card.posterUrl)
      .sort((a, b) => posterScore(b.posterUrl ?? "") - posterScore(a.posterUrl ?? ""));
    const posterUrl = posterCandidates[0]?.posterUrl ?? null;
    const alternatePosterUrl =
      posterCandidates.find((card) => card.posterUrl && card.posterUrl !== posterUrl)?.posterUrl ?? null;
    const posterFallbackUrl =
      posterCandidates.find((card) => card.posterFallbackUrl)?.posterFallbackUrl ??
      alternatePosterUrl ??
      posterCandidates[0]?.posterFallbackUrl ??
      null;
    const section = groupCards.some((card) => card.section === "now") ? "now" : "soon";

    films.push({
      key,
      title: pickTitle(groupCards),
      kinopoiskId,
      posterUrl,
      posterFallbackUrl,
      section,
      cinemaCount: refs.length,
      missingCount: missing.length,
      hasTrailerEverywhere: missing.length === 0,
      missing,
      present,
      cinemas: refs,
    });
  }

  films.sort((a, b) => b.missingCount - a.missingCount || a.title.localeCompare(b.title, "ru"));
  return films;
}

export function buildSnapshot(
  cinemas: CinemaScanResult[],
  durationMs: number | null,
  scannedAt = new Date().toISOString(),
): ScanSnapshot {
  const films = groupFilms(cinemas);
  const cardCount = cinemas.reduce((sum, cinema) => sum + cinema.films.length, 0);
  const missingCardCount = cinemas.reduce((sum, cinema) => sum + cinema.missingTrailerCount, 0);

  return {
    scannedAt,
    durationMs,
    cinemaCount: CINEMAS.length,
    filmCount: films.length,
    cardCount,
    missingCardCount,
    okCount: cinemas.filter((cinema) => cinema.status === "ok").length,
    staleCount: cinemas.filter((cinema) => cinema.status === "stale").length,
    errorCount: cinemas.filter((cinema) => cinema.status === "error").length,
    cinemas,
    films,
  };
}

export function emptyCinemaResults(): CinemaScanResult[] {
  return CINEMAS.map((cinema) => ({
    cinemaId: cinema.id,
    name: cinema.name,
    city: cinema.city,
    baseUrl: cinema.baseUrl,
    unicodeUrl: cinema.unicodeUrl,
    status: "pending",
    error: null,
    checkedAt: null,
    lastSuccessAt: null,
    lastAttemptAt: null,
    durationMs: null,
    films: [],
    nowCount: 0,
    soonCount: 0,
    missingTrailerCount: 0,
    sourcePages: [],
  }));
}
