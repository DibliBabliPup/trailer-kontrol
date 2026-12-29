import fs from "node:fs/promises";
import path from "node:path";
import { CINEMAS } from "./cinemas.ts";
import { buildSnapshot } from "./group.ts";
import { fetchJson } from "./http.ts";
import { isUsableSnapshot, mergeScanResults } from "./merge.ts";
import { attachPosterFallbacks } from "./posters.ts";
import { scanCinemas } from "./scraper.ts";
import type { ScanSnapshot } from "./types.ts";

const DEFAULT_LIVE_DATA_URL = "https://diblibablipup.github.io/trailer-kontrol/data/scan.json";

async function readJsonFile(filePath: string): Promise<ScanSnapshot | null> {
  try {
    const raw = await fs.readFile(filePath, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    return isUsableSnapshot(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

async function loadPreviousSnapshot(): Promise<ScanSnapshot | null> {
  const localPath = process.env.PREVIOUS_SNAPSHOT;
  if (localPath) {
    const local = await readJsonFile(localPath);
    if (local) {
      console.log(`Загружен предыдущий снимок из ${localPath}`);
      return local;
    }
  }

  const liveUrl = process.env.LIVE_DATA_URL || DEFAULT_LIVE_DATA_URL;
  const live = await fetchJson<unknown>(liveUrl, 15_000);
  if (isUsableSnapshot(live)) {
    console.log(`Загружен предыдущий опубликованный снимок: ${liveUrl}`);
    return live;
  }
  console.log("Предыдущий опубликованный снимок недоступен, продолжаем без него.");
  return null;
}

async function writeSnapshot(snapshot: ScanSnapshot, target: string): Promise<void> {
  await fs.mkdir(path.dirname(target), { recursive: true });
  const temp = `${target}.tmp`;
  await fs.writeFile(temp, JSON.stringify(snapshot), "utf8");
  await fs.rename(temp, target);
}

async function main(): Promise<void> {
  const deep = process.argv.includes("--deep");
  const started = Date.now();
  const outFile = process.env.SCAN_OUT || path.join(process.cwd(), "public", "data", "scan.json");
  const postersDir = process.env.POSTERS_DIR || path.join(process.cwd(), "public", "posters");

  console.log(`Сканирование ${CINEMAS.length} кинотеатров${deep ? " с глубокой проверкой" : ""}...`);
  const previous = await loadPreviousSnapshot();
  const fresh = await scanCinemas(CINEMAS, {
    concurrency: 6,
    deep,
    onSiteDone: (result) => {
      const mark = result.status === "ok" ? "OK" : "ERR";
      console.log(
        `[${mark}] ${result.name} (${result.city}) — фильмов: ${result.films.length}, без трейлера: ${result.missingTrailerCount}${
          result.error ? `, ошибка: ${result.error}` : ""
        }`,
      );
    },
  });

  const merged = mergeScanResults(fresh, previous);
  const scannedAt = new Date().toISOString();
  const snapshot = buildSnapshot(merged, Date.now() - started, scannedAt);
  const liveDataUrl = process.env.LIVE_DATA_URL || DEFAULT_LIVE_DATA_URL;
  const liveBaseUrl = liveDataUrl.replace(/\/data\/scan\.json(?:\?.*)?$/, "/");
  const posters = await attachPosterFallbacks(snapshot, postersDir, {
    previous,
    liveBaseUrl,
  });
  await writeSnapshot(snapshot, outFile);

  const summary = {
    scannedAt: snapshot.scannedAt,
    ok: snapshot.okCount,
    stale: snapshot.staleCount,
    errors: snapshot.errorCount,
    films: snapshot.filmCount,
    cards: snapshot.cardCount,
    missing: snapshot.missingCardCount,
    durationMs: snapshot.durationMs,
    posters,
    sites: snapshot.cinemas.map((cinema) => ({
      id: cinema.cinemaId,
      name: cinema.name,
      city: cinema.city,
      status: cinema.status,
      films: cinema.films.length,
      missing: cinema.missingTrailerCount,
      lastSuccessAt: cinema.lastSuccessAt,
      error: cinema.error,
      host: cinema.baseUrl,
    })),
  };
  console.log(JSON.stringify(summary, null, 2));

  if (snapshot.okCount === 0 && snapshot.staleCount === 0) {
    console.error("Ни один кинотеатр не удалось проверить, и нет предыдущих данных.");
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
