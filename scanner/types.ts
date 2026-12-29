export type FilmSection = "now" | "soon";

export type CinemaStatus = "ok" | "stale" | "error" | "pending" | "scanning";

export interface CinemaConfig {
  id: string;
  name: string;
  city: string;
  baseUrl: string;
  unicodeUrl: string;
  punycodeHost: string | null;
}

export interface FilmCard {
  cinemaId: string;
  filmbaseId: number;
  title: string;
  titleRaw: string;
  kinopoiskId: number | null;
  section: FilmSection;
  posterUrl: string | null;
  posterFallbackUrl?: string | null;
  filmUrl: string;
  hasTrailer: boolean;
  trailerUrl: string | null;
  trailerUrlLq: string | null;
  source: "listing" | "film-page";
}

export interface CinemaScanResult {
  cinemaId: string;
  name: string;
  city: string;
  baseUrl: string;
  unicodeUrl: string;
  status: CinemaStatus;
  error: string | null;
  checkedAt: string | null;
  lastSuccessAt: string | null;
  lastAttemptAt: string | null;
  durationMs: number | null;
  films: FilmCard[];
  nowCount: number;
  soonCount: number;
  missingTrailerCount: number;
  sourcePages: string[];
}

export interface GroupedCinemaRef {
  cinemaId: string;
  cinemaName: string;
  city: string;
  filmbaseId: number;
  filmUrl: string;
  section: FilmSection;
  hasTrailer: boolean;
  trailerUrl: string | null;
  title: string;
}

export interface GroupedFilm {
  key: string;
  title: string;
  kinopoiskId: number | null;
  posterUrl: string | null;
  posterFallbackUrl?: string | null;
  section: FilmSection;
  cinemaCount: number;
  missingCount: number;
  hasTrailerEverywhere: boolean;
  missing: GroupedCinemaRef[];
  present: GroupedCinemaRef[];
  cinemas: GroupedCinemaRef[];
}

export interface ScanSnapshot {
  scannedAt: string | null;
  durationMs: number | null;
  cinemaCount: number;
  filmCount: number;
  cardCount: number;
  missingCardCount: number;
  okCount: number;
  staleCount: number;
  errorCount: number;
  cinemas: CinemaScanResult[];
  films: GroupedFilm[];
}
