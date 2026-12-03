/**
 * Constants que comparteixen les dues captures (`index.ts`, saba.es, i
 * `city.ts`, el servei municipal).
 *
 * Viuen a part perquè el mòdul principal d'un Worker només pot exportar
 * funcions i handlers: una constant exportada des d'`index.ts` fa que el
 * runtime no arrenqui.
 */

export const USER_AGENT =
  "parking-terrassa-dataset/1.0 (open parking occupancy dataset; Cloudflare Workers)";

export const FETCH_TIMEOUT_MS = 20_000;

/** Hores que es reagrupen a cada execució horària. */
export const HOURLY_WINDOW_HOURS = 3;

/**
 * Hores que es reagrupen un cop al dia, per tapar els forats que hagi deixat
 * qualsevol aturada de menys de dos dies. És la consulta més cara del
 * manteniment (llegeix dos dies de lectures), i per això va un cop al dia.
 */
export const HOURLY_CATCHUP_HOURS = 48;

/**
 * Vida a la cache dels endpoints que es calculen des de `hourly`
 * (`/api/hourly`, `/api/heatmap`, `/api/days`).
 *
 * `hourly` només es reescriu un cop per hora (el cron del minut 7), de manera
 * que qualsevol vida més curta que una hora no dona cap frescor: només fa
 * repetir la mateixa consulta a D1. Un quart d'hora deixa quatre oportunitats
 * de recollir cada agregat nou —marge de sobres si un cron s'endarrereix— i
 * costa una quarta part de lectures.
 */
export const DERIVED_FROM_HOURLY_TTL = 900;

/**
 * Dies que llista `/api/days`, i alhora l'acotament del recorregut de `hourly`.
 *
 * El `LIMIT` sol no evitava res: s'aplica després d'agrupar, així que la
 * consulta recorria `hourly` sencera (`SCAN`) i cada dia nou la feia una mica
 * més cara, per sempre. Acotar-la pel `hour_ts` —que és el primer camp de la
 * clau primària— la converteix en un recorregut de rang (`SEARCH`).
 *
 * El rang es demana amb un dia de marge i el dia del límit es descarta
 * explícitament pel `local_date`: com que el tall és un instant UTC i els dies
 * són locals, aquell dia hi entra a mitges i en sortiria el recompte curt. El
 * `LIMIT` sol no el tapa, perquè només el descartaria si a la finestra hi
 * hagués 401 dies amb dades. Amb el marge i el descart, els que es llisten són
 * sempre sencers.
 *
 * Amb dades seguides el resultat és idèntic al d'abans: els dies que en queden
 * fora són els que el `LIMIT` ja descartava. El que sí que canvia és què vol
 * dir el llistat si hi ha forats: passa a ser «els dies amb dades dels últims
 * 400» i no «els últims 400 dies amb dades».
 */
export const DAYS_LISTED = 400;

/** Còpia pública de les dades (branca `data`), on la GitHub Action munta els CSV mensuals. */
export const DEFAULT_DATA_MIRROR_URL = "https://raw.githubusercontent.com/marcgallego/parking_terrassa/data/data";

/**
 * Hores després de mitjanit a partir de les quals el mes anterior es dona per
 * tancat. La còpia del seu últim dia es fa a les 01:20 UTC (02:20 o 03:20 locals)
 * i GitHub Actions la pot endarrerir; abans d'això el fitxer mensual encara no
 * porta l'últim dia i no s'ha de guardar un dia sencer a la cache.
 */
export const MONTH_CLOSED_AFTER_HOURS = 12;
