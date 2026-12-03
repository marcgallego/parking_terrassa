/**
 * Pàrquings públics de Terrassa segons el servei de l'Ajuntament: la font
 * principal del projecte.
 *
 * L'Ajuntament publica l'estat dels pàrquings de la ciutat a
 * `emap.terrassa.cat/transitTerrassa/parquings.asmx`, el mateix servei que
 * alimenta els rètols de places lliures. Té diversos formats (GeoRSS, KML,
 * text); es fa servir `list`, que és XML net i porta tots els pàrquings en una
 * sola petició. Hi surten els tres pàrquings Saba que es capturen de saba.es,
 * amb les mateixes xifres, i uns quants més: Vapor Gran, Vapor Ventalló, Sant
 * Leopold i Av. Barcelona, a més d'una desena que el servei llista però de
 * què no publica dades.
 *
 * Cada pàrquing porta l'hora de la seva mesura, i s'actualitza cada cinc
 * minuts, aproximadament (l'hora avança encara que la xifra no canviï). Per
 * això la clau de cada lectura és aquesta hora, i no la de la captura: la
 * captura és cada minut, i la mateixa mesura es veu unes quantes vegades
 * seguides, però INSERT OR IGNORE només en desa la primera.
 */

import type {
  CityDaySeriesResponse,
  CityHourlyRecord,
  CityLatestParking,
  CityLatestResponse,
  CityParkingInfo,
  CityRecord,
  DayCount,
} from "../shared/api";
import {
  DAYS_LISTED,
  DEFAULT_DATA_MIRROR_URL,
  DERIVED_FROM_HOURLY_TTL,
  FETCH_TIMEOUT_MS,
  HOURLY_WINDOW_HOURS,
  MONTH_CLOSED_AFTER_HOURS,
  USER_AGENT,
} from "./constants";
import {
  csv,
  daySeries,
  errorMessage,
  fetchMirror,
  isoUtc,
  json,
  localIso,
  localParts,
  monthMirrorUrl,
  pct,
  utcOffsetMinutes,
  withCache,
} from "./index";
import type { Env, ReadingRow, SeriesSource } from "./index";

/** Llistat de tots els pàrquings, en XML. `parkings=` buit vol dir tots. */
export const CITY_FEED_URL = "https://emap.terrassa.cat/transitTerrassa/parquings.asmx/list?parkings=";

/**
 * Pàrquings del servei municipal que són els mateixos que es capturen de
 * saba.es: codi municipal → id de saba.es. Comprovat comparant les xifres de
 * totes dues fonts al mateix minut (coincideixen les places lliures; les
 * totals, no sempre: el servei municipal en dona unes quantes menys).
 */
export const SABA_BY_CODE: ReadonlyMap<number, number> = new Map([
  [8, 53], // Dr. Robert
  [9, 54], // Plaça Vella
  [11, 55], // Raval de Montserrat = Saba Ajuntament-Mercat
]);

/**
 * Antiguitat màxima d'una mesura per desar-la. El servei llista pàrquings que
 * fa mesos que no actualitza (la plaça del Progrés porta una mesura del 2025,
 * amb zero places), i aquestes no s'han de desar com si fossin d'avui. Sis
 * hores deixen marge per a una aturada del servei o de la captura.
 */
const MAX_READING_AGE_S = 6 * 3600;
/** Mesura posterior a ara que encara s'accepta (rellotges que no van a l'una). */
const MAX_FUTURE_S = 5 * 60;
/**
 * Minuts a partir dels quals la mesura d'un pàrquing ja no es dona per vigent.
 * El servei actualitza cada cinc minuts i la captura en veu cada mesura amb uns
 * minuts de retard: vint minuts són tres actualitzacions perdudes.
 */
export const CITY_LIVE_MINUTES = 20;
/** Finestra de l'spark i de la consulta de `/api/city/latest`. */
const SPARK_S = 3 * 3600;
/**
 * Quant pot arribar tard una lectura municipal a D1, comptat des de l'hora de
 * la seva mesura: el servei la publica uns minuts després de prendre-la, i la
 * captura la recull al minut següent. Vegeu `LATE_WRITE_GRACE_S` a index.ts.
 */
const CITY_LATE_WRITE_GRACE_S = 15 * 60;
/** Caràcters de la resposta que es desen quan no se sap llegir. */
const ERROR_BODY_CHARS = 1000;

// ---------------------------------------------------------------------------
// Lectura del servei
// ---------------------------------------------------------------------------

export interface CityFeedItem {
  code: number;
  slug: string;
  /** nom publicat, sense l'asterisc que el servei posa davant d'alguns */
  name: string;
  lat: number;
  lon: number;
  /** instant de la mesura, segons Unix (UTC); null si el servei no en dona cap */
  ts: number | null;
  capacity: number;
  available: number;
  status: string;
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

export function decodeXml(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === "#") {
      const n = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : Number(e.slice(1));
      return Number.isFinite(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : m;
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

/** Contingut d'una etiqueta dins d'un bloc. "" si és buida (`<data_act />`), undefined si no hi és. */
function tag(block: string, name: string): string | undefined {
  const m = new RegExp(`<${name}\\s*/>|<${name}>([\\s\\S]*?)</${name}>`).exec(block);
  if (!m) return undefined;
  return decodeXml((m[1] ?? "").trim());
}

/** Slug estable a partir del nom: minúscules, sense accents, guions. */
export function slugify(name: string): string {
  return name
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/·/g, "")
    .toLowerCase()
    .replace(/&/g, " i ")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/**
 * Converteix una data i hora locals (les que publica el servei, sense zona) a
 * segons Unix.
 *
 * L'hora de l'1 al 2 de la matinada (hora d'hivern) de l'últim diumenge
 * d'octubre passa dues vegades; d'entre els instants possibles es tria el més
 * tardà que no sigui posterior a `nowTs`, que és el que la captura pot haver
 * vist. L'hora que no existeix (la que se salta a la primavera) es llegeix amb
 * el desplaçament d'abans del canvi.
 */
export function localToUtc(day: string, time: string, tz: string, nowTs: number): number | null {
  const d = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(day);
  const t = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(time);
  if (!d || !t) return null;
  const asUtc =
    Date.UTC(Number(d[3]), Number(d[2]) - 1, Number(d[1]), Number(t[1]), Number(t[2]), Number(t[3] ?? 0)) / 1000;
  // Date.UTC passa per sobre de dates impossibles (32/01 és l'1/02): es descarten.
  const back = new Date(asUtc * 1000);
  if (!Number.isFinite(asUtc) || back.getUTCDate() !== Number(d[1]) || back.getUTCMonth() + 1 !== Number(d[2]) || back.getUTCHours() !== Number(t[1])) return null;
  const offsets = new Set([utcOffsetMinutes(asUtc - 6 * 3600, tz), utcOffsetMinutes(asUtc + 6 * 3600, tz)]);
  const valid: number[] = [];
  for (const off of offsets) {
    const cand = asUtc - off * 60;
    if (utcOffsetMinutes(cand, tz) === off) valid.push(cand);
  }
  if (!valid.length) return asUtc - utcOffsetMinutes(asUtc - 6 * 3600, tz) * 60;
  valid.sort((a, b) => a - b);
  const past = valid.filter((v) => v <= nowTs + MAX_FUTURE_S);
  return past.length ? (past[past.length - 1] as number) : (valid[0] as number);
}

/**
 * Llegeix la resposta de `list`. Llença un error si no hi ha cap pàrquing (el
 * servei ha respost una altra cosa) o si en falta algun camp bàsic.
 */
export function parseCityList(xml: string, tz: string, nowTs: number): CityFeedItem[] {
  const blocks = [...xml.matchAll(/<dataParquing>([\s\S]*?)<\/dataParquing>/g)].map((m) => m[1] ?? "");
  if (!blocks.length) throw new Error("la resposta no porta cap <dataParquing>");
  const items: CityFeedItem[] = [];
  const slugs = new Set<string>();
  for (const b of blocks) {
    const code = Number(tag(b, "codi"));
    const name = (tag(b, "nom") ?? "").replace(/^\*+\s*/, "").trim();
    const lat = Number(tag(b, "latitud"));
    const lon = Number(tag(b, "longitud"));
    if (!Number.isInteger(code) || code <= 0 || !name || !Number.isFinite(lat) || !Number.isFinite(lon)) {
      throw new Error(`pàrquing amb dades bàsiques que no es poden llegir: ${b.slice(0, 200).replace(/\s+/g, " ")}`);
    }
    let slug = slugify(name) || `parquing-${code}`;
    if (slugs.has(slug)) slug = `${slug}-${code}`;
    slugs.add(slug);
    const dayStr = tag(b, "data_act") ?? "";
    const timeStr = tag(b, "time_act") ?? "";
    items.push({
      code,
      slug,
      name,
      lat,
      lon,
      ts: dayStr && timeStr ? localToUtc(dayStr, timeStr, tz, nowTs) : null,
      capacity: Number(tag(b, "places_totals") ?? NaN),
      available: Number(tag(b, "places_lliures") ?? NaN),
      status: tag(b, "estat") ?? "",
    });
  }
  return items;
}

/** Si una mesura del servei es pot desar: recent, amb capacitat i places lliures versemblants. */
export function isUsableReading(it: CityFeedItem, nowTs: number): it is CityFeedItem & { ts: number } {
  return (
    it.ts !== null &&
    it.ts >= nowTs - MAX_READING_AGE_S &&
    it.ts <= nowTs + MAX_FUTURE_S &&
    Number.isInteger(it.capacity) &&
    it.capacity > 0 &&
    it.capacity <= 5000 &&
    Number.isInteger(it.available) &&
    it.available >= 0 &&
    it.available <= it.capacity
  );
}

// ---------------------------------------------------------------------------
// Captura i agregat
// ---------------------------------------------------------------------------

async function fetchFeed(): Promise<string> {
  const res = await fetch(CITY_FEED_URL, {
    headers: { "User-Agent": USER_AGENT, Accept: "text/xml", "Cache-Control": "no-cache" },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    cf: { cacheTtl: 0 },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
}

/**
 * Captura del servei municipal: una petició per a tots els pàrquings.
 *
 * Escriu dues coses, en lots separats perquè una fallada de l'una no s'endugui
 * l'altra:
 * - les lectures, amb INSERT OR IGNORE: una mesura que ja s'havia vist no
 *   escriu res;
 * - la fitxa de cada pàrquing, amb un upsert que només escriu si el nom o les
 *   coordenades han canviat. En el cas normal, cap fila escrita.
 *
 * No llegeix res de D1, com la captura de saba.es.
 */
export async function scrapeCity(env: Env, now = new Date()): Promise<{ summary: string }> {
  const tz = env.LOCAL_TZ ?? "Europe/Madrid";
  const seenTs = Math.floor(now.getTime() / 60_000) * 60;
  const nowTs = Math.floor(now.getTime() / 1000);
  let body: string | undefined;
  let items: CityFeedItem[];
  try {
    body = await fetchFeed();
    items = parseCityList(body, tz, nowTs);
  } catch (e) {
    const msg = `ajuntament: ${errorMessage(e)}`;
    await env.DB.prepare("INSERT INTO scrape_errors (ts, parking_id, message, html) VALUES (?, NULL, ?, ?)")
      .bind(seenTs, msg, body === undefined ? null : body.slice(0, ERROR_BODY_CHARS))
      .run();
    throw new Error(msg);
  }

  const usable = items.filter((it) => isUsableReading(it, nowTs));
  const ins = env.DB.prepare(
    `INSERT OR IGNORE INTO city_readings
       (ts, code, capacity, available, status, seen_ts, local_date, local_hour, local_dow)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const readings = usable.map((it) => {
    const lp = localParts(new Date(it.ts * 1000), tz);
    return ins.bind(it.ts, it.code, it.capacity, it.available, it.status, seenTs, lp.local_date, lp.local_hour, lp.local_dow);
  });
  const upsert = env.DB.prepare(
    `INSERT INTO city_parkings (code, slug, name, lat, lon, first_seen) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
     ON CONFLICT (code) DO UPDATE SET name = excluded.name, lat = excluded.lat, lon = excluded.lon
     WHERE city_parkings.name IS NOT excluded.name OR city_parkings.lat IS NOT excluded.lat OR city_parkings.lon IS NOT excluded.lon`,
  );
  const catalog = items.map((it) => upsert.bind(it.code, it.slug, it.name, it.lat, it.lon, seenTs));
  const [r, c] = await Promise.allSettled([
    readings.length ? env.DB.batch(readings) : Promise.resolve([]),
    env.DB.batch(catalog),
  ]);
  if (c.status === "rejected") console.error("city: no s'ha pogut posar al dia la fitxa", errorMessage(c.reason));
  if (r.status === "rejected") throw r.reason;
  const written = r.value.reduce((n, x) => n + (x.meta?.changes ?? 0), 0);
  return {
    summary: `${usable.length}/${items.length} amb dades, ${written} noves: ${usable.map((it) => `${it.code}:${it.available}/${it.capacity}`).join(" ")}`,
  };
}

/** Agregat horari de les lectures municipals, com `aggregateHourly` per a les de saba.es. */
export async function aggregateCityHourly(env: Env, now = new Date(), hours = HOURLY_WINDOW_HOURS): Promise<void> {
  const currentHour = Math.floor(now.getTime() / 3_600_000) * 3600;
  const from = currentHour - hours * 3600;
  await env.DB.prepare(
    `INSERT OR REPLACE INTO city_hourly
       (hour_ts, code, local_date, local_hour, local_dow, n, capacity, avg_available, min_available, max_available)
     SELECT (ts / 3600) * 3600, code, MIN(local_date), MIN(local_hour), MIN(local_dow),
            COUNT(*), MAX(capacity), AVG(available), MIN(available), MAX(available)
     FROM city_readings
     WHERE ts >= ?1 AND ts < ?2
     GROUP BY (ts / 3600) * 3600, code`,
  )
    .bind(from, currentHour)
    .run();
}

// ---------------------------------------------------------------------------
// API
// ---------------------------------------------------------------------------

interface CityParkingRow {
  code: number;
  slug: string;
  name: string;
  lat: number;
  lon: number;
  first_seen: number;
}

interface CityReadingRow {
  ts: number;
  code: number;
  slug: string;
  capacity: number;
  available: number;
  status: string;
}

const toInfo = (p: CityParkingRow): CityParkingInfo => ({
  code: p.code,
  slug: p.slug,
  name: p.name,
  lat: p.lat,
  lon: p.lon,
  saba_id: SABA_BY_CODE.get(p.code) ?? null,
  first_seen_utc: isoUtc(p.first_seen),
});

async function cityReadings(env: Env, where: string, binds: (string | number)[]): Promise<CityReadingRow[]> {
  const { results } = await env.DB.prepare(
    `SELECT r.ts, r.code, p.slug, r.capacity, r.available, r.status
     FROM city_readings r JOIN city_parkings p ON p.code = r.code
     WHERE ${where}
     ORDER BY r.ts, r.code`,
  )
    .bind(...binds)
    .all<CityReadingRow>();
  return results;
}

/** Les lectures en la forma de `toDaySeries`, amb el codi municipal com a id. */
export const CITY_SOURCE: SeriesSource<string> = {
  prefix: "/api/city",
  graceS: CITY_LATE_WRITE_GRACE_S,
  query: async (env, where, binds) =>
    (await cityReadings(env, where, binds)).map(
      (r): ReadingRow<string> => ({ ts: r.ts, parking_id: r.code, slug: r.slug, capacity: r.capacity, available: r.available }),
    ),
};

const CITY_CSV_HEADER =
  "timestamp_utc,timestamp_local,parking_code,parking_slug,capacity,available,occupied,occupancy_pct,status\n";

export function toCityRecord(r: CityReadingRow, tz: string): CityRecord {
  return {
    timestamp_utc: isoUtc(r.ts),
    timestamp_local: localIso(r.ts, tz),
    parking_code: r.code,
    parking_slug: r.slug,
    capacity: r.capacity,
    available: r.available,
    occupied: r.capacity - r.available,
    occupancy_pct: pct(r.capacity, r.available),
    status: r.status,
  };
}

/** Un camp de CSV: entre cometes si porta comes, cometes o salts de línia. */
const csvField = (s: string): string => (/[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);

export function toCityCsv(records: readonly CityRecord[]): string {
  let out = CITY_CSV_HEADER;
  for (const x of records) {
    out += `${x.timestamp_utc},${x.timestamp_local},${x.parking_code},${csvField(x.parking_slug)},${x.capacity},${x.available},${x.occupied},${x.occupancy_pct},${csvField(x.status)}\n`;
  }
  return out;
}

/**
 * Construeix `/api/city/latest` a partir de la fitxa i de les lectures de les
 * últimes 3 hores. Hi surten tots els pàrquings de la fitxa: els que no
 * publiquen dades, amb nulls.
 */
export function buildCityLatest(
  parkings: readonly CityParkingRow[],
  recent: readonly CityReadingRow[],
  nowTs: number,
  tz: string,
): CityLatestResponse {
  const byCode = new Map<number, { last: CityReadingRow; spark: [number, number][] }>();
  for (const r of recent) {
    const e = byCode.get(r.code);
    if (e) {
      e.last = r;
      e.spark.push([r.ts, r.available]);
    } else byCode.set(r.code, { last: r, spark: [[r.ts, r.available]] });
  }
  const out: CityLatestParking[] = parkings.map((p) => {
    const e = byCode.get(p.code);
    if (!e) {
      return {
        ...toInfo(p),
        timestamp_utc: null,
        timestamp_local: null,
        status: null,
        capacity: null,
        available: null,
        occupied: null,
        occupancy_pct: null,
        live: false,
        spark: [],
      };
    }
    const l = e.last;
    return {
      ...toInfo(p),
      timestamp_utc: isoUtc(l.ts),
      timestamp_local: localIso(l.ts, tz),
      status: l.status,
      capacity: l.capacity,
      available: l.available,
      occupied: l.capacity - l.available,
      occupancy_pct: pct(l.capacity, l.available),
      live: nowTs - l.ts <= CITY_LIVE_MINUTES * 60,
      spark: e.spark,
    };
  });
  return { generated_at: isoUtc(nowTs), live_minutes: CITY_LIVE_MINUTES, parkings: out };
}

export interface CityApiContext {
  url: URL;
  tz: string;
  today: string;
  isPast: (day: string) => boolean;
  nowTs: number;
}

/** Rutes `/api/city/*` i `/data/city/*`. Retorna null si la ruta no és de les seves. */
export async function handleCityApi(request: Request, env: Env, ctx: CityApiContext): Promise<Response | null> {
  const { url, tz, today, isPast, nowTs } = ctx;
  const path = url.pathname;

  if (path === "/api/city/parkings") {
    return withCache(request, path, 3600, async () => {
      const { results } = await env.DB.prepare("SELECT * FROM city_parkings ORDER BY code").all<CityParkingRow>();
      return json(results.map(toInfo), { maxAge: 3600 });
    });
  }

  if (path === "/api/city/latest") {
    // Un minut, com /api/latest: és el ritme de la captura. Unes 250 files.
    return withCache(request, path, 60, async () => {
      const [fitxa, recent] = await env.DB.batch<Record<string, unknown>>([
        env.DB.prepare("SELECT * FROM city_parkings ORDER BY code"),
        env.DB.prepare(
          `SELECT r.ts, r.code, p.slug, r.capacity, r.available, r.status
           FROM city_readings r JOIN city_parkings p ON p.code = r.code
           WHERE r.ts >= ?1 ORDER BY r.ts, r.code`,
        ).bind(nowTs - SPARK_S),
      ]);
      const payload = buildCityLatest(
        (fitxa?.results ?? []) as unknown as CityParkingRow[],
        (recent?.results ?? []) as unknown as CityReadingRow[],
        nowTs,
        tz,
      );
      return json(payload, { maxAge: 60 });
    });
  }

  const seriesMatch = path.match(/^\/api\/city\/day\/(\d{4}-\d{2}-\d{2})\/series$/);
  if (seriesMatch) {
    const day = seriesMatch[1] as string;
    const maxAge = isPast(day) ? 86_400 : 60;
    return withCache(request, path, maxAge, async () => {
      const data: CityDaySeriesResponse = await daySeries(request, env, day, today, tz, nowTs, CITY_SOURCE);
      return json(data, { maxAge });
    });
  }

  const dayMatch = path.match(/^\/api\/city\/day\/(\d{4}-\d{2}-\d{2})$/) ?? path.match(/^\/data\/city\/(\d{4}-\d{2}-\d{2})\.csv$/);
  if (dayMatch) {
    const day = dayMatch[1] as string;
    const asCsv = path.endsWith(".csv");
    const maxAge = isPast(day) ? 86_400 : 60;
    return withCache(request, path, maxAge, async () => {
      const recs = (await cityReadings(env, "r.local_date = ?1", [day])).map((r) => toCityRecord(r, tz));
      return asCsv ? csv(toCityCsv(recs), `parquings-terrassa-${day}.csv`, { maxAge }) : json(recs, { maxAge });
    });
  }

  // Mes sencer: com /data/AAAA-MM.csv, el munta la còpia diària (a `city/`) i aquí només es passa.
  const monthMatch = path.match(/^\/data\/city\/(\d{4}-\d{2})\.csv$/);
  if (monthMatch) {
    const month = monthMatch[1] as string;
    const closedMonth = localParts(new Date(Date.now() - MONTH_CLOSED_AFTER_HOURS * 3_600_000), tz).local_date.slice(0, 7);
    const maxAge = month < closedMonth ? 86_400 : 3600;
    return withCache(request, path, maxAge, async () => {
      const base = `${(env.DATA_MIRROR_URL ?? DEFAULT_DATA_MIRROR_URL).replace(/\/+$/, "")}/city`;
      const upstream = await fetchMirror(monthMirrorUrl(base, month));
      if (upstream.status === 404) {
        return json({ error: "no trobat", detail: `encara no hi ha cap còpia de ${month}; els dies solts són a /data/city/AAAA-MM-DD.csv` }, { status: 404 });
      }
      if (!upstream.ok || !upstream.body) {
        return json({ error: "còpia de dades no disponible", detail: `HTTP ${upstream.status}` }, { status: 502, maxAge: 0 });
      }
      const res = csv(upstream.body, `parquings-terrassa-${month}.csv`, { maxAge });
      const encoding = upstream.headers.get("Content-Encoding");
      if (encoding) res.headers.set("Content-Encoding", encoding);
      return res;
    }, { memory: false });
  }

  if (path === "/api/city/hourly") {
    const days = Math.min(Math.max(Number(url.searchParams.get("days") ?? 7) || 7, 1), 92);
    return withCache(request, `${path}?days=${days}`, DERIVED_FROM_HOURLY_TTL, async () => {
      const { results } = await env.DB.prepare(
        `SELECT h.hour_ts, h.code, p.slug, h.capacity, h.n, h.avg_available, h.min_available, h.max_available
         FROM city_hourly h JOIN city_parkings p ON p.code = h.code
         WHERE h.hour_ts >= ?1 ORDER BY h.hour_ts, h.code`,
      )
        .bind(nowTs - days * 86_400)
        .all<{ hour_ts: number; code: number; slug: string; capacity: number; n: number; avg_available: number; min_available: number; max_available: number }>();
      const out: CityHourlyRecord[] = results.map((r) => ({
        hour_utc: isoUtc(r.hour_ts),
        hour_local: localIso(r.hour_ts, tz),
        code: r.code,
        slug: r.slug,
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

  if (path === "/api/city/days") {
    // Com /api/days: des de l'agregat horari, acotat pel `hour_ts`.
    return withCache(request, path, DERIVED_FROM_HOURLY_TTL, async () => {
      const from = nowTs - (DAYS_LISTED + 1) * 86_400;
      const { results } = await env.DB.prepare(
        `SELECT local_date AS day, SUM(n) AS rows_ FROM city_hourly
         WHERE hour_ts >= ?1 AND local_date > ?2
         GROUP BY local_date ORDER BY local_date DESC LIMIT ${DAYS_LISTED}`,
      )
        .bind(from, localParts(new Date(from * 1000), tz).local_date)
        .all<{ day: string; rows_: number }>();
      const out: DayCount[] = results.map((r) => ({ day: r.day, rows: r.rows_ }));
      return json(out, { maxAge: DERIVED_FROM_HOURLY_TTL });
    });
  }

  return null;
}
