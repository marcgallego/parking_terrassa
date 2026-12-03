/**
 * Ocupació dels pàrquings públics de Terrassa
 * Cloudflare Worker: captura cada minut (cron), agregat horari, API oberta i dashboard.
 *
 * Dues fonts: el servei municipal (`src/city.ts`, la principal, amb tots els
 * pàrquings que publiquen dades) i les fitxes de saba.es (aquest fitxer, els
 * tres pàrquings Saba, que es capturen des d'abans i en tenen l'historial).
 */

import type {
  DayCount,
  DaySeriesParking,
  DaySeriesResponse,
  HeatmapResponse,
  HourlyRecord,
  LatestParking,
  LatestResponse,
  OccupancyRecord,
  ParkingInfo,
  SantRocResponse,
  Slug,
  StatusResponse,
} from "../shared/api";
import { aggregateCityHourly, handleCityApi, scrapeCity } from "./city";
import {
  DAYS_LISTED,
  DEFAULT_DATA_MIRROR_URL,
  DERIVED_FROM_HOURLY_TTL,
  FETCH_TIMEOUT_MS,
  HOURLY_CATCHUP_HOURS,
  HOURLY_WINDOW_HOURS,
  MONTH_CLOSED_AFTER_HOURS,
  USER_AGENT,
} from "./constants";

/** Reexportat perquè el contracte de l'API es pugui importar des del Worker. */
export type { OccupancyRecord } from "../shared/api";

export interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
  LOCAL_TZ?: string;
  /** Opcional: URL a la qual notificar que la captura falla (`wrangler secret put ALERT_WEBHOOK`). */
  ALERT_WEBHOOK?: string;
  /**
   * Opcional: arrel de la còpia de dades d'on surten els CSV mensuals ja muntats,
   * `${DATA_MIRROR_URL}/AAAA/AAAA-MM.csv`. Per defecte, la branca `data` del repositori.
   */
  DATA_MIRROR_URL?: string;
}

const SPARK_MINUTES = 180;
const CRON_HOURLY = "7 * * * *";
const ERROR_RETENTION_DAYS = 30;
/** Caràcters de la pàgina que es desen quan no se sap llegir, per poder-la diagnosticar. */
const ERROR_HTML_CHARS = 1000;
/**
 * Espera abans de reintentar quan saba.es ha servit el bloc sense la xifra de
 * places lliures. Un sol reintent: dins del minut hi ha marge de sobres (dues
 * descàrregues amb FETCH_TIMEOUT_MS i aquesta espera), i les tres fitxes es
 * descarreguen en paral·lel.
 */
const MISSING_AVAILABILITY_RETRY_MS = 5_000;
/** Minuts sense cap lectura nova a partir dels quals la captura es considera aturada. */
const STALE_ALERT_MINUTES = 15;
/**
 * El mateix per al servei municipal. Publica cada pàrquing cada cinc minuts i
 * la captura el veu amb uns minuts de retard, de manera que la mesura més
 * recent ja té, de normal, entre cinc i deu minuts.
 */
const CITY_STALE_ALERT_MINUTES = 25;
/**
 * Lectures coincidents (de les últimes 24 h) necessàries per acceptar una
 * capacitat nova a la fitxa del pàrquing. Evita que un minut anòmal la canviï.
 */
const CAPACITY_CONFIRM_READINGS = 60;
/**
 * Vida del tros tancat del dia en curs a la cache (vegeu `daySeries`). Com que
 * el tall va a la clau, cada hora n'estrena una entrada i la d'abans no es
 * torna a demanar mai: amb dues hores n'hi ha de sobra, i així les entrades
 * mortes no es queden reservant lloc a la cache en memòria, que és acotada.
 */
const CLOSED_CHUNK_TTL = 7200;
/**
 * Marge que es dona a una lectura per arribar tard abans de congelar el tros
 * tancat del dia en curs (vegeu `daySeries`). La captura de l'últim minut d'una
 * hora es pot desar ja passada l'hora: un cron endarrerit, o el reintent de
 * cinc segons de `MISSING_AVAILABILITY_RETRY_MS`. Cinc minuts cobreixen
 * folgadament tots dos casos.
 *
 * Fer-lo més gran té preu: el tros viu s'allarga i es rellegeix a cada petició.
 * Amb una hora de marge la consulta passava d'unes 88 files de mitjana a unes
 * 268, que són unes 260.000 files més al dia i per centre de dades. Una lectura
 * que arribi més tard que el marge no es perd —hi és a D1, i als CSV i als dies
 * passats—, però no surt a la sèrie del dia en curs fins al tall de l'hora
 * següent.
 */
const LATE_WRITE_GRACE_S = 300;
/**
 * Vida a la cache de `/api/santroc`. No surt de `hourly` —llegeix
 * `daily_santroc` i, per al dia d'avui, els minuts en viu—, així que no pot
 * anar amb `DERIVED_FROM_HOURLY_TTL`. Deu minuts: el mínim de places lliures
 * d'un dia no es mou gaire, i el tros viu és el més car de la consulta.
 */
const SANT_ROC_TTL = 600;

/**
 * Pàrquings que es capturen. Es defineixen aquí (i no a D1) perquè la captura no
 * depengui de cap lectura de la base de dades: si la quota diària de lectures
 * s'esgotés, les escriptures continuarien igualment.
 */
const PARKINGS: readonly { id: number; url: string; capacity: number }[] = [
  { id: 54, url: "https://www.saba.es/ca/parking-terrassa/parking-saba-placa-vella", capacity: 297 },
  { id: 55, url: "https://www.saba.es/ca/parking-terrassa/parking-saba-ajuntament-mercat", capacity: 237 },
  { id: 53, url: "https://www.saba.es/ca/parking-terrassa/parking-saba-dr.-robert", capacity: 407 },
];
/** Capacitat que el Worker espera de cada pàrquing, per detectar-ne els canvis sense llegir D1. */
const EXPECTED_CAPACITY = new Map(PARKINGS.map((p) => [p.id, p.capacity]));
/** Pàrquings a tocar del Portal de Sant Roc: Plaça Vella (54) i Ajuntament-Mercat (55). */
const SANT_ROC_PARKINGS = [54, 55] as const;
const SANT_ROC_THRESHOLDS = [10, 25, 50] as const;
type SantRocThreshold = (typeof SANT_ROC_THRESHOLDS)[number];

// ---------------------------------------------------------------------------
// Tipus de files de D1
// ---------------------------------------------------------------------------

export interface ReadingRow<S extends string = Slug> {
  ts: number;
  parking_id: number;
  slug: S;
  capacity: number;
  available: number;
}

interface LatestRow extends ReadingRow {
  name: string;
}

interface HourlyRow {
  hour_ts: number;
  parking_id: number;
  slug: Slug;
  capacity: number;
  n: number;
  avg_available: number;
  min_available: number;
  max_available: number;
}

interface HeatmapRow {
  parking_id: number;
  slug: Slug;
  local_dow: number;
  local_hour: number;
  avg_occupancy_pct: number;
  n: number;
}

interface SantRocDayRow {
  day: string;
  minutes: number;
  min_free: number;
  min_ts: number;
  minutes_below: number;
}

interface DailySantRocRow {
  day: string;
  minutes: number;
  min_free: number;
  min_ts: number;
  below_10: number;
  below_25: number;
  below_50: number;
}

interface CapacityChangeRow {
  ts: number;
  parking_id: number;
  expected: number;
  observed: number;
}

interface ErrorRow {
  ts: number;
  parking_id: number | null;
  message: string;
  html?: string | null;
}

// ---------------------------------------------------------------------------
// Tipus de sortida de l'API
// ---------------------------------------------------------------------------

interface LocalParts {
  local_date: string;
  local_hour: number;
  local_minute: number;
  local_dow: number;
}

type ScrapeOutcome =
  | { id: number; capacity: number; available: number; error?: undefined; html?: undefined }
  | { id: number; error: string; html: string | null };

// ---------------------------------------------------------------------------
// Utilitats de temps (hora local Europe/Madrid)
// ---------------------------------------------------------------------------

const DOW_INDEX: Record<string, number> = { Mon: 0, Tue: 1, Wed: 2, Thu: 3, Fri: 4, Sat: 5, Sun: 6 };

/**
 * Un formatador per zona horària, creat un sol cop.
 *
 * Construir un `Intl.DateTimeFormat` és car, i les respostes en fan servir un
 * per fila. Amb un formatador nou a cada crida, un dia sencer (4.320 files)
 * costava uns 200 ms de CPU i el Worker superava el límit: Cloudflare el tallava
 * amb l'error 1102, que arriba al client com un 503.
 */
const formatters = new Map<string, Intl.DateTimeFormat>();

function formatterFor(tz: string): Intl.DateTimeFormat {
  let fmt = formatters.get(tz);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-CA", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
      weekday: "short",
    });
    formatters.set(tz, fmt);
  }
  return fmt;
}

export function localParts(date: Date, tz: string): LocalParts {
  const p: Record<string, string> = {};
  for (const part of formatterFor(tz).formatToParts(date)) p[part.type] = part.value;
  return {
    local_date: `${p.year}-${p.month}-${p.day}`,
    local_hour: Number(p.hour) % 24, // alguns runtimes retornen "24" a mitjanit
    local_minute: Number(p.minute),
    local_dow: DOW_INDEX[p.weekday ?? ""] ?? 0,
  };
}

export function isoUtc(ts: number): string {
  return new Date(ts * 1000).toISOString().replace(".000Z", "Z");
}

/** Minuts que l'hora local de `tz` va per davant d'UTC a l'instant `ts` (segons Unix). */
export function utcOffsetMinutes(ts: number, tz: string): number {
  const p = localParts(new Date(ts * 1000), tz);
  const d = p.local_date;
  const localMinutes =
    Date.UTC(Number(d.slice(0, 4)), Number(d.slice(5, 7)) - 1, Number(d.slice(8, 10)), p.local_hour, p.local_minute) / 60_000;
  return localMinutes - Math.floor(ts / 60);
}

/**
 * Desplaçament d'UTC per zona i hora UTC. Els canvis d'horari cauen en punt (a
 * Europe/Madrid, a la 01:00 UTC), de manera que es consulta `Intl` dues vegades
 * per hora —a l'inici i al final— en lloc d'una per fila. Si no coincideixen
 * (una zona que canvia a mitja hora), l'hora es marca amb `null` i es calcula
 * instant a instant.
 */
const offsetsByZone = new Map<string, Map<number, number | null>>();
/** Hores desades per zona abans de buidar la cache (uns dos anys i mig). */
const OFFSET_CACHE_HOURS = 20_000;

function cachedUtcOffsetMinutes(ts: number, tz: string): number {
  let byHour = offsetsByZone.get(tz);
  if (!byHour) offsetsByZone.set(tz, (byHour = new Map()));
  const hour = Math.floor(ts / 3600) * 3600;
  let off = byHour.get(hour);
  if (off === undefined) {
    const start = utcOffsetMinutes(hour, tz);
    off = start === utcOffsetMinutes(hour + 3599, tz) ? start : null;
    if (byHour.size >= OFFSET_CACHE_HOURS) byHour.clear();
    byHour.set(hour, off);
  }
  return off ?? utcOffsetMinutes(ts, tz);
}

const pad2 = (n: number): string => String(n).padStart(2, "0");

/**
 * L'instant `ts` en hora local, ISO 8601 amb el desplaçament. Els segons hi
 * surten tal com són: a les lectures de saba.es, truncades al minut, sempre
 * :00; a les del servei municipal, els de la mesura.
 */
export function localIso(ts: number, tz: string): string {
  const off = cachedUtcOffsetMinutes(ts, tz);
  // Rellotge local expressat com si fos UTC: els getters UTC en donen els camps.
  const d = new Date((Math.floor(ts / 60) + off) * 60_000);
  const a = Math.abs(off);
  const sec = ((Math.floor(ts) % 60) + 60) % 60;
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}T${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}:${pad2(sec)}${off >= 0 ? "+" : "-"}${pad2(Math.floor(a / 60))}:${pad2(a % 60)}`;
}

// ---------------------------------------------------------------------------
// Captura
// ---------------------------------------------------------------------------

const AVAILABLE_RE =
  /Places:\s*<strong>\s*(\d+)\s*<\/strong>[\s\S]*?Places disponibles:\s*<strong>\s*(\d+)\s*<\/strong>/;
/** Només la meitat de la capacitat, per saber si el bloc manté el format conegut. */
const CAPACITY_RE = /Places:\s*<strong>\s*(\d+)\s*<\/strong>/;

/**
 * saba.es ha servit el bloc d'ocupació amb la capacitat total sola, sense la
 * meitat de «Places disponibles»:
 *
 *     <div class="available-places">Places: <strong>297</strong>   </div>
 *
 * No hi ha cap xifra de places lliures a llegir —no és un format estrany, és
 * una dada que no s'ha publicat—, i passa a estones, en ràfegues d'entre un i
 * cinc minuts. Té un tipus propi perquè és l'únic cas que val la pena
 * reintentar.
 */
export class MissingAvailability extends Error {
  constructor() {
    super("el bloc 'available-places' no porta 'Places disponibles'");
    this.name = "MissingAvailability";
  }
}

/**
 * Tros de pàgina que es desa quan la captura falla: la finestra al voltant del
 * bloc d'ocupació, o bé el principi de la pàgina si el bloc no hi és. Acotat a
 * ERROR_HTML_CHARS perquè una pàgina d'error no ompli la base de dades.
 */
export function htmlSnippet(html: string): string {
  const i = html.indexOf('class="available-places"');
  const from = i < 0 ? 0 : Math.max(0, i - 200);
  return html.slice(from, from + ERROR_HTML_CHARS);
}

export function parseOccupancy(html: string): { capacity: number; available: number } {
  const i = html.indexOf('class="available-places"');
  if (i < 0) throw new Error("no s'ha trobat el bloc 'available-places'");
  const block = html.slice(i, i + 600);
  const m = AVAILABLE_RE.exec(block);
  if (!m) {
    // Es distingeixen els dos casos perquè volen coses molt diferents: si la
    // xifra no s'ha publicat, val la pena reintentar; si el format ha canviat,
    // cal tocar el parser. Per dir que no s'ha publicat calen les dues coses:
    //   - que la meitat de la capacitat mantingui el format conegut, i
    //   - que «Places disponibles» no aparegui en tota la pàgina.
    // Amb una sola de les dues no n'hi ha prou: una pàgina redissenyada tampoc
    // no porta «Places disponibles» i reintentar-la no serviria de res, i si hi
    // és però lluny del bloc, el problema és de format i no de dada absent.
    if (CAPACITY_RE.test(block) && !html.includes("Places disponibles")) throw new MissingAvailability();
    throw new Error("bloc 'available-places' amb format inesperat");
  }
  const capacity = Number(m[1]);
  const available = Number(m[2]);
  if (!Number.isInteger(capacity) || capacity <= 0 || capacity > 5000) throw new Error(`capacitat inversemblant (${capacity})`);
  if (available > capacity) throw new Error(`disponibles (${available}) > capacitat (${capacity})`);
  return { capacity, available };
}

export async function fetchPage(url: string): Promise<string> {
  const res = await fetch(url, {
    headers: {
      "User-Agent": USER_AGENT,
      "Accept-Language": "ca,es;q=0.8",
      "Cache-Control": "no-cache",
    },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    cf: { cacheTtl: 0 },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
}

export function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

async function scrapeAll(env: Env, now = new Date()): Promise<{ ts: number; outcomes: ScrapeOutcome[] }> {
  const tz = env.LOCAL_TZ ?? "Europe/Madrid";
  const ts = Math.floor(now.getTime() / 60_000) * 60;
  const lp = localParts(new Date(ts * 1000), tz);
  const outcomes = await Promise.all(
    PARKINGS.map(async (p): Promise<ScrapeOutcome> => {
      // `html` es declara fora del try perquè, si el que falla és llegir-la (i no
      // descarregar-la), el catch la pugui desar com a prova.
      let html: string | undefined;
      for (let attempt = 0; ; attempt++) {
        // Es reinicia a cada intent perquè la prova desada correspongui sempre
        // a l'error desat, i no a la pàgina d'un intent anterior.
        html = undefined;
        try {
          html = await fetchPage(p.url);
          const r = parseOccupancy(html);
          if (r.capacity !== p.capacity) console.warn(`parking ${p.id}: capacitat ${r.capacity} (esperada ${p.capacity})`);
          return { id: p.id, ...r };
        } catch (e) {
          // Un sol reintent, i només si la xifra de places lliures no s'ha
          // publicat: és l'únic error transitori per naturalesa. Un error HTTP,
          // un temps d'espera o un format desconegut no es reintenten, perquè
          // repetir-los no els arregla.
          if (attempt === 0 && e instanceof MissingAvailability) {
            console.warn(`parking ${p.id}: sense places lliures publicades, reintentant`);
            await new Promise((r) => setTimeout(r, MISSING_AVAILABILITY_RETRY_MS));
            continue;
          }
          return { id: p.id, error: errorMessage(e), html: html === undefined ? null : htmlSnippet(html) };
        }
      }
    }),
  );

  const ins = env.DB.prepare(
    "INSERT OR REPLACE INTO readings (ts, parking_id, capacity, available, local_date, local_hour, local_dow) VALUES (?, ?, ?, ?, ?, ?, ?)",
  );
  const err = env.DB.prepare("INSERT INTO scrape_errors (ts, parking_id, message, html) VALUES (?, ?, ?, ?)");
  const cap = env.DB.prepare(
    "INSERT OR IGNORE INTO capacity_changes (parking_id, expected, observed, ts) VALUES (?, ?, ?, ?)",
  );
  const stmts = outcomes.map((o) =>
    o.error !== undefined
      ? err.bind(ts, o.id, o.error, o.html)
      : ins.bind(ts, o.id, o.capacity, o.available, lp.local_date, lp.local_hour, lp.local_dow),
  );
  // La capacitat publicada pot canviar (places d'abonat, obres). Es compara amb
  // la constant del Worker, que és a memòria: així la captura continua sense
  // llegir res de D1.
  for (const o of outcomes) {
    if (o.error !== undefined) continue;
    const expected = EXPECTED_CAPACITY.get(o.id);
    if (expected !== undefined && expected !== o.capacity) stmts.push(cap.bind(o.id, expected, o.capacity, ts));
  }
  if (stmts.length) await env.DB.batch(stmts);
  return { ts, outcomes };
}

/**
 * Recalcula l'agregat horari de les últimes `hours` hores tancades.
 *
 * La finestra normal és curta (HOURLY_WINDOW_HOURS) perquè es fa cada hora. Una
 * finestra curta, però, no recupera res: si les lectures no es poden llegir
 * durant unes hores —per exemple perquè s'ha esgotat la quota diària de D1—,
 * aquelles hores no s'agreguen mai i queda un forat permanent a `hourly`, que
 * és d'on surten el mapa de calor, els gràfics de setmanes i mesos i el
 * llistat de dies. Per això un cop al dia es repassa una finestra ampla
 * (HOURLY_CATCHUP_HOURS) i el forat es tapa tot sol.
 */
async function aggregateHourly(env: Env, now = new Date(), hours = HOURLY_WINDOW_HOURS): Promise<void> {
  const currentHour = Math.floor(now.getTime() / 3_600_000) * 3600;
  const from = currentHour - hours * 3600;
  await env.DB.prepare(
    `INSERT OR REPLACE INTO hourly
       (hour_ts, parking_id, local_date, local_hour, local_dow, n, capacity, avg_available, min_available, max_available)
     SELECT (ts / 3600) * 3600, parking_id, MIN(local_date), MIN(local_hour), MIN(local_dow),
            COUNT(*), MAX(capacity), AVG(available), MIN(available), MAX(available)
     FROM readings
     WHERE ts >= ?1 AND ts < ?2
     GROUP BY (ts / 3600) * 3600, parking_id`,
  )
    .bind(from, currentHour)
    .run();
}

/** Recalcula l'agregat diari del Portal de Sant Roc per a un dia local (idempotent). */
async function aggregateDailySantRoc(env: Env, day: string): Promise<void> {
  const ids = SANT_ROC_PARKINGS.join(",");
  await env.DB.prepare(
    `INSERT OR REPLACE INTO daily_santroc (day, minutes, min_free, min_ts, below_10, below_25, below_50)
     SELECT ?1, COUNT(*), MIN(free), ts,
            SUM(CASE WHEN free < 10 THEN 1 ELSE 0 END),
            SUM(CASE WHEN free < 25 THEN 1 ELSE 0 END),
            SUM(CASE WHEN free < 50 THEN 1 ELSE 0 END)
     FROM (
       SELECT ts, SUM(available) AS free
       FROM readings
       WHERE parking_id IN (${ids}) AND local_date = ?1
       GROUP BY ts
       HAVING COUNT(*) = ${SANT_ROC_PARKINGS.length}
     )
     GROUP BY 1 HAVING COUNT(*) > 0`,
  )
    .bind(day)
    .run();
}

/**
 * Posa al dia la capacitat de la fitxa dels pàrquings a partir del que s'ha anat
 * llegint. Sense això, /api/parkings i el denominador del panell del Portal de
 * Sant Roc es quedarien amb el valor de la migració inicial per sempre.
 *
 * Només accepta una capacitat nova si domina clarament les últimes 24 hores, de
 * manera que un minut amb una xifra estranya no la faci oscil·lar.
 */
async function reconcileCapacities(env: Env, now: Date): Promise<number> {
  const from = Math.floor(now.getTime() / 1000) - 86_400;
  const [seen, fitxa] = await env.DB.batch<Record<string, unknown>>([
    env.DB.prepare(
      `SELECT parking_id, capacity, COUNT(*) AS n FROM readings WHERE ts >= ?1 GROUP BY parking_id, capacity`,
    ).bind(from),
    env.DB.prepare("SELECT id, capacity FROM parkings"),
  ]);
  const best = new Map<number, { capacity: number; n: number }>();
  for (const r of (seen?.results ?? []) as unknown as { parking_id: number; capacity: number; n: number }[]) {
    const cur = best.get(r.parking_id);
    if (!cur || r.n > cur.n) best.set(r.parking_id, { capacity: r.capacity, n: r.n });
  }
  const upd = env.DB.prepare("UPDATE parkings SET capacity = ?1 WHERE id = ?2");
  const stmts = [];
  for (const p of (fitxa?.results ?? []) as unknown as { id: number; capacity: number }[]) {
    const b = best.get(p.id);
    if (b && b.n >= CAPACITY_CONFIRM_READINGS && b.capacity !== p.capacity) {
      console.warn(`parking ${p.id}: capacitat de la fitxa ${p.capacity} -> ${b.capacity}`);
      stmts.push(upd.bind(b.capacity, p.id));
    }
  }
  if (stmts.length) await env.DB.batch(stmts);
  return stmts.length;
}

/**
 * Estat de salut de la captura, compartit per /api/status i per l'avís horari.
 *
 * Es consulta cada hora dues vegades (el cron i la feina de GitHub Actions), i
 * D1 factura files llegides, així que totes les consultes han d'estar acotades.
 * Dos detalls que ho fan possible i que és fàcil desfer sense adonar-se'n:
 *
 * - `MAX(ts)` i `MIN(ts)` van en consultes separades. Juntes a la mateixa
 *   consulta, SQLite no pot fer servir l'índex i recorre tota la taula
 *   (`EXPLAIN QUERY PLAN` passa de SEARCH a SCAN).
 * - El total de files només es calcula si `totals` és cert, perquè és l'única
 *   consulta que no es pot acotar. Per al dia a dia hi ha `readings_today`, que
 *   va per `idx_readings_local_date`.
 * - El tros de pàgina de cada error només es demana si `html` és cert: són fins
 *   a 20 KB que no cal arrossegar a cada consulta horària.
 */
async function checkHealth(env: Env, now: Date, { totals = false, html = false } = {}): Promise<StatusResponse> {
  const nowTs = Math.floor(now.getTime() / 1000);
  const today = localParts(now, env.LOCAL_TZ ?? "Europe/Madrid").local_date;
  const stmts = [
    env.DB.prepare("SELECT MAX(ts) AS ts FROM readings"),
    env.DB.prepare("SELECT MIN(ts) AS ts FROM readings"),
    env.DB.prepare("SELECT COUNT(*) AS n FROM readings WHERE local_date = ?1").bind(today),
    env.DB.prepare(
      `SELECT ts, parking_id, message${html ? ", html" : ""} FROM scrape_errors ORDER BY ts DESC LIMIT 20`,
    ),
    env.DB.prepare("SELECT ts, parking_id, expected, observed FROM capacity_changes ORDER BY ts DESC LIMIT 20"),
    env.DB.prepare("SELECT id, capacity FROM parkings"),
  ];
  if (totals) stmts.push(env.DB.prepare("SELECT COUNT(*) AS n FROM readings"));
  // El servei municipal va en una consulta a part: si la migració 0005 encara
  // no s'ha aplicat (el Worker es publica sol en fusionar a main, i la
  // migració és a mà), l'estat de saba.es s'ha de poder consultar igualment.
  const [[lastR, firstR, todayR, errs, caps, fitxa, totalR], city] = await Promise.all([
    env.DB.batch<Record<string, unknown>>(stmts),
    env.DB.prepare("SELECT MAX(ts) AS ts FROM city_readings")
      .first<{ ts: number | null }>()
      .then((r) => ({ ok: true as const, ts: r?.ts ?? null }))
      .catch((e: unknown) => ({ ok: false as const, ts: null, error: errorMessage(e) })),
  ]);
  const cityTs = city.ts;
  const cityStale = cityTs ? Math.max(0, Math.floor((nowTs - cityTs) / 60)) : null;
  const l = {
    ts: (lastR?.results[0] as { ts: number | null } | undefined)?.ts ?? null,
    first_ts: (firstR?.results[0] as { ts: number | null } | undefined)?.ts ?? null,
  };
  const nToday = (todayR?.results[0] as { n: number } | undefined)?.n ?? 0;
  const n = totals ? ((totalR?.results[0] as { n: number } | undefined)?.n ?? 0) : null;
  const recent = (errs?.results ?? []) as unknown as ErrorRow[];
  const capRows = (caps?.results ?? []) as unknown as CapacityChangeRow[];
  const staleMinutes = l.ts ? Math.floor((nowTs - l.ts) / 60) : null;

  const issues: string[] = [];
  if (staleMinutes === null) issues.push("encara no hi ha cap lectura");
  else if (staleMinutes >= STALE_ALERT_MINUTES) issues.push(`fa ${staleMinutes} minuts que no s'escriu cap lectura`);
  if (!city.ok) issues.push(`no es pot llegir city_readings (cal aplicar la migració 0005?): ${city.error}`);
  else if (cityStale === null) issues.push("encara no hi ha cap lectura del servei municipal");
  else if (cityStale >= CITY_STALE_ALERT_MINUTES) issues.push(`fa ${cityStale} minuts que el servei municipal no publica cap lectura nova`);
  const lastHourErrors = recent.filter((e) => e.ts >= nowTs - 3600).length;
  if (lastHourErrors > 0) issues.push(`${lastHourErrors} error(s) de captura a l'última hora`);
  // Discrepància d'estat, no esdeveniment: es compara la fitxa (ja reconciliada
  // amb el que s'ha llegit) amb la constant del Worker. L'avís s'apaga tot sol
  // quan s'actualitza PARKINGS i es torna a desplegar.
  for (const p of (fitxa?.results ?? []) as unknown as { id: number; capacity: number }[]) {
    const expected = EXPECTED_CAPACITY.get(p.id);
    if (expected !== undefined && expected !== p.capacity) {
      issues.push(`el pàrquing ${p.id} publica ${p.capacity} places i el Worker n'espera ${expected}: actualitzeu PARKINGS`);
    }
  }

  return {
    healthy: issues.length === 0,
    issues,
    last_reading_utc: l.ts ? isoUtc(l.ts) : null,
    first_reading_utc: l.first_ts ? isoUtc(l.first_ts) : null,
    stale_minutes: staleMinutes,
    readings_today: nToday,
    readings: n,
    city_last_reading_utc: cityTs ? isoUtc(cityTs) : null,
    city_stale_minutes: cityStale,
    recent_errors: recent.map((e) => ({ ...e, ts: isoUtc(e.ts), html: e.html ?? null })),
    recent_capacity_changes: capRows.map((c) => ({ ...c, ts: isoUtc(c.ts) })),
  };
}

/**
 * Avisa si la captura s'ha aturat o si la capacitat publicada ha canviat.
 * Només fa res si hi ha el secret `ALERT_WEBHOOK`; sense secret, l'estat es
 * consulta igualment a /api/status.
 *
 * El cos porta el mateix missatge amb els dos noms de camp que fan servir els
 * serveis habituals —`text` (Slack, Telegram) i `content` (Discord)—, i l'estat
 * complet imbricat sota `health`, que cap d'ells no interpreta. Imbricar-lo
 * evita que camps com `issues` o `recent_errors` acabin al primer nivell, on
 * podrien xocar amb paràmetres del servei.
 */
async function sendAlert(env: Env, health: StatusResponse): Promise<void> {
  if (!env.ALERT_WEBHOOK || health.healthy) return;
  const text = `parking-terrassa: ${health.issues.join("; ")}`;
  try {
    await fetch(env.ALERT_WEBHOOK, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text, content: text, health }),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
  } catch (e) {
    console.error("no s'ha pogut enviar l'avís", errorMessage(e));
  }
}

/** Feina horària: agregat horari, agregats diaris tancats i neteja d'errors antics. */
async function hourlyMaintenance(env: Env, now: Date): Promise<void> {
  const tz = env.LOCAL_TZ ?? "Europe/Madrid";
  await aggregateHourly(env, now);
  await aggregateCityHourly(env, now);
  const hour = localParts(now, tz).local_hour;
  const dayBefore = (n: number): string => localParts(new Date(now.getTime() - n * 86_400_000), tz).local_date;
  if (hour >= 1 && hour <= 3) {
    // Just després de mitjanit: tanquem el dia d'ahir (tres intents per si un cron falla).
    await aggregateDailySantRoc(env, dayBefore(1));
  } else if (hour === 4) {
    // Un cop al dia: repassem l'última setmana per cobrir dies que haguessin quedat sense agregar.
    for (let n = 2; n <= 7; n++) await aggregateDailySantRoc(env, dayBefore(n));
    // I una finestra ampla de l'agregat horari, que recupera les hores que
    // haguessin quedat sense agregar (una aturada de lectures, un cron perdut).
    await aggregateHourly(env, now, HOURLY_CATCHUP_HOURS);
    await aggregateCityHourly(env, now, HOURLY_CATCHUP_HOURS);
    // Els errors caduquen; els canvis de capacitat no, són poques files i
    // documenten com ha evolucionat l'oferta de places.
    await env.DB.prepare("DELETE FROM scrape_errors WHERE ts < ?1")
      .bind(Math.floor(now.getTime() / 1000) - ERROR_RETENTION_DAYS * 86_400)
      .run();
  }
  // Cada hora: posa al dia la capacitat de la fitxa i avisa si alguna cosa falla.
  await reconcileCapacities(env, now);
  await sendAlert(env, await checkHealth(env, now));
}

// ---------------------------------------------------------------------------
// Respostes
// ---------------------------------------------------------------------------

const CSV_HEADER =
  "timestamp_utc,timestamp_local,parking_id,parking_slug,capacity,available,occupied,occupancy_pct\n";

export const pct = (capacity: number, available: number): number =>
  Math.round((1000 * (capacity - available)) / capacity) / 10;

function rowToRecord(r: ReadingRow, tz: string): OccupancyRecord {
  return {
    timestamp_utc: isoUtc(r.ts),
    timestamp_local: localIso(r.ts, tz),
    parking_id: r.parking_id,
    parking_slug: r.slug,
    capacity: r.capacity,
    available: r.available,
    occupied: r.capacity - r.available,
    occupancy_pct: pct(r.capacity, r.available),
  };
}

export function toCsv(records: OccupancyRecord[]): string {
  let out = CSV_HEADER;
  for (const x of records) {
    out += `${x.timestamp_utc},${x.timestamp_local},${x.parking_id},${x.parking_slug},${x.capacity},${x.available},${x.occupied},${x.occupancy_pct}\n`;
  }
  return out;
}

/**
 * Agrupa les lectures d'un dia per pàrquing, en el format de
 * `/api/day/AAAA-MM-DD/series`. No formata cap data: és la manera barata de
 * servir el dia en curs, que el dashboard demana cada minut.
 */
export function toDaySeries<S extends string = Slug>(day: string, rows: readonly ReadingRow<S>[]): DaySeriesResponse<S> {
  const byParking = new Map<number, DaySeriesParking<S>>();
  for (const r of rows) {
    let s = byParking.get(r.parking_id);
    if (!s) byParking.set(r.parking_id, (s = { parking_id: r.parking_id, parking_slug: r.slug, points: [] }));
    s.points.push([r.ts, r.available, r.capacity]);
  }
  const parkings = [...byParking.values()].sort((a, b) => a.parking_id - b.parking_id);
  for (const p of parkings) p.points.sort((a, b) => a[0] - b[0]);
  return { day, parkings };
}

/**
 * Enganxa les lectures noves (`extra`) al final d'una sèrie ja calculada
 * (`base`), sense reordenar-la.
 *
 * S'hi confia una invariant que garanteix qui la crida: tots els punts d'`extra`
 * són posteriors als de `base` (`base` acaba al tall d'hora i `extra` comença
 * just allà). Per això n'hi ha prou amb concatenar, i no cal tornar a ordenar
 * 4.320 punts a cada petició. Un pàrquing que només aparegui a `extra` (la
 * captura s'ha reprès a mitja hora) s'hi afegeix, i la llista final es manté
 * ordenada per id de pàrquing, com la de `toDaySeries`.
 */
export function mergeDaySeries<S extends string = Slug>(base: DaySeriesResponse<S>, extra: DaySeriesResponse<S>): DaySeriesResponse<S> {
  const byParking = new Map<number, DaySeriesParking<S>>();
  for (const p of base.parkings) byParking.set(p.parking_id, { ...p, points: [...p.points] });
  for (const p of extra.parkings) {
    const cur = byParking.get(p.parking_id);
    if (cur) cur.points.push(...p.points);
    else byParking.set(p.parking_id, { ...p, points: [...p.points] });
  }
  return { day: base.day, parkings: [...byParking.values()].sort((a, b) => a.parking_id - b.parking_id) };
}

interface ResponseOpts {
  status?: number;
  maxAge?: number;
}

export function json(data: unknown, { status = 200, maxAge = 60 }: ResponseOpts = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Access-Control-Allow-Origin": "*",
      "Cache-Control": `public, max-age=${maxAge}`,
    },
  });
}

export function csv(body: string | ReadableStream, filename: string, { maxAge = 60 }: ResponseOpts = {}): Response {
  return new Response(body, {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `inline; filename="${filename}"`,
      "Access-Control-Allow-Origin": "*",
      "Cache-Control": `public, max-age=${maxAge}`,
    },
  });
}

async function queryReadings(env: Env, where: string, binds: (string | number)[]): Promise<ReadingRow[]> {
  const { results } = await env.DB.prepare(
    `SELECT r.ts, r.parking_id, p.slug, r.capacity, r.available
     FROM readings r JOIN parkings p ON p.id = r.parking_id
     WHERE ${where}
     ORDER BY r.ts, r.parking_id`,
  )
    .bind(...binds)
    .all<ReadingRow>();
  return results;
}

/** Adreça d'un CSV mensual a la còpia de dades: `${base}/AAAA/AAAA-MM.csv`. */
export function monthMirrorUrl(base: string, month: string): string {
  return `${base.replace(/\/+$/, "")}/${month.slice(0, 4)}/${month}.csv`;
}

/**
 * Descarrega un fitxer de la còpia de dades. El termini només corre fins que
 * arriben les capçaleres: el cos d'un mes (~10 MB) es passa al client a mesura
 * que arriba, i tallar-lo a mitges deixaria un CSV truncat.
 */
export async function fetchMirror(url: string): Promise<Response> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), FETCH_TIMEOUT_MS);
  try {
    return await fetch(url, { headers: { "User-Agent": USER_AGENT }, signal: ctl.signal });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Cache a la vora (edge) per no repetir lectures a D1.
 *
 * La clau es construeix amb `canonical` —la ruta amb els paràmetres ja
 * normalitzats i acotats— i no amb l'URL tal com ha arribat. Així, afegir-hi
 * paràmetres que el Worker no fa servir (`?days=7&x=1`), repetir-los o
 * escriure'ls amb un valor fora de rang no permet saltar-se la cache i provocar
 * lectures noves a D1: totes les variants d'una mateixa consulta comparteixen
 * entrada. És el que evita que es pugui buidar la butxaca de lectures a base de
 * peticions amb paràmetres inventats.
 *
 * Compte: a `*.workers.dev`, que és on viu el Worker, l'API de cache de
 * Cloudflare no fa res (`match` no troba mai res i `put` no desa res). Només
 * funciona amb un domini propi. Per això hi ha, abans, una cache a la memòria
 * de l'isolat: les peticions que arriben a la mateixa instància del Worker
 * (les de Netlify, que surten de pocs servidors, hi van a parar sovint) es
 * serveixen sense tornar a llegir D1. Els cossos grans que passen en streaming
 * (el CSV mensual) no hi entren: `memory: false`.
 */
export async function withCache(
  request: Request,
  canonical: string,
  maxAge: number,
  producer: () => Promise<Response>,
  { memory = true }: { memory?: boolean } = {},
): Promise<Response> {
  const url = new URL(canonical, request.url).toString();
  const useMemory = memory && maxAge > 0;
  if (useMemory) {
    const hit = memoryCacheGet(url);
    if (hit) return hit;
  }
  const cache = caches.default;
  const key = new Request(url, { method: "GET" });
  const hit = await cache.match(key);
  if (hit) return hit;
  const res = await producer();
  if (res.ok && maxAge > 0) {
    const copy = new Response(res.body, res);
    copy.headers.set("Cache-Control", `public, max-age=${maxAge}`);
    if (useMemory) {
      const body = await copy.arrayBuffer();
      memoryCachePut(url, body, copy, maxAge);
      const out = new Response(body, copy);
      await cache.put(key, out.clone());
      return out;
    }
    await cache.put(key, copy.clone());
    return copy;
  }
  return res;
}

/** Màxim d'entrades a la cache en memòria (cada una, com a molt uns centenars de KB). */
const MEMORY_CACHE_MAX = 200;

interface MemoryEntry {
  body: ArrayBuffer;
  status: number;
  headers: [string, string][];
  expires: number;
}

const memoryCache = new Map<string, MemoryEntry>();

function memoryCacheGet(url: string): Response | undefined {
  const e = memoryCache.get(url);
  if (!e) return undefined;
  if (e.expires <= Date.now()) {
    memoryCache.delete(url);
    return undefined;
  }
  return new Response(e.body.slice(0), { status: e.status, headers: e.headers });
}

function memoryCachePut(url: string, body: ArrayBuffer, res: Response, maxAge: number): void {
  memoryCache.delete(url);
  // Map conserva l'ordre d'inserció: la primera clau és la més antiga.
  while (memoryCache.size >= MEMORY_CACHE_MAX) memoryCache.delete(memoryCache.keys().next().value as string);
  memoryCache.set(url, { body, status: res.status, headers: [...res.headers], expires: Date.now() + maxAge * 1000 });
}

/** Només per a les proves: buida la cache en memòria. */
export function clearMemoryCache(): void {
  memoryCache.clear();
}

/**
 * D'on surten les lectures d'una sèrie de dia: la taula (via `query`, amb la
 * taula de lectures com a `r`), el prefix de la clau de la cache del tros
 * tancat, i quant pot arribar tard una lectura (vegeu `LATE_WRITE_GRACE_S`).
 */
export interface SeriesSource<S extends string> {
  prefix: string;
  graceS: number;
  query: (env: Env, where: string, binds: (string | number)[]) => Promise<ReadingRow<S>[]>;
}

const SABA_SOURCE: SeriesSource<Slug> = { prefix: "/api", graceS: LATE_WRITE_GRACE_S, query: queryReadings };

/**
 * Sèrie compacta d'un dia, del dia en curs o de qualsevol dia passat.
 *
 * El dia en curs es demanava sencer a cada fallada de cache: amb un minut de
 * vida a la cache, això són 1.440 lectures del dia sencer al dia i per centre de
 * dades —fins a 4.320 files cada vegada— per afegir-hi tres files noves. És, de
 * molt, la despesa de lectures més gran de tot el Worker.
 *
 * Per això es parteix en dos trossos, amb el tall a una hora UTC en punt:
 *
 * - **Tancat** (`local_date = dia AND ts < tall`): es guarda a la cache amb el
 *   tall a la clau, així que es llegeix de D1 un sol cop per hora.
 * - **Viu** (`tall <= ts < final de l'hora que corre`): poc més d'una hora de
 *   lectures com a màxim. Va per la clau primària `(ts, parking_id)`, que és un
 *   recorregut de rang, i no per l'índex de `local_date`, que hauria de
 *   repassar totes les files del dia.
 *
 * La unió dels dos és exactament el mateix conjunt de files que la consulta
 * d'abans: els dos predicats es reparteixen el dia sense solapar-se ni
 * deixar-se res.
 *
 * El tall no cau a l'hora en punt sinó `LATE_WRITE_GRACE_S` enrere, per una
 * lectura que arribi tard: la captura de les 13:59 es pot desar a les 14:00
 * passades. Si el tros tancat de les 14:00 ja s'hagués congelat sense ella,
 * aquell minut no es veuria fins a les 15:00; amb el marge cau al tros viu, que
 * es recalcula a cada petició, com feia la consulta d'abans.
 *
 * La guarda: el tros viu s'identifica només pel `ts`, i això només val si tota
 * la finestra de dues hores cau dins del mateix dia local. A Europe/Madrid
 * (UTC+1 o UTC+2) la mitjanit local sempre cau en punt i sempre es compleix,
 * però `LOCAL_TZ` es pot canviar i hi ha zones amb desplaçaments de mitja hora.
 * Per això es comprova als dos extrems de la finestra, el mateix que fa
 * `cachedUtcOffsetMinutes`. Si no es compleix, o si el dia demanat no és el
 * d'avui, es fa la consulta del dia sencer d'abans.
 */
export async function daySeries<S extends string = Slug>(
  request: Request,
  env: Env,
  day: string,
  today: string,
  tz: string,
  nowTs: number,
  src: SeriesSource<S> = SABA_SOURCE as unknown as SeriesSource<S>,
): Promise<DaySeriesResponse<S>> {
  const queryReadings = src.query;
  const hour = Math.floor(nowTs / 3600) * 3600;
  const cutoff = Math.floor((nowTs - src.graceS) / 3600) * 3600;
  const liveEnd = hour + 3600; // el tros viu arriba fins al final de l'hora que corre
  const isDay = (ts: number): boolean => localParts(new Date(ts * 1000), tz).local_date === day;
  if (day !== today || !isDay(cutoff) || !isDay(liveEnd - 1)) {
    return toDaySeries(day, await queryReadings(env, "r.local_date = ?1", [day]));
  }
  // Els dos trossos no depenen l'un de l'altre, així que van alhora: un sol
  // viatge d'anada i tornada a D1 en lloc de dos.
  let fresh: DaySeriesResponse<S> | undefined;
  const [closedRes, liveRows] = await Promise.all([
    // El tall és a la clau: cada hora n'estrena una entrada i la d'abans no es
    // consulta mai més, de manera que cap entrada no pot quedar obsoleta.
    withCache(request, `${src.prefix}/day/${day}/series?tancat=${cutoff}`, CLOSED_CHUNK_TTL, async () => {
      // Es guarda tal com es genera: si la cache falla, el tros ja el tenim com
      // a objecte i no cal tornar a interpretar-ne els ~80 kB de JSON a sota.
      fresh = toDaySeries(day, await queryReadings(env, "r.local_date = ?1 AND r.ts < ?2", [day, cutoff]));
      return json(fresh);
    }),
    // `liveEnd` acota el tros viu per dalt perquè no surti de la finestra que la
    // guarda ha comprovat. Cap lectura no pot ser posterior a ara (i ara hi és a
    // dins), així que no en deixa fora cap; el que evita és que una fila amb un
    // `ts` futur —un rellotge que va malament, una reescriptura a mà— s'acabi
    // servint com a part d'un dia que no li toca.
    queryReadings(env, "r.ts >= ?1 AND r.ts < ?2", [cutoff, liveEnd]),
  ]);
  const closed = fresh ?? ((await closedRes.json()) as DaySeriesResponse<S>);
  return mergeDaySeries(closed, toDaySeries(day, liveRows));
}

// ---------------------------------------------------------------------------
// API
// ---------------------------------------------------------------------------

async function handleApi(request: Request, env: Env): Promise<Response> {
  const tz = env.LOCAL_TZ ?? "Europe/Madrid";
  const url = new URL(request.url);
  const path = url.pathname;
  const today = localParts(new Date(), tz).local_date;
  // Un dia es considera tancat (cachejable) només 5 minuts després de mitjanit,
  // per donar temps a l'última captura del dia.
  const closedBefore = localParts(new Date(Date.now() - 5 * 60_000), tz).local_date;
  const isPast = (day: string) => day < closedBefore;
  const nowTs = Math.floor(Date.now() / 1000);

  if (path.startsWith("/api/city/") || path.startsWith("/data/city/")) {
    return (await handleCityApi(request, env, { url, tz, today, isPast, nowTs })) ?? json({ error: "no trobat" }, { status: 404 });
  }

  if (path === "/api/parkings") {
    return withCache(request, path, 3600, async () => {
      const { results } = await env.DB.prepare("SELECT * FROM parkings ORDER BY id").all<ParkingInfo>();
      return json(results, { maxAge: 3600 });
    });
  }

  if (path === "/api/latest") {
    // Un minut, que és el que triga la dada a canviar. Amb mig minut, cada
    // captura nova es pagava amb dues lectures de les 3 h d'spark (540 files)
    // en lloc d'una, sense ensenyar res més nou: el cron escriu un cop per
    // minut. L'antiguitat que es pot veure passa d'un minut i mig a dos, i les
    // tiles ja mostren l'hora de la lectura.
    return withCache(request, path, 60, async () => {
      const { results } = await env.DB.prepare(
        `SELECT r.ts, r.parking_id, p.slug, p.name, r.capacity, r.available
         FROM readings r JOIN parkings p ON p.id = r.parking_id
         WHERE r.ts >= ?1 ORDER BY r.ts, r.parking_id`,
      )
        .bind(nowTs - SPARK_MINUTES * 60)
        .all<LatestRow>();
      const byParking = new Map<number, { last: LatestRow; spark: [number, number][] }>();
      for (const r of results) {
        const e = byParking.get(r.parking_id);
        if (e) {
          e.last = r;
          e.spark.push([r.ts, r.available]);
        } else byParking.set(r.parking_id, { last: r, spark: [[r.ts, r.available]] });
      }
      const parkings: LatestParking[] = [...byParking.values()].map(({ last, spark }) => ({
        parking_id: last.parking_id,
        parking_slug: last.slug,
        name: last.name,
        timestamp_utc: isoUtc(last.ts),
        timestamp_local: localIso(last.ts, tz),
        capacity: last.capacity,
        available: last.available,
        occupied: last.capacity - last.available,
        occupancy_pct: pct(last.capacity, last.available),
        spark,
      }));
      const payload: LatestResponse = { generated_at: isoUtc(nowTs), parkings };
      return json(payload, { maxAge: 60 });
    });
  }

  if (path === "/api/status") {
    // Opcions cares, només si es demanen: el total obliga a recórrer tota la
    // taula, i l'HTML dels errors infla la resposta. Es normalitzen aquí perquè
    // la clau de la cache no depengui de com s'hagin escrit els paràmetres.
    const totals = url.searchParams.get("totals") === "1";
    const html = url.searchParams.get("html") === "1";
    // La forma per defecte no es cacheja: les seves consultes ja estan acotades
    // (és l'adreça més barata de totes) i és la superfície de vigilància, que
    // convé sempre fresca —una resposta cachejada podria amagar mig minut que la
    // captura s'ha aturat. Només es cacheja `?totals=1`, que és l'única variant
    // que recorre tota la taula i que, si no, es podria repetir a voluntat.
    return withCache(request, `${path}?totals=${totals}&html=${html}`, totals ? 300 : 0, async () => {
      const health = await checkHealth(env, new Date(), { totals, html });
      // 503 quan la captura no va bé: així un monitor extern se n'assabenta sense
      // haver d'interpretar el cos de la resposta.
      return json(health, { status: health.healthy ? 200 : 503, maxAge: 30 });
    });
  }

  // /api/day/AAAA-MM-DD/series : el dia agrupat per pàrquing, per al dashboard
  const seriesMatch = path.match(/^\/api\/day\/(\d{4}-\d{2}-\d{2})\/series$/);
  if (seriesMatch) {
    const day = seriesMatch[1] as string;
    // Mateixa vida a la cache que el dia en format llarg. Una fallada de cache
    // aquí és barata: ni dates formatades ni camps derivats, ~70 KB per dia.
    const maxAge = isPast(day) ? 86_400 : 60;
    return withCache(request, path, maxAge, async () =>
      json(await daySeries(request, env, day, today, tz, nowTs), { maxAge }),
    );
  }

  // /api/day/AAAA-MM-DD (json)  |  /data/AAAA-MM-DD.csv
  const dayMatch = path.match(/^\/api\/day\/(\d{4}-\d{2}-\d{2})$/) ?? path.match(/^\/data\/(\d{4}-\d{2}-\d{2})\.csv$/);
  if (dayMatch) {
    const day = dayMatch[1] as string;
    const asCsv = path.endsWith(".csv");
    const past = isPast(day);
    // El dia en curs també es guarda a la cache, un minut, perquè la despesa de
    // lectures no depengui de les visites (les captures són per minut, de
    // manera que no s'hi perd frescor real). El dashboard ja no fa servir
    // aquesta forma, sinó `/series`; aquesta queda per a qui descarregui dades.
    const maxAge = past ? 86_400 : 60;
    return withCache(request, path, maxAge, async () => {
      const recs = (await queryReadings(env, "r.local_date = ?1", [day])).map((r) => rowToRecord(r, tz));
      return asCsv ? csv(toCsv(recs), `parking-terrassa-${day}.csv`, { maxAge }) : json(recs, { maxAge });
    });
  }

  // /data/AAAA-MM.csv (mes sencer)
  //
  // No es genera aquí. Un mes són ~130.000 files, i només interpretar el
  // resultat de D1 ja supera els 10 ms de CPU del pla gratuït: Cloudflare talla
  // la resposta amb l'error 1102. El fitxer el munta cada matinada la còpia
  // diària de GitHub Actions a la branca `data`, concatenant els CSV diaris, i
  // el Worker només el passa al client, sense llegir D1 ni tocar-ne cap byte.
  // Per això el mes en curs arriba fins a l'última còpia (normalment, ahir).
  const monthMatch = path.match(/^\/data\/(\d{4}-\d{2})\.csv$/);
  if (monthMatch) {
    const month = monthMatch[1] as string;
    const closedMonth = localParts(new Date(Date.now() - MONTH_CLOSED_AFTER_HOURS * 3_600_000), tz).local_date.slice(0, 7);
    // Un mes tancat ja no canvia; el mes en curs, un cop al dia, amb la còpia.
    const maxAge = month < closedMonth ? 86_400 : 3600;
    return withCache(request, path, maxAge, async () => {
      const upstream = await fetchMirror(monthMirrorUrl(env.DATA_MIRROR_URL ?? DEFAULT_DATA_MIRROR_URL, month));
      if (upstream.status === 404) {
        return json({ error: "no trobat", detail: `encara no hi ha cap còpia de ${month}; els dies solts són a /data/AAAA-MM-DD.csv` }, { status: 404 });
      }
      if (!upstream.ok || !upstream.body) {
        return json({ error: "còpia de dades no disponible", detail: `HTTP ${upstream.status}` }, { status: 502, maxAge: 0 });
      }
      const res = csv(upstream.body, `parking-terrassa-${month}.csv`, { maxAge });
      // GitHub el serveix comprimit (~17 vegades menys). Si es conserva la
      // codificació i no se'n llegeix el cos, passa tal com arriba: descomprimir
      // 10 MB al Worker tornaria a costar CPU. La vora el descomprimeix per als
      // clients que no acceptin gzip.
      const encoding = upstream.headers.get("Content-Encoding");
      if (encoding) res.headers.set("Content-Encoding", encoding);
      return res;
    }, { memory: false });
  }

  if (path === "/api/hourly") {
    const days = Math.min(Math.max(Number(url.searchParams.get("days") ?? 7) || 7, 1), 92);
    return withCache(request, `${path}?days=${days}`, DERIVED_FROM_HOURLY_TTL, async () => {
      const { results } = await env.DB.prepare(
        `SELECT h.hour_ts, h.parking_id, p.slug, h.capacity, h.n, h.avg_available, h.min_available, h.max_available
         FROM hourly h JOIN parkings p ON p.id = h.parking_id
         WHERE h.hour_ts >= ?1 ORDER BY h.hour_ts, h.parking_id`,
      )
        .bind(nowTs - days * 86_400)
        .all<HourlyRow>();
      const out: HourlyRecord[] = results.map((r) => ({
          hour_utc: isoUtc(r.hour_ts),
          hour_local: localIso(r.hour_ts, tz),
          parking_id: r.parking_id,
          parking_slug: r.slug,
          capacity: r.capacity,
          n: r.n,
          avg_available: Math.round(r.avg_available * 10) / 10,
          min_available: r.min_available,
          max_available: r.max_available,
          avg_occupancy_pct: pct(r.capacity, r.avg_available),
      }));
      return json(out, { maxAge: DERIVED_FROM_HOURLY_TTL });
    });
  }

  if (path === "/api/heatmap") {
    const weeks = Math.min(Math.max(Number(url.searchParams.get("weeks") ?? 8) || 8, 1), 52);
    return withCache(request, `${path}?weeks=${weeks}`, DERIVED_FROM_HOURLY_TTL, async () => {
      const { results } = await env.DB.prepare(
        `SELECT h.parking_id, p.slug, h.local_dow, h.local_hour,
                AVG(100.0 * (h.capacity - h.avg_available) / h.capacity) AS avg_occupancy_pct,
                SUM(h.n) AS n
         FROM hourly h JOIN parkings p ON p.id = h.parking_id
         WHERE h.hour_ts >= ?1
         GROUP BY h.parking_id, h.local_dow, h.local_hour
         ORDER BY h.parking_id, h.local_dow, h.local_hour`,
      )
        .bind(nowTs - weeks * 7 * 86_400)
        .all<HeatmapRow>();
      const payload: HeatmapResponse = {
          weeks,
          cells: results.map((r) => ({
            parking_id: r.parking_id,
            parking_slug: r.slug,
            dow: r.local_dow,
            hour: r.local_hour,
            avg_occupancy_pct: Math.round(r.avg_occupancy_pct * 10) / 10,
            n: r.n,
          })),
      };
      return json(payload, { maxAge: DERIVED_FROM_HOURLY_TTL });
    });
  }

  // /api/santroc?days=30&threshold=25 : places lliures combinades dels pàrquings propers al Portal de Sant Roc
  if (path === "/api/santroc") {
    const days = Math.min(Math.max(Number(url.searchParams.get("days") ?? 30) || 30, 1), 366);
    const thrParam = Number(url.searchParams.get("threshold") ?? 25);
    const threshold: SantRocThreshold = (SANT_ROC_THRESHOLDS as readonly number[]).includes(thrParam) ? (thrParam as SantRocThreshold) : 25;
    const fromDay = localParts(new Date(Date.now() - (days - 1) * 86_400_000), tz).local_date;
    return withCache(request, `${path}?days=${days}&threshold=${threshold}`, SANT_ROC_TTL, async () => {
      const ids = SANT_ROC_PARKINGS.join(",");
      const [cap, closed, live] = await env.DB.batch<Record<string, unknown>>([
        env.DB.prepare(`SELECT SUM(capacity) AS capacity FROM parkings WHERE id IN (${ids})`),
        // Dies tancats: taula precomputada (una fila per dia).
        env.DB.prepare("SELECT * FROM daily_santroc WHERE day >= ?1 AND day < ?2 ORDER BY day").bind(fromDay, today),
        // Avui: càlcul en viu sobre els minuts d'avui.
        // SQLite: amb un únic MIN() a la consulta, la columna nua "ts" pren el valor de la fila del mínim.
        env.DB.prepare(
          `SELECT day, COUNT(*) AS minutes, MIN(free) AS min_free, ts AS min_ts,
                  SUM(CASE WHEN free < ?2 THEN 1 ELSE 0 END) AS minutes_below
           FROM (
             SELECT ts, MIN(local_date) AS day, SUM(available) AS free
             FROM readings
             WHERE parking_id IN (${ids}) AND local_date = ?1
             GROUP BY ts
             HAVING COUNT(*) = ${SANT_ROC_PARKINGS.length}
           )
           GROUP BY day`,
        ).bind(today, threshold),
      ]);
      const capacity = Number((cap?.results[0] as { capacity: number | null } | undefined)?.capacity ?? 0);
      const closedRows = (closed?.results ?? []) as unknown as DailySantRocRow[];
      const liveRows = (live?.results ?? []) as unknown as SantRocDayRow[];
      const belowKey = `below_${threshold}` as const;
      const dayRows: SantRocDayRow[] = [
        ...closedRows.map((r) => ({ day: r.day, minutes: r.minutes, min_free: r.min_free, min_ts: r.min_ts, minutes_below: r[belowKey] })),
        ...liveRows,
      ];
      const payload: SantRocResponse = {
          parking_ids: [...SANT_ROC_PARKINGS],
          capacity,
          threshold,
          days: dayRows.map((r) => ({
            day: r.day,
            minutes: r.minutes,
            min_free: r.min_free,
            min_at_utc: isoUtc(r.min_ts),
            min_at_local: localIso(r.min_ts, tz),
            minutes_below: r.minutes_below,
          })),
      };
      return json(payload, { maxAge: SANT_ROC_TTL });
    });
  }

  if (path === "/api/days") {
    // Es compta des de `hourly` (una fila per hora i pàrquing, ~72 al dia) i no
    // des de `readings` (~4.320 al dia): el recompte per dia hi és igualment,
    // com a suma de `n`, i costa unes seixanta vegades menys de llegir. Un dia
    // tancat hi és sencer; el dia en curs només hi surt fins a l'última hora
    // agregada, i el dashboard ja no en mostra el recompte.
    return withCache(request, path, DERIVED_FROM_HOURLY_TTL, async () => {
      // El `hour_ts` acota el recorregut; el `local_date` descarta el dia del
      // límit, que hi entra a mitges perquè el tall és un instant UTC i els dies
      // són locals. Amb el `LIMIT` sol no n'hi ha prou: només el descartaria si
      // a la finestra hi hagués 401 dies amb dades, i amb forats no hi són.
      const from = nowTs - (DAYS_LISTED + 1) * 86_400;
      const { results } = await env.DB.prepare(
        `SELECT local_date AS day, SUM(n) AS rows_ FROM hourly
         WHERE hour_ts >= ?1 AND local_date > ?2
         GROUP BY local_date ORDER BY local_date DESC LIMIT ${DAYS_LISTED}`,
      )
        .bind(from, localParts(new Date(from * 1000), tz).local_date)
        .all<{ day: string; rows_: number }>();
      const out: DayCount[] = results.map((r) => ({ day: r.day, rows: r.rows_ }));
      return json(out, { maxAge: DERIVED_FROM_HOURLY_TTL });
    });
  }

  return json({ error: "no trobat" }, { status: 404 });
}

// ---------------------------------------------------------------------------
// Entrades del Worker
// ---------------------------------------------------------------------------

export default {
  async fetch(request, env): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname.startsWith("/api/") || pathname.startsWith("/data/")) {
      try {
        return await handleApi(request, env);
      } catch (e) {
        console.error("api error", e);
        return json({ error: "error intern", detail: errorMessage(e) }, { status: 500, maxAge: 0 });
      }
    }
    return env.ASSETS.fetch(request);
  },

  async scheduled(event, env, ctx): Promise<void> {
    if (event.cron === CRON_HOURLY) {
      ctx.waitUntil(hourlyMaintenance(env, new Date(event.scheduledTime)));
      return;
    }
    // Les dues fonts van alhora i per separat: si una falla, l'altra s'escriu igualment.
    const now = new Date(event.scheduledTime);
    const [saba, city] = await Promise.allSettled([scrapeAll(env, now), scrapeCity(env, now)]);
    if (saba.status === "fulfilled") {
      const summary = saba.value.outcomes
        .map((o) => (o.error !== undefined ? `${o.id}:ERR(${o.error})` : `${o.id}:${o.available}/${o.capacity}`))
        .join(" ");
      console.log(`scrape ${isoUtc(saba.value.ts)} ${summary}`);
    } else console.error("scrape saba", errorMessage(saba.reason));
    if (city.status === "fulfilled") console.log(`scrape city ${city.value.summary}`);
    else console.error("scrape city", errorMessage(city.reason));
  },
} satisfies ExportedHandler<Env>;
