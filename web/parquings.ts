/*
 * Pàgina dels pàrquings públics de Terrassa (/parquings), amb les dades del
 * servei municipal: estat de tots els pàrquings que publiquen l'ocupació, mapa,
 * evolució i dades obertes.
 */
import type uPlot from "uplot";
import { getJson } from "./api";
import type { CityDaySeriesResponse, CityHourlyRecord, CityLatestParking, CityLatestResponse, DayCount } from "./api";
import { $, addDays, atSec, chips, cssVar, esc, everyWhileVisible, fmtDate, fmtDayTime, fmtTime, hideTip, localToday, logErr, occupancyPct, onThemeChange, pct1, renderStatus, seq, setNotice, showTip, staleNotice, tableHtml, tipRow, zonedMidnight } from "./common";
import { alignSeries, baseOptions, lineSeries, mount, setSeriesShown, sparkOptions, timeAxis, tooltipPlugin, valueAxis } from "./charts";

type Interval = "dia" | "7" | "30";
type Metric = "lliures" | "pct";

/**
 * Color de cada pàrquing, pel codi municipal. Els tres Saba porten el mateix
 * color que a les altres pàgines (el color segueix el pàrquing). L'ordre, que
 * és el de la llegenda (per codi), està validat perquè dos pàrquings veïns es
 * distingeixin també amb daltonisme. Un pàrquing nou que comenci a publicar
 * dades surt en gris fins que no se li assigni un color: no se n'inventa cap.
 */
const COLOR_BY_CODE: ReadonlyMap<number, string> = new Map([
  [1, "--city-1"], // Sant Leopold
  [2, "--city-2"], // Av. Barcelona
  [5, "--city-3"], // Vapor Gran
  [7, "--city-4"], // Vapor Ventalló
  [8, "--series-3"], // Dr. Robert
  [9, "--series-1"], // Plaça Vella
  [11, "--series-2"], // Raval de Montserrat (Saba Ajuntament-Mercat)
]);
const colorVar = (code: number): string => COLOR_BY_CODE.get(code) ?? "--text-muted";
const color = (code: number): string => cssVar(colorVar(code));

/** Nom per mostrar: el del servei, amb l'equivalència dels Saba quan el nom no la deixa clara. */
const displayName = (p: { code: number; name: string }): string => (p.code === 11 ? `${p.name} (Ajuntament-Mercat)` : p.name);

// ----- estat -----------------------------------------------------------------
let latest: CityLatestResponse | null = null;
/** Pàrquings que han publicat alguna lectura (de les últimes 3 hores): són els del gràfic. */
let withData: CityLatestParking[] = [];
const hidden = new Set<number>();

const params = new URLSearchParams(location.search);
let day = /^\d{4}-\d{2}-\d{2}$/.test(params.get("dia") ?? "") && (params.get("dia") ?? "") <= localToday() ? (params.get("dia") as string) : localToday();

// ----- resum -----------------------------------------------------------------
function statHtml(value: string, unit: string, label: string, sub = ""): string {
  return `<div class="stat"><div class="v">${esc(value)}${unit ? `<small>${esc(unit)}</small>` : ""}</div><div class="l">${esc(label)}</div>${sub ? `<div class="s">${esc(sub)}</div>` : ""}</div>`;
}

function renderStats(l: CityLatestResponse): void {
  const live = l.parkings.filter((p) => p.live && p.capacity !== null && p.available !== null);
  const free = live.reduce((a, p) => a + (p.available ?? 0), 0);
  const cap = live.reduce((a, p) => a + (p.capacity ?? 0), 0);
  const fullest = [...live].sort((a, b) => (b.occupancy_pct ?? 0) - (a.occupancy_pct ?? 0))[0];
  const tightest = [...live].sort((a, b) => (a.available ?? 0) - (b.available ?? 0))[0];
  $("#stats").innerHTML = live.length
    ? [
        statHtml(free.toLocaleString("ca"), `de ${cap.toLocaleString("ca")}`, "places lliures ara", `entre ${live.length} pàrquings`),
        statHtml(pct1(occupancyPct(cap, free)), "%", "ocupació conjunta"),
        fullest ? statHtml(pct1(fullest.occupancy_pct ?? 0), "%", "el més ple", displayName(fullest)) : "",
        tightest ? statHtml(String(tightest.available), "lliures", "el que en té menys", displayName(tightest)) : "",
      ].join("")
    : statHtml("–", "", "places lliures ara", "cap pàrquing no ha publicat dades recents");
}

// ----- mapa ------------------------------------------------------------------
/**
 * Mapa esquemàtic: els pàrquings a la seva posició (projecció equirectangular,
 * que en 3 km no deforma res que es vegi), sense fons de carrers. La mida del
 * cercle és la capacitat i el color, l'ocupació, amb la mateixa rampa que el
 * patró setmanal de /saba. El marc s'ajusta als pàrquings amb dades; els que
 * no en publiquen hi surten com a punts buits si hi cauen a dins (la llista
 * completa és més avall).
 */
function renderMap(l: CityLatestResponse): void {
  const host = $("#map");
  const live = l.parkings.filter((p) => p.live && p.capacity && p.available !== null);
  const frame = live.length >= 2 ? live : l.parkings;
  if (!frame.length) { host.innerHTML = `<p class="chart-empty" style="height:200px">Encara no hi ha cap pàrquing a la fitxa</p>`; return; }
  const lat0 = frame.reduce((a, p) => a + p.lat, 0) / frame.length;
  const k = Math.cos((lat0 * Math.PI) / 180);
  const fx = frame.map((p) => p.lon * k), fy = frame.map((p) => p.lat);
  const minX = Math.min(...fx), maxX = Math.max(...fx), minY = Math.min(...fy), maxY = Math.max(...fy);
  // Es dibuixa a l'amplada real, perquè el text tingui la mida de debò també al telèfon.
  const W = Math.max(280, Math.round(host.clientWidth || 1000));
  const small = W < 600;
  const PAD = small ? 52 : 90;
  const scale = (W - 2 * PAD) / Math.max(maxX - minX, maxY - minY, 1e-6);
  const H = Math.round((maxY - minY) * scale + 2 * PAD);
  const pos = (p: CityLatestParking): [number, number] => [PAD + (p.lon * k - minX) * scale, H - PAD - (p.lat - minY) * scale];
  const inside = ([x, y]: [number, number]): boolean => x >= 8 && x <= W - 8 && y >= 8 && y <= H - 8;
  const maxCap = Math.max(1, ...live.map((p) => p.capacity ?? 0));
  const rMin = small ? 7 : 12, rSpan = small ? 16 : 30;
  const radius = (p: CityLatestParking): number => rMin + rSpan * Math.sqrt((p.capacity ?? 0) / maxCap);
  const surface = cssVar("--surface-1");
  const fs = small ? 13 : 15, vs = small ? 12 : 13;
  const measure = textMeasurer();

  let svg = `<svg viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="Mapa dels pàrquings públics de Terrassa amb l'ocupació actual" style="--lbl:${fs}px;--val:${vs}px">`;
  for (const p of l.parkings) {
    if (live.includes(p)) continue;
    const xy = pos(p);
    if (!inside(xy)) continue;
    svg += `<g class="pin is-off" data-code="${p.code}"><circle cx="${xy[0].toFixed(1)}" cy="${xy[1].toFixed(1)}" r="12" fill="transparent"/><circle cx="${xy[0].toFixed(1)}" cy="${xy[1].toFixed(1)}" r="4" class="off"/></g>`;
  }
  // Etiquetes: per a cada pàrquing es proven unes quantes posicions al voltant
  // del cercle i es queda la primera que no trepitja cap cercle, cap punt ni
  // cap etiqueta ja posada. Els grans primer. Si no n'hi cap cap, l'etiqueta es
  // deixa: el nom surt a l'etiqueta del cursor i a les fitxes de sota.
  type Box = [number, number, number, number];
  const circles = live.map((p): Box => { const [x, y] = pos(p), r = radius(p) + 2; return [x - r, y - r, x + r, y + r]; });
  const dots = l.parkings.filter((p) => !live.includes(p)).map((p): Box => { const [x, y] = pos(p); return [x - 5, y - 5, x + 5, y + 5]; });
  const placed: Box[] = [];
  const hit = (a: Box, b: Box): boolean => a[0] < b[2] && b[0] < a[2] && a[1] < b[3] && b[1] < a[3];
  const order = [...live].sort((a, b) => (b.capacity ?? 0) - (a.capacity ?? 0));
  let labels = "";
  /** Pàrquings sense etiqueta al mapa: hi porten un número, i van a la llegenda de sota. */
  const keyed: CityLatestParking[] = [];
  for (const p of order) {
    const [x, y] = pos(p), r = radius(p);
    const name = p.name, val = `${p.available} lliures`;
    const w = Math.max(measure(name, `600 ${fs}px`), measure(val, `${vs}px`)) + 6, h = fs + vs + 8;
    const g = 6, d = r * 0.72;
    type Cand = [number, number, "middle" | "start" | "end"];
    const cands: Cand[] = [
      [x, y - r - g - h, "middle"], [x, y + r + g, "middle"],
      [x + r + g, y - h / 2, "start"], [x - r - g, y - h / 2, "end"],
      [x + d + g, y - d - h, "start"], [x - d - g, y - d - h, "end"],
      [x + d + g, y + d, "start"], [x - d - g, y + d, "end"],
    ];
    const boxOf = ([cx, cy, a]: Cand): Box => {
      const left = a === "middle" ? cx - w / 2 : a === "start" ? cx : cx - w;
      return [left, cy, left + w, cy + h];
    };
    const own = circles[live.indexOf(p)];
    const ok = (c: Cand): boolean => {
      const bx = boxOf(c);
      return bx[0] >= 2 && bx[2] <= W - 2 && bx[1] >= 2 && bx[3] <= H - 2
        && !placed.some((q) => hit(bx, q)) && !circles.some((q) => q !== own && hit(bx, q)) && !dots.some((q) => hit(bx, q));
    };
    const c = cands.find(ok);
    if (!c) { keyed.push(p); continue; }
    placed.push(boxOf(c));
    labels += `<text x="${c[0].toFixed(1)}" y="${(c[1] + fs).toFixed(1)}" class="lbl" text-anchor="${c[2]}">${esc(name)}</text>`;
    labels += `<text x="${c[0].toFixed(1)}" y="${(c[1] + fs + vs + 4).toFixed(1)}" class="val" text-anchor="${c[2]}">${esc(val)}</text>`;
  }
  for (const p of order) {
    const [x, y] = pos(p), r = radius(p);
    const t = (p.occupancy_pct ?? 0) / 100;
    svg += `<g class="pin" data-code="${p.code}"><circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="${(r + 6).toFixed(1)}" fill="transparent"/>`;
    svg += `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="${r.toFixed(1)}" fill="${seq(0.15 + 0.85 * t)}" stroke="${surface}" stroke-width="2"/>`;
    const n = keyed.indexOf(p);
    if (n >= 0) svg += `<text x="${x.toFixed(1)}" y="${(y + 4.5).toFixed(1)}" class="num" text-anchor="middle">${n + 1}</text>`;
    svg += "</g>";
  }
  $("#map-key").innerHTML = keyed.map((p, i) => `<li><b>${i + 1}</b> ${esc(p.name)} · ${p.available} lliures</li>`).join("");
  host.innerHTML = `${svg}${labels}</svg>`;
}

/** Amplada del text en píxels, amb la mateixa font que la pàgina. */
function textMeasurer(): (text: string, font: string) => number {
  const ctx = document.createElement("canvas").getContext("2d");
  const family = getComputedStyle(document.body).fontFamily;
  return (text, font) => {
    if (!ctx) return text.length * 9;
    ctx.font = `${font} ${family}`;
    return ctx.measureText(text).width;
  };
}

// El mapa es dibuixa a l'amplada del contenidor: si canvia, es torna a dibuixar.
let mapWidth = 0;
new ResizeObserver(() => {
  const w = Math.round($("#map").clientWidth);
  if (w !== mapWidth) { mapWidth = w; if (latest) renderMap(latest); }
}).observe($("#map"));

function bindMapTooltip(): void {
  const host = $("#map");
  const show = (target: EventTarget | null, x: number, y: number): void => {
    const g = (target as Element | null)?.closest<SVGGElement>(".pin");
    const p = latest?.parkings.find((q) => String(q.code) === g?.dataset.code);
    if (!p) { hideTip(); return; }
    let html = `<b>${esc(displayName(p))}</b>`;
    if (p.live && p.available !== null && p.capacity !== null) {
      html += tipRow("places lliures", `${p.available} de ${p.capacity}`);
      html += tipRow("ocupació", `${pct1(p.occupancy_pct ?? 0)} %`);
      if (p.timestamp_utc) html += tipRow("mesura", fmtTime.format(new Date(p.timestamp_utc)));
    } else html += p.timestamp_utc ? tipRow("última mesura", fmtDayTime.format(new Date(p.timestamp_utc))) : "L'Ajuntament el llista, però no en publica l'ocupació";
    showTip(html, x, y);
  };
  host.addEventListener("mousemove", (ev) => { show(ev.target, ev.clientX, ev.clientY); });
  host.addEventListener("mouseleave", hideTip);
  host.addEventListener("pointerdown", (ev) => { if (ev.pointerType !== "mouse") show(ev.target, ev.clientX, ev.clientY); });
}

// ----- tiles -----------------------------------------------------------------
function renderTiles(l: CityLatestResponse): void {
  const tiles = l.parkings.filter((p) => p.timestamp_utc !== null);
  $("#kpi").innerHTML = tiles.map((p) => {
    const badge = p.saba_id !== null ? `<span class="badge" title="Pàrquing de Saba: també es captura de saba.es">Saba</span>` : "";
    const head = `<div class="name"><i class="swatch" style="background:var(${colorVar(p.code)})"></i>${esc(displayName(p))}${badge}</div>`;
    if (!p.live || p.available === null || p.capacity === null) {
      return `<article class="tile is-empty">${head}<div>Sense dades recents${p.timestamp_utc ? ` (última mesura ${esc(fmtTime.format(new Date(p.timestamp_utc)))})` : ""}</div></article>`;
    }
    const v = p.occupancy_pct ?? 0;
    return `<article class="tile" aria-label="${esc(p.name)}">
      ${head}
      <div class="hero">${p.available}<small>places lliures de ${p.capacity}</small></div>
      <div class="meter" role="meter" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${v}" aria-label="Ocupació"><i style="width:${v}%;background:${seq(0.25 + (0.75 * v) / 100)}"></i></div>
      <div class="meta"><span>${pct1(v)} % ocupat</span><span>mesura de les ${esc(fmtTime.format(new Date(p.timestamp_utc ?? 0)))}</span></div>
      <div class="spark" data-spark="${p.code}" aria-hidden="true"></div>
      <div class="meta"><span>places lliures, últimes 3 h</span></div>
    </article>`;
  }).join("");
  for (const p of tiles) {
    const host = document.querySelector<HTMLElement>(`[data-spark="${p.code}"]`);
    if (!host || p.spark.length < 2 || !p.capacity) continue;
    mount(host, {
      data: [p.spark.map(([t]) => t), p.spark.map(([, free]) => free)],
      height: () => 36,
      options: () => sparkOptions(color(p.code), [0, p.capacity ?? 1]),
    });
  }

  const off = l.parkings.filter((p) => p.timestamp_utc === null);
  $("#off-list").innerHTML = off.length
    ? off.map((p) => `<li>${esc(p.name)}</li>`).join("")
    : "<li>Cap: tots els pàrquings de la llista publiquen dades.</li>";
}

function renderAll(): void {
  if (!latest) return;
  renderStats(latest);
  renderMap(latest);
  renderTiles(latest);
  const times = latest.parkings.filter((p) => p.timestamp_utc).map((p) => Date.parse(p.timestamp_utc ?? ""));
  renderStatus(times.length ? Math.max(...times) : 0);
  // La mesura municipal arriba amb uns minuts de retard: «en viu» fins a 10 min.
  const st = $("#status");
  if (times.length && Date.now() - Math.max(...times) <= 10 * 60_000) { st.classList.remove("is-stale"); st.classList.add("is-live"); }
}

async function refreshLatest(): Promise<void> {
  try {
    latest = await getJson<CityLatestResponse>("/api/city/latest");
    const prev = withData.map((p) => p.code).join();
    withData = latest.parkings.filter((p) => p.timestamp_utc !== null);
    renderAll();
    if (withData.map((p) => p.code).join() !== prev) { renderLegend(); renderChart(); }
  } catch (e) {
    $("#status-text").textContent = "No s'ha pogut carregar l'estat";
    logErr(e);
  }
}

// ----- gràfic ----------------------------------------------------------------
const chartHost = $("#chart");
type Point = [number, number, number];
/** Sèries carregades: per codi, els punts [segons, lliures, capacitat]. */
let series: { codes: number[]; byCode: Map<number, Point[]>; hourly: boolean; at: number } | null = null;
let chartReq = 0;
let interval: Interval = "dia";
let metric: Metric = "lliures";

/** Pàrquings del gràfic: els que tenen dades ara, més els que n'hagin tingut en l'interval. */
function chartCodes(): number[] {
  const codes = new Set(withData.map((p) => p.code));
  for (const c of series?.codes ?? []) codes.add(c);
  return [...codes].sort((a, b) => a - b);
}
const nameOf = (code: number): string => {
  const p = latest?.parkings.find((q) => q.code === code);
  return p ? displayName(p) : `Pàrquing ${code}`;
};

function renderLegend(): void {
  const el = $("#legend");
  el.innerHTML = chartCodes().map((code, i) =>
    `<button type="button" class="legend-item" data-code="${code}" data-i="${i}" aria-pressed="${!hidden.has(code)}"><i style="background:var(${colorVar(code)})"></i>${esc(nameOf(code))}</button>`,
  ).join("");
}

$("#legend").addEventListener("click", (ev) => {
  const b = (ev.target as Element | null)?.closest<HTMLButtonElement>("button[data-code]");
  if (!b) return;
  const code = Number(b.dataset.code), i = Number(b.dataset.i);
  const show = hidden.has(code);
  if (show) hidden.delete(code); else hidden.add(code);
  b.setAttribute("aria-pressed", String(show));
  setSeriesShown(chartHost, i + 1, show);
});

function renderChart(): void {
  const t = localToday();
  $("#daynav").hidden = interval !== "dia";
  const dateInput = $<HTMLInputElement>("#date");
  dateInput.value = day;
  dateInput.max = t;
  $<HTMLButtonElement>("#next").disabled = day >= t;
  $<HTMLButtonElement>("#go-today").disabled = day === t;
  $("#chart-title").textContent = interval === "dia"
    ? (day === t ? "Avui, cada mesura" : `${atSec(fmtDate, zonedMidnight(day) + 43_200)}, cada mesura`)
    : `Últims ${interval} dies, mitjana per hora`;
  $("#chart-hint").textContent = interval === "dia"
    ? "L'Ajuntament publica una mesura de cada pàrquing cada cinc minuts, aproximadament."
    : "Mitjana de les mesures de cada hora.";
  if (!series) return;
  const codes = chartCodes();
  const xsSet = new Set<number>();
  const at = new Map<number, Map<number, Point>>();
  for (const code of codes) {
    const m = new Map<number, Point>();
    for (const pt of series.byCode.get(code) ?? []) { m.set(pt[0], pt); xsSet.add(pt[0]); }
    at.set(code, m);
  }
  const xs = [...xsSet].sort((a, b) => a - b);
  const val = (pt: Point | undefined): number | undefined =>
    pt === undefined ? undefined : metric === "pct" ? occupancyPct(pt[2], pt[1]) : pt[1];
  const gap = series.hourly ? 2 * 3600 : 20 * 60;
  const data = alignSeries(xs, codes.map((c) => (x: number) => val(at.get(c)?.get(x))), gap);
  const fmtV = (v: number): string => (metric === "pct" ? `${pct1(v)} %` : `${Math.round(v)}`);
  mount(chartHost, {
    data: data as uPlot.AlignedData,
    empty: interval === "dia" ? "No hi ha cap mesura d'aquest dia" : "Encara no hi ha dades agregades d'aquest interval",
    height: (w) => (w < 560 ? 260 : 340),
    options: () => ({
      ...baseOptions(),
      series: [{}, ...codes.map((c) => lineSeries(nameOf(c), color(c), { show: !hidden.has(c), spanGaps: false }))],
      scales: {
        x: interval === "dia" ? { time: true, range: [zonedMidnight(day), zonedMidnight(addDays(day, 1))] } : { time: true },
        y: metric === "pct" ? { range: [0, 100] } : { range: (_u, _min, max) => [0, Math.max(10, Math.ceil((max * 1.08) / 10) * 10)] },
      },
      axes: [timeAxis(interval === "dia" ? "clock" : "calendar"), valueAxis((v) => (metric === "pct" ? `${v} %` : `${v}`))],
      plugins: [
        tooltipPlugin((u, idx) => {
          const x = u.data[0][idx] ?? 0;
          let html = `<b>${esc(series?.hourly ? `${atSec(fmtDayTime, x)} (mitjana horària)` : `${atSec(fmtDate, x)} · ${atSec(fmtTime, x)}`)}</b>`;
          codes.forEach((c, i) => {
            if (hidden.has(c)) return;
            const v = u.data[i + 1]?.[idx];
            if (v == null) return;
            html += tipRow(nameOf(c), metric === "pct" ? fmtV(v) : `${fmtV(v)} lliures`, color(c));
          });
          return html;
        }),
      ],
    }),
  });
  // Taula: com a molt ~96 files.
  const step = Math.max(1, Math.floor(xs.length / 96));
  $("#table").innerHTML = tableHtml(
    [series.hourly ? "hora (local)" : "hora", ...codes.map((c) => `${nameOf(c)} (lliures / %)`)],
    xs.filter((_, i) => i % step === 0).map((x) => [
      series?.hourly ? atSec(fmtDayTime, x) : atSec(fmtTime, x),
      ...codes.map((c) => { const pt = at.get(c)?.get(x); return pt ? `${Math.round(pt[1])} / ${pct1(occupancyPct(pt[2], pt[1]))}` : "–"; }),
    ]),
  );
}

async function loadChart(): Promise<void> {
  const req = ++chartReq;
  const byCode = new Map<number, Point[]>();
  let hourly = false;
  try {
    if (interval === "dia") {
      const data = await getJson<CityDaySeriesResponse>(`/api/city/day/${day}/series`);
      for (const p of data.parkings) byCode.set(p.parking_id, p.points);
    } else {
      hourly = true;
      const rows = await getJson<CityHourlyRecord[]>(`/api/city/hourly?days=${interval}`);
      for (const r of rows) {
        const arr = byCode.get(r.code) ?? [];
        arr.push([Date.parse(r.hour_utc) / 1000, r.avg_available, r.capacity]);
        byCode.set(r.code, arr);
      }
    }
  } catch {
    if (req === chartReq) setNotice(interval === "dia" && day === localToday() ? staleNotice(series?.at ?? null) : "No s'han pogut carregar les dades. Torneu-ho a provar d'aquí a una estona.");
    return;
  }
  if (req !== chartReq) return;
  setNotice(null);
  series = { codes: [...byCode.keys()], byCode, hourly, at: Date.now() };
  renderLegend();
  renderChart();
}

function syncUrl(): void {
  const url = new URL(location.href);
  if (interval === "dia" && day !== localToday()) url.searchParams.set("dia", day); else url.searchParams.delete("dia");
  history.replaceState(null, "", url);
}

function selectDay(d: string): void {
  const t = localToday();
  day = d > t ? t : d;
  syncUrl();
  renderChart();
  loadChart().catch(logErr);
}

$("#prev").addEventListener("click", () => { selectDay(addDays(day, -1)); });
$("#next").addEventListener("click", () => { selectDay(addDays(day, 1)); });
$("#go-today").addEventListener("click", () => { selectDay(localToday()); });
$<HTMLInputElement>("#date").addEventListener("change", (ev) => {
  const v = (ev.target as HTMLInputElement).value;
  if (/^\d{4}-\d{2}-\d{2}$/.test(v)) selectDay(v);
});

// ----- descàrregues ----------------------------------------------------------
async function loadDownloads(): Promise<void> {
  const days = await getJson<DayCount[]>("/api/city/days");
  const today = localToday();
  $<HTMLAnchorElement>("#api-today").href = `/api/city/day/${today}`;
  const thisMonth = today.slice(0, 7);
  const months = [...new Set(days.filter((d) => d.day < today).map((d) => d.day.slice(0, 7)))];
  const items = [`<li><a href="/data/city/${today}.csv" download><code>${today}.csv</code></a> avui (s'actualitza cada minut)</li>`];
  for (const mth of months) items.push(`<li><a href="/data/city/${mth}.csv" download><code>${mth}.csv</code></a> ${mth === thisMonth ? "mes en curs, fins a ahir" : "mes sencer"}</li>`);
  for (const d of days.filter((d) => d.day !== today).slice(0, 7)) items.push(`<li><a href="/data/city/${d.day}.csv" download><code>${d.day}.csv</code></a> ${d.rows.toLocaleString("ca")} files</li>`);
  if (days.length > 8) items.push(`<li class="hint">…i ${days.length - 8} dies més; vegeu <a href="/api/city/days"><code>/api/city/days</code></a>.</li>`);
  $("#downloads").innerHTML = items.join("");
}

// ----- init ------------------------------------------------------------------
interval = chips<Interval>("interval", ["dia", "7", "30"], "dia", (v) => { interval = v; syncUrl(); renderChart(); loadChart().catch(logErr); });
metric = chips<Metric>("metric", ["lliures", "pct"], "lliures", (v) => { metric = v; renderChart(); });

onThemeChange(renderAll);
bindMapTooltip();
renderChart();
void refreshLatest();
loadChart().catch(logErr);
loadDownloads().catch(logErr);
everyWhileVisible(60_000, () => {
  void refreshLatest();
  if (interval === "dia" && day === localToday()) loadChart().catch(logErr);
});
