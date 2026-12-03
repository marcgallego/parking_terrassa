/**
 * Contracte de l'API: única definició de les respostes JSON del Worker.
 *
 * L'importen tant `src/` (que les produeix) com `web/` (que les consumeix), de
 * manera que un canvi de nom o de tipus en una resposta trenca la compilació en
 * lloc de trencar el dashboard en execució.
 */

export type Slug = "placa-vella" | "ajuntament-mercat" | "dr-robert";

/** Una lectura: una fila del CSV i de `/api/day/AAAA-MM-DD`. */
export interface OccupancyRecord {
  timestamp_utc: string;
  timestamp_local: string;
  parking_id: number;
  parking_slug: Slug;
  capacity: number;
  available: number;
  occupied: number;
  occupancy_pct: number;
}

/**
 * Un pàrquing dins de `/api/day/AAAA-MM-DD/series`. Genèric per l'slug perquè
 * `/api/city/day/AAAA-MM-DD/series` en fa servir la mateixa forma, amb el codi
 * municipal a `parking_id` i qualsevol slug.
 */
export interface DaySeriesParking<S extends string = Slug> {
  parking_id: number;
  parking_slug: S;
  /** [segons Unix (UTC), places lliures, capacitat], un per minut amb lectura, en ordre de temps */
  points: [number, number, number][];
}

/**
 * `/api/day/AAAA-MM-DD/series`: les mateixes lectures que `/api/day/AAAA-MM-DD`,
 * agrupades per pàrquing i sense camps derivats. Pesa unes deu vegades menys
 * i és el que carrega el dashboard.
 */
export interface DaySeriesResponse<S extends string = Slug> {
  day: string;
  parkings: DaySeriesParking<S>[];
}

/** Fitxa d'un pàrquing: `/api/parkings`. */
export interface ParkingInfo {
  id: number;
  slug: Slug;
  name: string;
  url: string;
  capacity: number;
  lat: number;
  lon: number;
}

export interface LatestParking {
  parking_id: number;
  parking_slug: Slug;
  name: string;
  timestamp_utc: string;
  timestamp_local: string;
  capacity: number;
  available: number;
  occupied: number;
  occupancy_pct: number;
  /** [segons Unix, places lliures] de les últimes 3 hores */
  spark: [number, number][];
}

/** `/api/latest` */
export interface LatestResponse {
  generated_at: string;
  parkings: LatestParking[];
}

/** `/api/hourly?days=N` */
export interface HourlyRecord {
  hour_utc: string;
  hour_local: string;
  parking_id: number;
  parking_slug: Slug;
  capacity: number;
  n: number;
  avg_available: number;
  min_available: number;
  max_available: number;
  avg_occupancy_pct: number;
}

export interface HeatmapCell {
  parking_id: number;
  parking_slug: Slug;
  dow: number;
  hour: number;
  avg_occupancy_pct: number;
  n: number;
}

/** `/api/heatmap?weeks=N` */
export interface HeatmapResponse {
  weeks: number;
  cells: HeatmapCell[];
}

export interface SantRocDay {
  day: string;
  /** minuts amb lectura dels dos pàrquings */
  minutes: number;
  min_free: number;
  min_at_utc: string;
  min_at_local: string;
  minutes_below: number;
}

/** `/api/santroc?days=N&threshold=T` */
export interface SantRocResponse {
  parking_ids: number[];
  capacity: number;
  threshold: number;
  days: SantRocDay[];
}

/** `/api/days` */
export interface DayCount {
  day: string;
  rows: number;
}

/** Un canvi de capacitat publicada per saba.es, detectat durant la captura. */
export interface CapacityChange {
  ts: string;
  parking_id: number;
  /** capacitat que el Worker tenia per esperada */
  expected: number;
  /** capacitat que saba.es publicava en aquell moment */
  observed: number;
}

export interface ScrapeError {
  ts: string;
  parking_id: number | null;
  message: string;
  /**
   * Tros de la pàgina que no s'ha sabut llegir, per poder diagnosticar-ho.
   * Només es demana amb `?html=1`; és null si no s'ha demanat o si la pàgina no
   * es va arribar a descarregar (per exemple, un error HTTP).
   */
  html: string | null;
}

/** `/api/status` */
export interface StatusResponse {
  /** false si la captura fa massa estona que no escriu o hi ha canvis de capacitat sense revisar */
  healthy: boolean;
  /** motius pels quals `healthy` és false; llista buida si tot va bé */
  issues: string[];
  last_reading_utc: string | null;
  first_reading_utc: string | null;
  /** minuts des de l'última lectura escrita, o null si no n'hi ha cap */
  stale_minutes: number | null;
  /** lectures escrites avui (hora local). Consulta indexada, acotada a un sol dia. */
  readings_today: number;
  /**
   * Total de files de `readings`. Només es calcula si es demana amb `?totals=1`,
   * perquè obliga a recórrer tota la taula; altrament és null.
   */
  readings: number | null;
  /**
   * Última lectura del servei municipal (`city_readings`), que és la font
   * principal. Hora de la mesura que publica l'Ajuntament, no de la captura.
   */
  city_last_reading_utc: string | null;
  /** minuts des de l'última lectura municipal, o null si no n'hi ha cap */
  city_stale_minutes: number | null;
  recent_errors: ScrapeError[];
  /** canvis de capacitat dels últims 30 dies, els més recents primer */
  recent_capacity_changes: CapacityChange[];
}

// ---------------------------------------------------------------------------
// Pàrquings públics de Terrassa (servei municipal): /api/city/*
// ---------------------------------------------------------------------------

/** Fitxa d'un pàrquing del servei municipal: `/api/city/parkings`. */
export interface CityParkingInfo {
  /** codi del servei municipal (CODI_PQ) */
  code: number;
  slug: string;
  name: string;
  lat: number;
  lon: number;
  /** id del mateix pàrquing a saba.es (i a `/api/parkings`), si és un Saba */
  saba_id: number | null;
  first_seen_utc: string;
}

/** Estat d'un pàrquing a `/api/city/latest`. Els que no publiquen dades hi surten amb nulls. */
export interface CityLatestParking extends CityParkingInfo {
  /** instant de la mesura publicada; null si no n'hi ha cap de les últimes 3 hores */
  timestamp_utc: string | null;
  timestamp_local: string | null;
  /** estat publicat (per exemple, LIBRE) */
  status: string | null;
  capacity: number | null;
  available: number | null;
  occupied: number | null;
  occupancy_pct: number | null;
  /** true si la mesura és prou recent per donar-la per vigent */
  live: boolean;
  /** [segons Unix, places lliures] de les últimes 3 hores */
  spark: [number, number][];
}

/** `/api/city/latest` */
export interface CityLatestResponse {
  generated_at: string;
  /** minuts a partir dels quals una mesura ja no es dona per vigent */
  live_minutes: number;
  parkings: CityLatestParking[];
}

/** `/api/city/day/AAAA-MM-DD/series`: `parking_id` és el codi municipal. */
export type CityDaySeriesResponse = DaySeriesResponse<string>;

/** Una lectura municipal: una fila de `/data/city/AAAA-MM-DD.csv` i de `/api/city/day/AAAA-MM-DD`. */
export interface CityRecord {
  /** instant de la mesura publicada, amb segons */
  timestamp_utc: string;
  timestamp_local: string;
  parking_code: number;
  parking_slug: string;
  capacity: number;
  available: number;
  occupied: number;
  occupancy_pct: number;
  status: string;
}

/** `/api/city/hourly?days=N` */
export interface CityHourlyRecord {
  hour_utc: string;
  hour_local: string;
  code: number;
  slug: string;
  capacity: number;
  n: number;
  avg_available: number;
  min_available: number;
  max_available: number;
  avg_occupancy_pct: number;
}
