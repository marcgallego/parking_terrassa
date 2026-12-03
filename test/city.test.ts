/**
 * Proves de la lectura del servei municipal (`src/city.ts`): el punt on el
 * projecte depèn del format de l'Ajuntament, i l'hora local sense zona que
 * publica, que s'ha de convertir bé també els dies de canvi d'horari.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { buildCityLatest, decodeXml, isUsableReading, localToUtc, parseCityList, slugify, toCityCsv, toCityRecord } from "../src/city";

const TZ = "Europe/Madrid";
const secs = (iso: string): number => Math.floor(Date.parse(iso) / 1000);

/** Fragment real de `parquings.asmx/list?parkings=` (3 de desembre del 2026, 18:36). */
const SAMPLE = `<?xml version="1.0" encoding="utf-8"?>
<ArrayOfDataParquing xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:xsd="http://www.w3.org/2001/XMLSchema" xmlns="http://urgell.terrassa.cat">
  <dataParquing>
    <codi>1</codi>
    <nom>Sant Leopold</nom>
    <latitud>41.567108653053893</latitud>
    <longitud>2.012682557521845</longitud>
    <lletra_mu>L</lletra_mu>
    <color_mu_f>F9BFC1</color_mu_f>
    <color_mu_t>000000</color_mu_t>
    <data_act>03/12/2026</data_act>
    <time_act>18:26:08</time_act>
    <places_ocupades>45</places_ocupades>
    <places_lliures>73</places_lliures>
    <places_totals>118</places_totals>
    <estat>LIBRE</estat>
    <url>https://emap.terrassa.cat/it_terrassa/parking1.txt</url>
  </dataParquing>
  <dataParquing>
    <codi>3</codi>
    <nom>*Pl. Progrés</nom>
    <latitud>41.560600060025649</latitud>
    <longitud>2.0058953586464918</longitud>
    <lletra_mu>P</lletra_mu>
    <color_mu_f>353842</color_mu_f>
    <color_mu_t>FFFFFF</color_mu_t>
    <data_act>23/09/2025</data_act>
    <time_act>06:08:51</time_act>
    <places_ocupades>0</places_ocupades>
    <places_lliures>0</places_lliures>
    <places_totals>0</places_totals>
    <estat>LIBRE</estat>
    <url>https://emap.terrassa.cat/it_terrassa/parking3.txt</url>
  </dataParquing>
  <dataParquing>
    <codi>9</codi>
    <nom>Plaça Vella</nom>
    <latitud>41.5618409967238</latitud>
    <longitud>2.01084083314182</longitud>
    <lletra_mu>V</lletra_mu>
    <color_mu_f>FFFFFF</color_mu_f>
    <color_mu_t>000000</color_mu_t>
    <data_act>03/12/2026</data_act>
    <time_act>18:34:39</time_act>
    <places_ocupades>193</places_ocupades>
    <places_lliures>90</places_lliures>
    <places_totals>283</places_totals>
    <estat>LIBRE</estat>
    <url>https://emap.terrassa.cat/it_terrassa/parking9.txt</url>
  </dataParquing>
  <dataParquing>
    <codi>105</codi>
    <nom>Terrassa Est (Park &amp; Ride)</nom>
    <latitud>41.5672447596461</latitud>
    <longitud>2.0403895596665</longitud>
    <lletra_mu> </lletra_mu>
    <color_mu_f> </color_mu_f>
    <color_mu_t> </color_mu_t>
    <data_act />
    <time_act />
    <places_ocupades>0</places_ocupades>
    <places_lliures>0</places_lliures>
    <places_totals>0</places_totals>
    <estat>Sense dades</estat>
    <url>https://emap.terrassa.cat/it_terrassa/parking105.txt</url>
  </dataParquing>
</ArrayOfDataParquing>`;

const NOW = secs("2026-12-03T17:36:00Z");

test("llegeix tots els pàrquings, amb i sense dades", () => {
  const items = parseCityList(SAMPLE, TZ, NOW);
  assert.deepEqual(
    items.map((i) => [i.code, i.slug, i.name]),
    [
      [1, "sant-leopold", "Sant Leopold"],
      [3, "pl-progres", "Pl. Progrés"],
      [9, "placa-vella", "Plaça Vella"],
      [105, "terrassa-est-park-i-ride", "Terrassa Est (Park & Ride)"],
    ],
  );
  const pv = items[2]!;
  // 18:34:39 locals a l'hivern = 17:34:39 UTC
  assert.equal(pv.ts, secs("2026-12-03T17:34:39Z"));
  assert.deepEqual([pv.capacity, pv.available, pv.status], [283, 90, "LIBRE"]);
  assert.equal(items[3]!.ts, null);
  assert.equal(items[3]!.status, "Sense dades");
});

test("només es desen les mesures recents i versemblants", () => {
  const usable = parseCityList(SAMPLE, TZ, NOW).filter((i) => isUsableReading(i, NOW)).map((i) => i.code);
  // Pl. Progrés porta una mesura del 2025 amb zero places; Terrassa Est, cap.
  assert.deepEqual(usable, [1, 9]);
});

test("rebutja lliures per sobre de la capacitat", () => {
  const [it] = parseCityList(SAMPLE.replace("<places_lliures>73</places_lliures>", "<places_lliures>200</places_lliures>"), TZ, NOW);
  assert.equal(isUsableReading(it!, NOW), false);
});

test("una resposta sense pàrquings és un error", () => {
  assert.throws(() => parseCityList("<html><body>Runtime Error</body></html>", TZ, NOW), /dataParquing/);
});

test("hora local a UTC, també a l'estiu", () => {
  assert.equal(localToUtc("15/07/2026", "14:00:05", TZ, secs("2026-07-15T13:00:00Z")), secs("2026-07-15T12:00:05Z"));
  assert.equal(localToUtc("15/01/2026", "14:00:05", TZ, secs("2026-01-15T14:00:00Z")), secs("2026-01-15T13:00:05Z"));
  assert.equal(localToUtc("32/01/2026", "14:00", TZ, NOW), null);
  assert.equal(localToUtc("", "", TZ, NOW), null);
});

test("hora repetida a la tardor: el passat més recent", () => {
  // 2026-10-25: les 02:30 locals passen dues vegades, a les 00:30 i a les 01:30 UTC.
  const first = secs("2026-10-25T00:30:00Z"), second = secs("2026-10-25T01:30:00Z");
  assert.equal(localToUtc("25/10/2026", "02:30:00", TZ, first + 120), first);
  assert.equal(localToUtc("25/10/2026", "02:30:00", TZ, second + 120), second);
});

test("hora inexistent a la primavera: amb el desplaçament d'abans", () => {
  // 2026-03-29: de 02:00 se salta a 03:00. 02:30 es llegeix com a UTC+1.
  assert.equal(localToUtc("29/03/2026", "02:30:00", TZ, secs("2026-03-29T03:00:00Z")), secs("2026-03-29T01:30:00Z"));
});

test("slugs i entitats", () => {
  assert.equal(slugify("Vapor Ventalló"), "vapor-ventallo");
  assert.equal(slugify("Plaça del Primer de Maig"), "placa-del-primer-de-maig");
  assert.equal(slugify("Av. Barcelona"), "av-barcelona");
  assert.equal(decodeXml("Progr&#233;s &amp; Llu&#xED;s"), "Progrés & Lluís");
});

test("/api/city/latest: últim valor, spark, vigència i pàrquings sense dades", () => {
  const parkings = [
    { code: 1, slug: "sant-leopold", name: "Sant Leopold", lat: 41.5, lon: 2.0, first_seen: NOW },
    { code: 9, slug: "placa-vella", name: "Plaça Vella", lat: 41.5, lon: 2.0, first_seen: NOW },
    { code: 105, slug: "terrassa-est", name: "Terrassa Est", lat: 41.5, lon: 2.0, first_seen: NOW },
  ];
  const r = (ts: number, code: number, available: number) => ({ ts, code, slug: "x", capacity: 100, available, status: "LIBRE" });
  const out = buildCityLatest(
    parkings,
    [r(NOW - 3000, 1, 10), r(NOW - 2400, 1, 12), r(NOW - 600, 9, 50), r(NOW - 300, 9, 40)],
    NOW,
    TZ,
  );
  const [sl, pv, te] = out.parkings;
  assert.equal(sl!.available, 12);
  assert.equal(sl!.live, false); // fa 40 minuts
  assert.deepEqual(sl!.spark, [[NOW - 3000, 10], [NOW - 2400, 12]]);
  assert.equal(pv!.available, 40);
  assert.equal(pv!.live, true);
  assert.equal(pv!.saba_id, 54);
  assert.equal(pv!.occupancy_pct, 60);
  assert.equal(te!.available, null);
  assert.equal(te!.live, false);
  assert.deepEqual(te!.spark, []);
});

test("CSV municipal: hora local amb segons", () => {
  const rec = toCityRecord({ ts: secs("2026-12-03T17:34:39Z"), code: 9, slug: "placa-vella", capacity: 283, available: 90, status: "LIBRE" }, TZ);
  assert.equal(rec.timestamp_local, "2026-12-03T18:34:39+01:00");
  assert.equal(
    toCityCsv([rec]),
    "timestamp_utc,timestamp_local,parking_code,parking_slug,capacity,available,occupied,occupancy_pct,status\n" +
      "2026-12-03T17:34:39Z,2026-12-03T18:34:39+01:00,9,placa-vella,283,90,193,68.2,LIBRE\n",
  );
});
