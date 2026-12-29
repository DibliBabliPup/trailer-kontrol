import type { CinemaScanResult, ScanSnapshot } from "./types.ts";

function previousSuccessAt(cinema: CinemaScanResult): string | null {
  return cinema.lastSuccessAt ?? (cinema.status === "ok" || cinema.films.length > 0 ? cinema.checkedAt : null);
}

export function mergeCinemaResult(fresh: CinemaScanResult, previous: CinemaScanResult | undefined): CinemaScanResult {
  if (fresh.status === "ok" && fresh.films.length > 0) {
    return {
      ...fresh,
      lastSuccessAt: fresh.lastSuccessAt ?? fresh.checkedAt,
      lastAttemptAt: fresh.lastAttemptAt ?? fresh.checkedAt,
    };
  }

  const attemptedAt = fresh.lastAttemptAt ?? fresh.checkedAt ?? new Date().toISOString();
  if (previous && previous.films.length > 0) {
    const lastSuccessAt = previousSuccessAt(previous);
    return {
      ...previous,
      name: fresh.name,
      city: fresh.city,
      baseUrl: fresh.baseUrl,
      unicodeUrl: fresh.unicodeUrl,
      status: "stale",
      error: fresh.error || "Не удалось обновить",
      checkedAt: lastSuccessAt,
      lastSuccessAt,
      lastAttemptAt: attemptedAt,
      durationMs: fresh.durationMs,
    };
  }

  return {
    ...fresh,
    status: "error",
    films: [],
    nowCount: 0,
    soonCount: 0,
    missingTrailerCount: 0,
    lastSuccessAt: null,
    lastAttemptAt: attemptedAt,
    checkedAt: attemptedAt,
  };
}

export function mergeScanResults(
  freshResults: CinemaScanResult[],
  previous: ScanSnapshot | null,
): CinemaScanResult[] {
  const previousById = new Map((previous?.cinemas ?? []).map((cinema) => [cinema.cinemaId, cinema]));
  return freshResults.map((result) => mergeCinemaResult(result, previousById.get(result.cinemaId)));
}

export function isUsableSnapshot(value: unknown): value is ScanSnapshot {
  if (!value || typeof value !== "object") return false;
  const snapshot = value as ScanSnapshot;
  return Array.isArray(snapshot.cinemas) && Array.isArray(snapshot.films);
}
