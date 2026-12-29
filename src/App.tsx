import { useEffect, useMemo, useRef, useState } from "react";
import { SCAN_HELPER_URL } from "./config";
import type { GroupedCinemaRef, GroupedFilm, ScanSnapshot } from "./types";

type ViewMode = "films" | "cinemas";
type StatusFilter = "missing" | "all" | "complete";
type SectionFilter = "all" | "now" | "soon";

const DATA_REFRESH_MS = 5 * 60 * 1000;
const STALE_AFTER_MS = 3 * 60 * 60 * 1000;
const SCAN_POLL_MS = 10_000;
const SCAN_WAIT_MS = 5 * 60 * 1000;

type HelperRefreshResponse = {
  ok?: boolean;
  running?: boolean;
  started?: boolean;
  skipped?: boolean;
  error?: string;
};

function assetUrl(relativePath: string): string {
  return new URL(relativePath, document.baseURI).toString();
}

function placeholderUrl(): string {
  return assetUrl("poster-placeholder.svg");
}

function formatWhen(value: string | null | undefined): string {
  if (!value) return "ещё не проверяли";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "ещё не проверяли";
  return new Intl.DateTimeFormat("ru-RU", {
    day: "numeric",
    month: "long",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
}

function cinemaLabel(name: string, city: string): string {
  return `${name} · ${city}`;
}

function cinemaStatusLabel(status: string): string {
  if (status === "ok") return "Готово";
  if (status === "stale") return "не удалось обновить";
  if (status === "error") return "Ошибка";
  if (status === "scanning") return "Проверка";
  return "Ожидание";
}

function Poster({
  src,
  fallbackSrc,
  alt,
}: {
  src: string | null;
  fallbackSrc?: string | null;
  alt: string;
}) {
  const [stage, setStage] = useState<"primary" | "fallback" | "placeholder">(src ? "primary" : "placeholder");
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    setStage(src ? "primary" : fallbackSrc ? "fallback" : "placeholder");
    setLoaded(false);
  }, [src, fallbackSrc]);

  const current =
    stage === "primary" && src
      ? src
      : stage === "fallback" && fallbackSrc
        ? assetUrl(fallbackSrc.replace(/^\.\//, ""))
        : placeholderUrl();

  return (
    <div className="poster-wrap">
      <img className="poster poster-fallback" src={placeholderUrl()} alt="" aria-hidden="true" />
      {stage !== "placeholder" ? (
        <img
          className={`poster poster-real ${loaded ? "is-loaded" : ""}`}
          src={current}
          alt={alt}
          referrerPolicy="no-referrer"
          onError={() => {
            setLoaded(false);
            if (stage === "primary" && fallbackSrc) {
              setStage("fallback");
              return;
            }
            setStage("placeholder");
          }}
          onLoad={(event) => {
            if (event.currentTarget.naturalWidth === 0) {
              setLoaded(false);
              if (stage === "primary" && fallbackSrc) {
                setStage("fallback");
                return;
              }
              setStage("placeholder");
              return;
            }
            setLoaded(true);
          }}
        />
      ) : null}
    </div>
  );
}

function missingChecklist(snapshot: ScanSnapshot): string {
  const lines = ["Фильмы без трейлера", ""];
  const films = snapshot.films.filter((film) => film.missingCount > 0);
  if (films.length === 0) {
    return "Все карточки в мониторинге уже с трейлерами.";
  }
  for (const film of films) {
    lines.push(`${film.title} — нет трейлера: ${film.missingCount} из ${film.cinemaCount}`);
    for (const item of film.missing) {
      lines.push(`- ${cinemaLabel(item.cinemaName, item.city)}: ${item.filmUrl}`);
    }
    lines.push("");
  }
  return lines.join("\n").trim();
}

async function loadSnapshot(): Promise<ScanSnapshot> {
  const url = new URL("data/scan.json", document.baseURI);
  url.searchParams.set("t", String(Date.now()));
  const response = await fetch(url, { cache: "no-store" });
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}`);
  }
  return (await response.json()) as ScanSnapshot;
}

function helperUrl(action?: "refresh"): string {
  const url = new URL(SCAN_HELPER_URL);
  if (action) url.searchParams.set("action", action);
  url.searchParams.set("t", String(Date.now()));
  return url.toString();
}

async function requestScanRefresh(): Promise<HelperRefreshResponse> {
  const response = await fetch(helperUrl("refresh"), { method: "GET", redirect: "follow" });
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}`);
  }
  return (await response.json()) as HelperRefreshResponse;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    window.setTimeout(resolve, ms);
  });
}

function isNewerScan(next: string | null | undefined, current: string | null | undefined): boolean {
  if (!next) return false;
  if (!current) return true;
  return next !== current;
}

export default function App() {
  const [snapshot, setSnapshot] = useState<ScanSnapshot | null>(null);
  const [view, setView] = useState<ViewMode>("films");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("missing");
  const [sectionFilter, setSectionFilter] = useState<SectionFilter>("all");
  const [cinemaId, setCinemaId] = useState("all");
  const [query, setQuery] = useState("");
  const [selectedFilm, setSelectedFilm] = useState<GroupedFilm | null>(null);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [checking, setChecking] = useState(false);
  const [checkNote, setCheckNote] = useState<string | null>(null);
  const snapshotRef = useRef<ScanSnapshot | null>(null);
  const checkAbortRef = useRef(false);

  snapshotRef.current = snapshot;

  function applySnapshot(data: ScanSnapshot) {
    setSnapshot(data);
    setError(null);
    setSelectedFilm((current) => {
      if (!current) return current;
      return data.films.find((film) => film.key === current.key) ?? current;
    });
  }

  useEffect(() => {
    let cancelled = false;

    const refresh = () => {
      loadSnapshot()
        .then((data) => {
          if (cancelled) return;
          applySnapshot(data);
        })
        .catch(() => {
          if (!cancelled) setError("Не удалось загрузить данные проверки");
        });
    };

    refresh();
    const refreshTimer = window.setInterval(refresh, DATA_REFRESH_MS);
    const clockTimer = window.setInterval(() => setNow(Date.now()), 60_000);
    const onVisible = () => {
      if (document.visibilityState === "visible") refresh();
    };
    document.addEventListener("visibilitychange", onVisible);

    return () => {
      cancelled = true;
      checkAbortRef.current = true;
      window.clearInterval(refreshTimer);
      window.clearInterval(clockTimer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, []);

  const films = useMemo(() => {
    const list = snapshot?.films ?? [];
    const needle = query.trim().toLowerCase();
    return list
      .filter((film) => {
        if (sectionFilter !== "all") {
          const inSection = film.cinemas.some((item) => item.section === sectionFilter);
          if (!inSection) return false;
        }
        if (cinemaId !== "all" && !film.cinemas.some((item) => item.cinemaId === cinemaId)) {
          return false;
        }
        if (needle && !film.title.toLowerCase().includes(needle)) return false;
        if (cinemaId !== "all") {
          const local = film.cinemas.find((item) => item.cinemaId === cinemaId);
          if (!local) return false;
          if (statusFilter === "missing" && local.hasTrailer) return false;
          if (statusFilter === "complete" && !local.hasTrailer) return false;
          return true;
        }
        if (statusFilter === "missing" && film.missingCount === 0) return false;
        if (statusFilter === "complete" && film.missingCount > 0) return false;
        return true;
      })
      .sort((a, b) => b.missingCount - a.missingCount || a.title.localeCompare(b.title, "ru"));
  }, [snapshot, statusFilter, sectionFilter, cinemaId, query]);

  const cinemas = snapshot?.cinemas ?? [];
  const scannedAtMs = snapshot?.scannedAt ? new Date(snapshot.scannedAt).getTime() : NaN;
  const dataIsOld = Number.isFinite(scannedAtMs) && now - scannedAtMs > STALE_AFTER_MS;
  const staleCinemas = cinemas.filter((cinema) => cinema.status === "stale" || cinema.status === "error");

  async function copyMissing() {
    if (!snapshot) return;
    await navigator.clipboard.writeText(missingChecklist(snapshot));
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1800);
  }

  async function waitForFreshScan(previousScannedAt: string | null): Promise<ScanSnapshot | null> {
    const deadline = Date.now() + SCAN_WAIT_MS;
    while (!checkAbortRef.current && Date.now() < deadline) {
      await sleep(SCAN_POLL_MS);
      if (checkAbortRef.current) return null;
      try {
        const data = await loadSnapshot();
        if (isNewerScan(data.scannedAt, previousScannedAt)) {
          return data;
        }
      } catch {
        // Keep polling until the timeout; a single miss should not stop the check.
      }
    }
    return null;
  }

  async function checkNow() {
    if (checking) return;
    checkAbortRef.current = false;
    setChecking(true);
    setCheckNote(null);

    const previousScannedAt = snapshotRef.current?.scannedAt ?? null;

    try {
      const result = await requestScanRefresh();
      if (!result.ok) {
        setCheckNote("Не получилось запустить проверку. Попробуйте чуть позже.");
        return;
      }

      if (result.skipped) {
        try {
          const latest = await loadSnapshot();
          if (isNewerScan(latest.scannedAt, previousScannedAt)) {
            applySnapshot(latest);
            setCheckNote(null);
          } else {
            setCheckNote("Данные только что обновлялись.");
          }
        } catch {
          setCheckNote("Данные только что обновлялись.");
        }
        return;
      }

      if (result.running || result.started) {
        const fresh = await waitForFreshScan(previousScannedAt);
        if (checkAbortRef.current) return;
        if (fresh) {
          applySnapshot(fresh);
          setCheckNote(null);
        } else {
          setCheckNote("Проверка ещё идёт. Данные появятся на странице, как только она закончится.");
        }
        return;
      }

      setCheckNote("Не получилось запустить проверку. Попробуйте чуть позже.");
    } catch {
      setCheckNote("Не получилось связаться с проверкой. Попробуйте чуть позже.");
    } finally {
      if (!checkAbortRef.current) setChecking(false);
    }
  }

  function openCinema(id: string) {
    setCinemaId(id);
    setView("films");
    setStatusFilter("all");
  }

  return (
    <div className="app">
      <header className="header">
        <div className="header-main">
          <div>
            <p className="eyebrow">Онлайн-мониторинг 24 сайтов</p>
            <h1>Контроллер трейлеров</h1>
          </div>
          <div className="header-actions">
            <button className="btn primary" onClick={checkNow} disabled={checking}>
              {checking ? "Идёт проверка…" : "Проверить сейчас"}
            </button>
            <button className="btn ghost" onClick={copyMissing} disabled={!snapshot}>
              {copied ? "Список скопирован" : "Скопировать список без трейлеров"}
            </button>
          </div>
        </div>

        <p className="update-note">
          Данные обновляются автоматически примерно раз в час. Последнее обновление:{" "}
          <strong>{formatWhen(snapshot?.scannedAt ?? null)}</strong>
        </p>
        {checkNote ? (
          <p className="check-note" role="status">
            {checkNote}
          </p>
        ) : null}

        <section className="kpis">
          <article>
            <span>Кинотеатров</span>
            <strong>24</strong>
          </article>
          <article>
            <span>Фильмов в мониторинге</span>
            <strong>{snapshot?.filmCount ?? "—"}</strong>
          </article>
          <article>
            <span>Карточек без трейлера</span>
            <strong>{snapshot?.missingCardCount ?? "—"}</strong>
          </article>
          <article>
            <span>Последняя проверка</span>
            <strong className="kpi-time">{formatWhen(snapshot?.scannedAt ?? null)}</strong>
          </article>
        </section>
      </header>

      <div className="toolbar">
        <div className="segmented" role="tablist" aria-label="Режим просмотра">
          <button className={view === "films" ? "active" : ""} onClick={() => setView("films")}>
            По фильмам
          </button>
          <button className={view === "cinemas" ? "active" : ""} onClick={() => setView("cinemas")}>
            По кинотеатрам
          </button>
        </div>

        {view === "films" && (
          <div className="filters">
            <div className="pills">
              {(
                [
                  ["missing", "Без трейлера"],
                  ["all", "Все фильмы"],
                  ["complete", "Трейлер везде есть"],
                ] as const
              ).map(([id, label]) => (
                <button
                  key={id}
                  className={statusFilter === id ? "pill active" : "pill"}
                  onClick={() => setStatusFilter(id)}
                >
                  {label}
                </button>
              ))}
            </div>
            <div className="pills">
              {(
                [
                  ["all", "Все"],
                  ["now", "Сейчас в кино"],
                  ["soon", "Скоро в кино"],
                ] as const
              ).map(([id, label]) => (
                <button
                  key={id}
                  className={sectionFilter === id ? "pill active" : "pill"}
                  onClick={() => setSectionFilter(id)}
                >
                  {label}
                </button>
              ))}
            </div>
            <div className="filter-row">
              <select value={cinemaId} onChange={(event) => setCinemaId(event.target.value)}>
                <option value="all">Все кинотеатры</option>
                {cinemas.map((cinema) => (
                  <option key={cinema.cinemaId} value={cinema.cinemaId}>
                    {cinemaLabel(cinema.name, cinema.city)}
                  </option>
                ))}
              </select>
              <input
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder="Поиск по названию фильма"
              />
            </div>
          </div>
        )}
      </div>

      {error && <div className="banner error">{error}</div>}
      {dataIsOld ? (
        <div className="banner warn">
          Данные обновлялись больше трёх часов назад. Показана последняя сохранённая проверка.
        </div>
      ) : null}
      {staleCinemas.length > 0 ? (
        <div className="banner warn">
          Не удалось обновить {staleCinemas.length}{" "}
          {staleCinemas.length === 1 ? "кинотеатр" : staleCinemas.length < 5 ? "кинотеатра" : "кинотеатров"}. Для них
          показаны данные последней успешной проверки.
        </div>
      ) : null}

      {!snapshot && !error && <div className="empty">Загружаем последнюю проверку сайтов…</div>}

      {view === "films" && snapshot && (
        <section className="film-grid">
          {films.length === 0 ? (
            <div className="empty">По выбранным фильтрам фильмов нет.</div>
          ) : (
            films.map((film) => (
              <FilmCardView
                key={film.key}
                film={film}
                cinemaId={cinemaId}
                onOpen={() => setSelectedFilm(film)}
              />
            ))
          )}
        </section>
      )}

      {view === "cinemas" && (
        <section className="cinema-table">
          <div className="cinema-head">
            <span>Кинотеатр</span>
            <span>Статус</span>
            <span>В прокате</span>
            <span>Скоро</span>
            <span>Без трейлера</span>
            <span>Проверено</span>
          </div>
          {cinemas.map((cinema) => (
            <article
              key={cinema.cinemaId}
              className={`cinema-row ${cinema.missingTrailerCount > 0 ? "has-missing" : ""} ${
                cinema.status === "stale" || cinema.status === "error" ? "is-stale" : ""
              }`}
            >
              <button className="cinema-name" onClick={() => openCinema(cinema.cinemaId)}>
                <strong>{cinema.name}</strong>
                <span>{cinema.city}</span>
              </button>
              <span className={`status-dot ${cinema.status}`}>{cinemaStatusLabel(cinema.status)}</span>
              <span>
                <small className="stat-label">В прокате</small>
                {cinema.films.length ? cinema.nowCount : "—"}
              </span>
              <span>
                <small className="stat-label">Скоро</small>
                {cinema.films.length ? cinema.soonCount : "—"}
              </span>
              <span className={cinema.missingTrailerCount > 0 ? "missing-count" : ""}>
                <small className="stat-label">Без трейлера</small>
                {cinema.films.length ? cinema.missingTrailerCount : "—"}
              </span>
              <span>
                <small className="stat-label">Проверено</small>
                {formatWhen(cinema.lastSuccessAt ?? cinema.checkedAt)}
              </span>
            </article>
          ))}
        </section>
      )}

      {selectedFilm && <FilmDrawer film={selectedFilm} onClose={() => setSelectedFilm(null)} />}
    </div>
  );
}

function FilmCardView({
  film,
  cinemaId,
  onOpen,
}: {
  film: GroupedFilm;
  cinemaId: string;
  onOpen: () => void;
}) {
  const local = cinemaId !== "all" ? film.cinemas.find((item) => item.cinemaId === cinemaId) : null;
  const missing = local ? (local.hasTrailer ? [] : [local]) : film.missing;
  const missingCount = local ? (local.hasTrailer ? 0 : 1) : film.missingCount;
  const total = local ? 1 : film.cinemaCount;
  const visible = local ? [local] : film.cinemas;
  const hasNow = visible.some((item) => item.section === "now");
  const hasSoon = visible.some((item) => item.section === "soon");
  const sectionLabel = hasNow && hasSoon ? "В прокате и скоро" : hasNow ? "В прокате" : "Скоро";
  const sectionClass = hasNow ? "now" : "soon";

  return (
    <article className={`film-card ${missingCount > 0 ? "missing" : "ok"}`} onClick={onOpen}>
      <Poster src={film.posterUrl} fallbackSrc={film.posterFallbackUrl} alt={film.title} />
      <div className="film-body">
        <div className="film-top">
          <span className={`badge ${sectionClass}`}>{sectionLabel}</span>
          <span className={`pill-status ${missingCount > 0 ? "warn" : "good"}`}>
            {missingCount > 0 ? `Нет трейлера: ${missingCount} из ${total}` : "Трейлер везде есть"}
          </span>
        </div>
        <h2>{film.title}</h2>
        {missing.length > 0 ? (
          <ul className="missing-list">
            {missing.map((item) => (
              <li key={`${item.cinemaId}-${item.filmbaseId}`}>
                <a
                  href={item.filmUrl}
                  target="_blank"
                  rel="noreferrer"
                  onClick={(event) => event.stopPropagation()}
                >
                  {cinemaLabel(item.cinemaName, item.city)}
                </a>
              </li>
            ))}
          </ul>
        ) : (
          <p className="ok-note">Во всех найденных карточках трейлер на месте.</p>
        )}
      </div>
    </article>
  );
}

function FilmDrawer({ film, onClose }: { film: GroupedFilm; onClose: () => void }) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <div className="drawer-backdrop" onClick={onClose}>
      <aside className="drawer" onClick={(event) => event.stopPropagation()}>
        <button className="drawer-close" onClick={onClose} aria-label="Закрыть">
          ×
        </button>
        <div className="drawer-hero">
          <Poster src={film.posterUrl} fallbackSrc={film.posterFallbackUrl} alt={film.title} />
          <div>
            <span className={`badge ${film.section}`}>{film.section === "now" ? "В прокате" : "Скоро"}</span>
            <h2>{film.title}</h2>
            <p>
              {film.missingCount > 0
                ? `Нет трейлера: ${film.missingCount} из ${film.cinemaCount}`
                : "Трейлер везде есть"}
            </p>
          </div>
        </div>
        <CinemaGroup title="Нет трейлера" items={film.missing} empty="Во всех кинотеатрах трейлер есть." />
        <CinemaGroup title="Трейлер есть" items={film.present} empty="Пока нет карточек с трейлером." showTrailer />
      </aside>
    </div>
  );
}

function CinemaGroup({
  title,
  items,
  empty,
  showTrailer = false,
}: {
  title: string;
  items: GroupedCinemaRef[];
  empty: string;
  showTrailer?: boolean;
}) {
  return (
    <section className="drawer-group">
      <h3>{title}</h3>
      {items.length === 0 ? (
        <p className="ok-note">{empty}</p>
      ) : (
        <ul>
          {items.map((item) => (
            <li key={`${item.cinemaId}-${item.filmbaseId}`}>
              <div>
                <a href={item.filmUrl} target="_blank" rel="noreferrer">
                  {cinemaLabel(item.cinemaName, item.city)}
                </a>
                <span className="muted">
                  {item.section === "now" ? "Сейчас в кино" : "Скоро в кино"}
                </span>
              </div>
              {showTrailer && item.trailerUrl ? (
                <a className="trailer-link" href={item.trailerUrl} target="_blank" rel="noreferrer">
                  Открыть трейлер
                </a>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
