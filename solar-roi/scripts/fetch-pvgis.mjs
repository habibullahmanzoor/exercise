/**
 * Pull a typical-year hourly PV output series from PVGIS (JRC, European Commission)
 * and write one small JSON file per site into ../data/pvgis/.
 *
 * Why a build step instead of a browser fetch:
 * re.jrc.ec.europa.eu sends no Access-Control-Allow-Origin header, so a static
 * page cannot call it directly. Fetching here keeps the site deployable on plain
 * static hosting (GitHub Pages) and keeps the numbers reproducible and reviewed.
 *
 * Usage:  node scripts/fetch-pvgis.mjs
 *
 * Method held constant across sites so the comparison is like-for-like:
 *   1 kWp, 35 deg tilt, south-facing (azimuth 0), building-mounted, 14% system
 *   losses, PVGIS-SARAH2 radiation.
 * Each hour of the year is averaged across 2015-2020 (the whole hourly range
 * this endpoint serves) so the shape is not one lucky or unlucky summer.
 * Output P is watts per kWp per hour, which the planner scales by system size.
 */

import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const START_YEAR = 2015;
const END_YEAR = 2020;
const TILT = 35;
const AZIMUTH = 0;
const LOSSES = 14;
const OUT_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "data", "pvgis");

const SITES = [
  { slug: "london", name: "London", lat: 51.5072, lon: -0.1276 },
  { slug: "birmingham", name: "Birmingham", lat: 52.4862, lon: -1.8904 },
  { slug: "nottingham", name: "Nottingham", lat: 52.9548, lon: -1.1581 },
  { slug: "norwich", name: "Norwich", lat: 52.6309, lon: 1.2974 },
  { slug: "bristol", name: "Bristol", lat: 51.4545, lon: -2.5879 },
  { slug: "plymouth", name: "Plymouth", lat: 50.3755, lon: -4.1427 },
  { slug: "manchester", name: "Manchester", lat: 53.4808, lon: -2.2426 },
  { slug: "leeds", name: "Leeds", lat: 53.8008, lon: -1.5491 },
  { slug: "newcastle", name: "Newcastle", lat: 54.9783, lon: -1.6178 },
  { slug: "cardiff", name: "Cardiff", lat: 51.4816, lon: -3.1791 },
  { slug: "edinburgh", name: "Edinburgh", lat: 55.9533, lon: -3.1883 },
  { slug: "glasgow", name: "Glasgow", lat: 55.8642, lon: -4.2518 },
  { slug: "aberdeen", name: "Aberdeen", lat: 57.1497, lon: -2.0943 },
  { slug: "inverness", name: "Inverness", lat: 57.4778, lon: -4.2247 },
  { slug: "belfast", name: "Belfast", lat: 54.5973, lon: -5.9301 },
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function buildUrl({ lat, lon }) {
  const p = new URLSearchParams({
    lat: String(lat),
    lon: String(lon),
    startyear: String(START_YEAR),
    endyear: String(END_YEAR),
    pvcalculation: "1",
    peakpower: "1",
    loss: String(LOSSES),
    mountingplace: "building",
    angle: String(TILT),
    aspect: String(AZIMUTH),
    components: "1",
    outputformat: "json",
  });
  return `https://re.jrc.ec.europa.eu/api/v5_2/seriescalc?${p}`;
}

const DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

/** PVGIS time stamps look like "20200101:0010"; map to a 0-8759 hour-of-year. */
function hourOfYear(time) {
  const month = Number(time.slice(4, 6));
  const day = Number(time.slice(6, 8));
  const hour = Number(time.slice(9, 11));
  if (month === 2 && day === 29) return -1; // leap day: keeps every site at 8760
  let offset = 0;
  for (let m = 1; m < month; m += 1) offset += DAYS_IN_MONTH[m - 1];
  return (offset + day - 1) * 24 + hour;
}

/** Average every hour-of-year across the requested years. */
function normalise(hourly) {
  const sum = new Float64Array(8760);
  const count = new Uint16Array(8760);
  for (const h of hourly) {
    const i = hourOfYear(h.time);
    if (i < 0) continue;
    sum[i] += h.P;
    count[i] += 1;
  }
  const out = new Array(8760);
  let missing = 0;
  for (let i = 0; i < 8760; i += 1) {
    if (count[i] === 0) { missing += 1; out[i] = 0; continue; }
    out[i] = Math.round(sum[i] / count[i]);
  }
  if (missing > 0) throw new Error(`${missing} hours had no PVGIS samples`);
  return out;
}

/** Bucket a non-leap-year hourly series into calendar months. */
function monthlyFromHourly(hourlyW) {
  const months = Array.from({ length: 12 }, () => 0);
  let h = 0;
  for (let m = 0; m < 12; m += 1) {
    for (let d = 0; d < DAYS_IN_MONTH[m] * 24; d += 1) {
      months[m] += hourlyW[h] / 1000;
      h += 1;
    }
  }
  return months.map((v) => Math.round(v * 10) / 10);
}

async function fetchSite(site) {
  const url = buildUrl(site);
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const res = await fetch(url, { headers: { "User-Agent": "solar-roi-planner/1.0" } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      const hourly = json?.outputs?.hourly;
      if (!Array.isArray(hourly)) throw new Error("no outputs.hourly in response");

      const p = normalise(hourly);
      const monthly = monthlyFromHourly(p);
      const annual = Math.round(monthly.reduce((a, b) => a + b, 0) * 10) / 10;

      return {
        site: {
          ...site,
          elevation: Math.round(json.inputs.location.elevation),
        },
        method: {
          source: "PVGIS v5.2 (JRC, European Commission)",
          radiationDb: json.inputs.meteo_data.radiation_db,
          meteoDb: json.inputs.meteo_data.meteo_db,
          years: `${START_YEAR}-${END_YEAR}`,
          tilt: TILT,
          azimuth: AZIMUTH,
          losses: LOSSES,
          mounting: "building",
          fetched: new Date().toISOString().slice(0, 10),
        },
        annualKwhPerKwp: annual,
        monthlyKwhPerKwp: monthly,
        hourlyWPerKwp: p,
      };
    } catch (err) {
      if (attempt === 3) throw new Error(`${site.slug}: ${err.message}`);
      await sleep(1000 * attempt);
    }
  }
}

await mkdir(OUT_DIR, { recursive: true });

const index = [];
for (const site of SITES) {
  process.stdout.write(`${site.name.padEnd(12)} `);
  const data = await fetchSite(site);
  const file = join(OUT_DIR, `${site.slug}.json`);
  await writeFile(file, JSON.stringify(data));
  index.push({
    slug: site.slug,
    name: site.name,
    lat: site.lat,
    lon: site.lon,
    elevation: data.site.elevation,
    annualKwhPerKwp: data.annualKwhPerKwp,
  });
  process.stdout.write(`${data.annualKwhPerKwp} kWh/kWp  ${data.method.radiationDb}\n`);
  await sleep(400);
}

await writeFile(
  join(OUT_DIR, "index.json"),
  JSON.stringify({ method: `PVGIS v5.2, hourly average ${START_YEAR}-${END_YEAR}`, sites: index }, null, 2)
);
console.log(`\nWrote ${index.length} sites to ${OUT_DIR}`);
