(function () {
  "use strict";

  /* ------------------------------------------------------------------ *
   * Constants
   * ------------------------------------------------------------------ */
  var DEGRADATION = 0.005;          // array output per year
  var HORIZON = 25;                 // years
  var BATTERY_ETA = 0.90;           // round-trip efficiency, charged on the way in
  var BATTERY_FADE = 0.02;          // usable capacity per year
  var BATTERY_REPLACE_YEAR = 13;
  var BATTERY_REPLACE_SHARE = 0.5;  // replacement costs half an installed battery
  var HOURS = 8760;
  var MONTHS = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
  var DAYS = [31,28,31,30,31,30,31,31,30,31,30,31];
  // Seasonal weighting of household electricity demand (winter heavy).
  var MONTH_WEIGHT = [1.26,1.18,1.10,1.00,0.92,0.85,0.82,0.84,0.92,1.02,1.12,1.24];
  // Relative intraday demand shapes, normalised per day at runtime.
  var WEEKDAY = [0.55,0.50,0.48,0.48,0.55,0.80,1.25,1.45,1.20,1.00,0.95,0.95,1.00,0.95,0.90,0.95,1.20,1.75,1.95,1.85,1.50,1.20,0.90,0.70];
  var WEEKEND = [0.60,0.55,0.50,0.50,0.55,0.70,0.90,1.15,1.35,1.45,1.40,1.35,1.30,1.20,1.15,1.15,1.30,1.60,1.75,1.70,1.45,1.20,0.95,0.75];

  // Chart colours come from the same custom properties as the UI, so a restyle stays in sync.
  var rootStyle = getComputedStyle(document.documentElement);
  function cssVar(name, fallback) {
    var v = rootStyle.getPropertyValue(name).trim();
    return v || fallback;
  }
  var C = {
    amber: cssVar("--amber", "#F0A03C"),
    amberSoft: cssVar("--chart-amber-soft", "#C07A2A"),
    cream: cssVar("--ink", "#F3EFE4"),
    muted: cssVar("--muted", "#98A093"),
    faint: cssVar("--faint", "#8B9387"),
    grid: cssVar("--line", "#272C24"),
    zero: cssVar("--chart-zero", "#4E5549"),
    grey: cssVar("--chart-grey", "#5E655B"),
    green: cssVar("--green", "#5FC79C")
  };

  var MONTH_OF_HOUR = (function () {
    var a = new Uint8Array(HOURS), h = 0, m, d, k;
    for (m = 0; m < 12; m++) {
      for (d = 0; d < DAYS[m]; d++) {
        for (k = 0; k < 24; k++) { a[h++] = m; }
      }
    }
    return a;
  })();

  /* ------------------------------------------------------------------ *
   * Formatting
   * ------------------------------------------------------------------ */
  var nf0 = new Intl.NumberFormat("en-GB", { maximumFractionDigits: 0 });
  var nf1 = new Intl.NumberFormat("en-GB", { minimumFractionDigits: 1, maximumFractionDigits: 1 });

  function money(v) { return (v < 0 ? "\u2212\u00a3" : "\u00a3") + nf0.format(Math.abs(Math.round(v))); }
  function moneyCompact(v) {
    var a = Math.abs(v);
    if (a >= 1000) { return (v < 0 ? "\u2212\u00a3" : "\u00a3") + nf1.format(a / 1000) + "k"; }
    return money(v);
  }
  function kwh(v) { return nf0.format(v) + " kWh"; }
  function pct(v) { return Math.round(v * 100) + "%"; }
  function yrs(v) { return Number.isFinite(v) ? nf1.format(v) : "25+"; }

  /* ------------------------------------------------------------------ *
   * DOM
   * ------------------------------------------------------------------ */
  var state = { site: null };

  function el(id) { return document.getElementById(id); }

  var els = {
    site: el("site"), siteMeta: el("siteMeta"),
    size: el("size"), sizeOut: el("sizeOut"), areaOut: el("areaOut"),
    capex: el("capex"), capexOut: el("capexOut"), capexTotalOut: el("capexTotalOut"),
    consumption: el("consumption"), consumptionOut: el("consumptionOut"),
    tariff: el("tariff"), tariffOut: el("tariffOut"),
    inflation: el("inflation"), inflationOut: el("inflationOut"),
    netmetering: el("netmetering"), netmeteringHint: el("netmeteringHint"),
    exportField: el("exportField"), exportrate: el("exportrate"), exportrateOut: el("exportrateOut"),
    battery: el("battery"), batteryHint: el("batteryHint"), batteryFields: el("batteryFields"),
    batteryKwh: el("batteryKwh"), batteryKwhOut: el("batteryKwhOut"),
    batteryCost: el("batteryCost"), batteryCostOut: el("batteryCostOut"), batteryTotalOut: el("batteryTotalOut"),
    lead: el("lead"),
    payback: el("payback"), paybackNote: el("paybackNote"), altLine: el("altLine"),
    statYield: el("statYield"), statSpecific: el("statSpecific"),
    statSelf: el("statSelf"), statSelfNote: el("statSelfNote"),
    statSave: el("statSave"), statBill: el("statBill"),
    statExport: el("statExport"), statExportNote: el("statExportNote"),
    scenarioBody: el("scenarioBody"),
    compareCard: el("compareCard"), compareBody: el("compareBody"), compareSize: el("compareSize"),
    monthlyChart: el("monthlyChart"),
    cashChart: el("cashChart"), cashLegend: el("cashLegend"),
    dayJul: el("dayJul"), dayJan: el("dayJan"),
    chipSource: el("chipSource"), fetchedNote: el("fetchedNote")
  };

  /* ------------------------------------------------------------------ *
   * Load profile & financial model
   * ------------------------------------------------------------------ */
  var loadCache = { key: null, data: null };

  function buildLoad(annualKwh) {
    var key = String(annualKwh);
    if (loadCache.key === key) { return loadCache.data; }
    var out = new Float64Array(HOURS);
    var sumW = 0, m, d, k, h = 0;
    for (m = 0; m < 12; m++) { sumW += MONTH_WEIGHT[m] * DAYS[m]; }
    for (m = 0; m < 12; m++) {
      var dayKwh = annualKwh * MONTH_WEIGHT[m] / sumW;
      for (d = 0; d < DAYS[m]; d++) {
        var shape = ((d % 7) >= 5) ? WEEKEND : WEEKDAY;
        var sumShape = 0;
        for (k = 0; k < 24; k++) { sumShape += shape[k]; }
        for (k = 0; k < 24; k++) { out[h++] = dayKwh * shape[k] / sumShape; }
      }
    }
    loadCache = { key: key, data: out };
    return out;
  }

  /**
   * One pass over the year. With capacityKwh at 0 this is plain solar;
   * otherwise surplus charges the battery and any shortfall draws it down.
   */
  function simulate(hourlyPv, load, perKwp, capacityKwh, eta) {
    var pv = 0, self = 0, exported = 0, soc = 0, h;
    for (h = 0; h < HOURS; h++) {
      var gen = hourlyPv[h] * perKwp;
      pv += gen;
      var surplus = gen - load[h];
      if (surplus >= 0) {
        var charge = capacityKwh > 0 ? Math.min(surplus, Math.max(0, capacityKwh - soc)) : 0;
        soc += charge * eta;
        self += load[h]; // every kWh of load here came from the roof
        exported += surplus - charge;
      } else {
        var discharge = Math.min(-surplus, soc);
        soc -= discharge;
        self += gen + discharge;
      }
    }
    return { pv: pv, self: self, exported: exported };
  }

  /**
   * Hourly energy balance for year one, then a 25-year cashflow.
   * opts: { size, capexPerKwp, consumption, tariffP, exportP, netMetering,
   *         inflation, battery: { enabled, kwh, costPerKwh }, site }
   */
  function model(opts) {
    var site = opts.site;
    var load = buildLoad(opts.consumption);
    var perKwp = opts.size / 1000;
    var battery = opts.battery && opts.battery.enabled ? opts.battery : null;
    var exportP = opts.netMetering ? opts.tariffP : opts.exportP;

    var base = simulate(site.hourlyWPerKwp, load, perKwp, 0, BATTERY_ETA);
    var stored = battery ? simulate(site.hourlyWPerKwp, load, perKwp, battery.kwh, BATTERY_ETA) : base;
    // Energy the battery moves, which fades with cell age; the array degrades separately.
    var batterySelf = stored.self - base.self;
    var batteryExport = stored.exported - base.exported;

    var batteryCost = battery ? battery.kwh * battery.costPerKwh : 0;
    var capexTotal = opts.size * opts.capexPerKwp + batteryCost;
    var cum = -capexTotal;
    var series = [cum];
    var payback = null;
    var y, h, savings = 0, prev, firstYearSaving = 0;
    var hourlyPvKwh = new Float64Array(HOURS);
    for (h = 0; h < HOURS; h++) { hourlyPvKwh[h] = site.hourlyWPerKwp[h] * perKwp; }

    for (y = 1; y <= HORIZON; y++) {
      var deg = Math.pow(1 - DEGRADATION, y - 1);
      var fade = Math.pow(1 - BATTERY_FADE, y - 1);
      var tariff = opts.tariffP * Math.pow(1 + opts.inflation, y - 1);
      var rate = exportP * Math.pow(1 + opts.inflation, y - 1);
      var selfY = (base.self + batterySelf * fade) * deg;
      var expY = (base.exported + batteryExport * fade) * deg;
      var impY = opts.consumption - selfY;
      var credit = expY * rate;
      // Net metering credits exports against the import bill; it does not pay cash out.
      if (opts.netMetering) { credit = Math.min(credit, impY * tariff); }
      savings = selfY * tariff + credit;
      if (y === 1) { firstYearSaving = savings; }
      prev = cum;
      cum += savings;
      if (battery && y === BATTERY_REPLACE_YEAR) { cum -= batteryCost * BATTERY_REPLACE_SHARE; }
      series.push(cum);
      if (payback === null && cum >= 0 && savings > 0) {
        payback = (y - 1) + (-prev) / savings;
      }
    }

    // The bill itself can only be paid down by net metering; an export tariff is income.
    var importBill = (opts.consumption - stored.self) * opts.tariffP;
    var exportCredit = stored.exported * exportP;
    if (opts.netMetering) { exportCredit = Math.min(exportCredit, importBill); }
    var billWithSolar = opts.netMetering ? importBill - exportCredit : importBill;

    // Typical-day averages for July (6) and January (0)
    var days = [0, 6];
    var dayOut = days.map(function (m) {
      var pvAvg = new Float64Array(24), loadAvg = new Float64Array(24), n = 0;
      for (h = 0; h < HOURS; h++) {
        if (MONTH_OF_HOUR[h] !== m) { continue; }
        var hr = h % 24;
        pvAvg[hr] += hourlyPvKwh[h];
        loadAvg[hr] += load[h];
        if (hr === 23) { n++; }
      }
      for (var k2 = 0; k2 < 24; k2++) { pvAvg[k2] /= n; loadAvg[k2] /= n; }
      return { month: m, pv: pvAvg, load: loadAvg };
    });

    return {
      pv: base.pv, self: stored.self, exported: stored.exported,
      selfShare: base.pv > 0 ? stored.self / base.pv : 0,
      capexTotal: capexTotal,
      effectiveExportRate: stored.exported > 0 ? exportCredit / stored.exported : 0,
      payback: payback,
      net25: cum,
      series: series,
      firstYearSaving: firstYearSaving,
      billWithSolar: billWithSolar,
      exportRate: exportP,
      days: { jan: dayOut[0], jul: dayOut[1] }
    };
  }

  /* ------------------------------------------------------------------ *
   * Charts (hand-rolled SVG, no dependencies)
   * ------------------------------------------------------------------ */
  function svg(inner, w, h, label) {
    return '<svg viewBox="0 0 ' + w + ' ' + h + '" role="img" aria-label="' +
      String(label).replace(/[&<>"]/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]; }) +
      '" preserveAspectRatio="xMidYMid meet">' + inner + "</svg>";
  }

  function barChart(values, labels, width) {
    var W = Math.max(200, Math.round(width || 720)), H = 230, padL = 6, padR = 6, padT = 24, padB = 30;
    var showValues = W >= 460;
    var max = Math.max.apply(null, values) || 1;
    var slot = (W - padL - padR) / values.length;
    var plotH = H - padT - padB;
    var out = "";
    for (var i = 0; i < values.length; i++) {
      var bh = Math.max(1, (values[i] / max) * plotH);
      var x = padL + i * slot + slot * 0.2;
      var w = slot * 0.6;
      var y = H - padB - bh;
      var isPeak = values[i] === max;
      out += '<rect x="' + x.toFixed(1) + '" y="' + y.toFixed(1) + '" width="' + w.toFixed(1) +
        '" height="' + bh.toFixed(1) + '" fill="' + (isPeak ? C.amber : C.amberSoft) + '"></rect>';
      if (showValues) {
        out += '<text x="' + (x + w / 2).toFixed(1) + '" y="' + (y - 6).toFixed(1) +
          '" text-anchor="middle" font-family="IBM Plex Mono,monospace" font-size="10" fill="' + C.muted + '">' +
          nf0.format(values[i]) + "</text>";
      }
      out += '<text x="' + (x + w / 2).toFixed(1) + '" y="' + (H - padB + 15) +
        '" text-anchor="middle" font-family="IBM Plex Mono,monospace" font-size="10" fill="' + C.faint + '">' +
        labels[i] + "</text>";
    }
    out += '<line x1="0" y1="' + (H - padB) + '" x2="' + W + '" y2="' + (H - padB) + '" stroke="' + C.grid + '"></line>';
    return svg(out, W, H, "Monthly generation in kWh");
  }

  function cashChart(main, comparison, width) {
    var W = Math.max(200, Math.round(width || 760)), H = 300, padL = 62, padR = 16, padT = 20, padB = 28;
    var series = main.series;
    var all = comparison ? series.concat(comparison.series) : series;
    var min = Math.min.apply(null, all), max = Math.max.apply(null, all);
    var lo = Math.min(0, min), hi = Math.max(0, max);
    var span = (hi - lo) || 1;
    lo -= span * 0.08; hi += span * 0.08;
    var plotW = W - padL - padR, plotH = H - padT - padB;
    function X(i) { return padL + (i / HORIZON) * plotW; }
    function Y(v) { return padT + (hi - v) / (hi - lo) * plotH; }
    var out = "", i;

    var ticks = [lo, 0, hi];
    for (i = 0; i < ticks.length; i++) {
      var ty = Y(ticks[i]);
      out += '<line x1="' + padL + '" y1="' + ty.toFixed(1) + '" x2="' + W + '" y2="' + ty.toFixed(1) +
        '" stroke="' + (ticks[i] === 0 ? C.zero : C.grid) + '"' + (ticks[i] === 0 ? ' stroke-dasharray="4 4"' : "") + "></line>";
      out += '<text x="' + (padL - 8) + '" y="' + (ty + 3.5).toFixed(1) +
        '" text-anchor="end" font-family="IBM Plex Mono,monospace" font-size="10" fill="' + C.faint + '">' +
        moneyCompact(ticks[i]) + "</text>";
    }

    // The no-battery path is context, so it sits behind the live configuration.
    if (comparison) {
      var alt = "";
      for (i = 0; i <= HORIZON; i++) {
        alt += (i === 0 ? "M" : "L") + X(i).toFixed(1) + " " + Y(comparison.series[i]).toFixed(1) + " ";
      }
      out += '<path d="' + alt + '" fill="none" stroke="' + C.grey + '" stroke-width="1.6" stroke-dasharray="4 3"></path>';
    }

    var line = "", area = "";
    for (i = 0; i <= HORIZON; i++) {
      line += (i === 0 ? "M" : "L") + X(i).toFixed(1) + " " + Y(series[i]).toFixed(1) + " ";
    }
    area = line + "L" + X(HORIZON).toFixed(1) + " " + Y(0).toFixed(1) + " L" + X(0).toFixed(1) + " " + Y(0).toFixed(1) + " Z";
    out += '<path d="' + area + '" fill="' + C.amber + '" fill-opacity="0.12"></path>';
    out += '<path d="' + line + '" fill="none" stroke="' + C.amber + '" stroke-width="2.2" stroke-linejoin="round"></path>';

    if (main.payback !== null && isFinite(main.payback)) {
      var px = X(main.payback);
      out += '<line x1="' + px.toFixed(1) + '" y1="' + padT + '" x2="' + px.toFixed(1) + '" y2="' + (H - padB) +
        '" stroke="' + C.green + '" stroke-dasharray="3 3"></line>';
      out += '<circle cx="' + px.toFixed(1) + '" cy="' + Y(0).toFixed(1) + '" r="4" fill="' + C.green + '"></circle>';
      out += '<text x="' + (px + 7).toFixed(1) + '" y="' + (padT + 9) + '" font-family="IBM Plex Mono,monospace" font-size="10" fill="' + C.green + '">payback ' + nf1.format(main.payback) + " yr</text>";
    }
    [0, 5, 10, 15, 20, 25].forEach(function (t) {
      out += '<text x="' + X(t).toFixed(1) + '" y="' + (H - 8) + '" text-anchor="middle" font-family="IBM Plex Mono,monospace" font-size="10" fill="' + C.faint + '">' + t + "</text>";
    });
    out += '<text x="' + (padL - 8) + '" y="' + (H - 8) + '" text-anchor="end" font-family="IBM Plex Mono,monospace" font-size="10" fill="' + C.faint + '">yrs</text>';
    return svg(out, W, H, "Cumulative cash position over 25 years, net of " + money(main.capexTotal) + " capital cost");
  }

  function dayChart(day, title, width) {
    var W = Math.max(200, Math.round(width || 420)), H = 210, padL = 46, padR = 10, padT = 24, padB = 24;
    var plotW = W - padL - padR, plotH = H - padT - padB;
    var max = 0, i;
    for (i = 0; i < 24; i++) { max = Math.max(max, day.pv[i], day.load[i]); }
    max = max * 1.12 || 1;
    function X(h) { return padL + (h / 23) * plotW; }
    function Y(v) { return padT + (1 - v / max) * plotH; }

    var out = '<text x="' + padL + '" y="13" font-family="IBM Plex Mono,monospace" font-size="10" fill="' + C.muted + '">' + title + "</text>";
    [0.25, 0.5, 0.75, 1].forEach(function (f) {
      out += '<line x1="' + padL + '" y1="' + Y(max * f).toFixed(1) + '" x2="' + (W - padR) + '" y2="' + Y(max * f).toFixed(1) + '" stroke="' + C.grid + '"></line>';
    });
    out += '<line x1="' + padL + '" y1="' + Y(0) + '" x2="' + (W - padR) + '" y2="' + Y(0) + '" stroke="' + C.zero + '"></line>';

    var area = "", line = "";
    for (i = 0; i < 24; i++) {
      area += (i === 0 ? "M" : "L") + X(i).toFixed(1) + " " + Y(day.pv[i]).toFixed(1) + " ";
      line += (i === 0 ? "M" : "L") + X(i).toFixed(1) + " " + Y(day.load[i]).toFixed(1) + " ";
    }
    area += "L" + X(23).toFixed(1) + " " + Y(0).toFixed(1) + " L" + X(0).toFixed(1) + " " + Y(0).toFixed(1) + " Z";
    out += '<path d="' + area + '" fill="' + C.amber + '" fill-opacity="0.22"></path>';
    out += '<path d="' + line + '" fill="none" stroke="' + C.cream + '" stroke-width="1.6" stroke-dasharray="3 2.5"></path>';

    out += '<text x="' + (padL - 6) + '" y="' + (Y(max) + 3).toFixed(1) + '" text-anchor="end" font-family="IBM Plex Mono,monospace" font-size="10" fill="' + C.faint + '">' + nf1.format(max) + " kW</text>";
    out += '<text x="' + (padL - 6) + '" y="' + Y(0) + '" text-anchor="end" font-family="IBM Plex Mono,monospace" font-size="10" fill="' + C.faint + '">0</text>';
    [0, 6, 12, 18, 23].forEach(function (t) {
      out += '<text x="' + X(t).toFixed(1) + '" y="' + (H - 6) + '" text-anchor="middle" font-family="IBM Plex Mono,monospace" font-size="10" fill="' + C.faint + '">' + (t === 23 ? "24h" : String(t).padStart(2, "0")) + "</text>";
    });
    return svg(out, W, H, "Average " + title + " day: solar generation against household load in kW");
  }

  /* ------------------------------------------------------------------ *
   * Settings
   * ------------------------------------------------------------------ */
  function readSettings() {
    return {
      size: parseFloat(els.size.value),
      capexPerKwp: parseFloat(els.capex.value),
      consumption: parseFloat(els.consumption.value),
      tariffP: parseFloat(els.tariff.value) / 100,
      exportP: parseFloat(els.exportrate.value) / 100,
      netMetering: els.netmetering.checked,
      inflation: parseFloat(els.inflation.value) / 100,
      battery: {
        enabled: els.battery.checked,
        kwh: parseFloat(els.batteryKwh.value),
        costPerKwh: parseFloat(els.batteryCost.value)
      },
      site: state.site
    };
  }

  function syncOutputs(s) {
    els.sizeOut.textContent = nf1.format(s.size) + " kWp";
    els.areaOut.textContent = Math.round(s.size * 5) + " m\u00b2";
    els.capexOut.textContent = money(s.capexPerKwp) + "/kWp";
    els.capexTotalOut.textContent = money(s.size * s.capexPerKwp);
    els.consumptionOut.textContent = nf0.format(s.consumption) + " kWh/yr";
    els.tariffOut.textContent = (s.tariffP * 100).toFixed(1) + "p/kWh";
    els.exportrateOut.textContent = (s.exportP * 100).toFixed(1) + "p/kWh";
    els.inflationOut.textContent = (s.inflation * 100).toFixed(2).replace(/\.?0+$/, "") + "%/yr";
    els.exportField.classList.toggle("is-hidden", s.netMetering);
    els.netmeteringHint.textContent = s.netMetering
      ? "Credits capped at your import bill, no cash-out."
      : "Exports paid at the tariff below.";
    els.batteryFields.classList.toggle("is-hidden", !s.battery.enabled);
    els.batteryHint.textContent = s.battery.enabled
      ? "Hourly charge and discharge, 90% round trip."
      : "Off \u2014 solar-only payback.";
    els.batteryKwhOut.textContent = nf1.format(s.battery.kwh) + " kWh";
    els.batteryCostOut.textContent = money(s.battery.costPerKwh) + "/kWh";
    els.batteryTotalOut.textContent = money(s.battery.kwh * s.battery.costPerKwh);
  }

  /* ------------------------------------------------------------------ *
   * Scenarios
   * ------------------------------------------------------------------ */
  function clone(o) {
    var c = {}, k;
    for (k in o) { if (Object.prototype.hasOwnProperty.call(o, k)) { c[k] = o[k]; } }
    return c;
  }

  function toSeg(o) { var c = clone(o); c.netMetering = false; c.exportP = 0.15; return c; }
  function toNetMetering(o) { var c = clone(o); c.netMetering = true; return c; }
  function withoutBattery(o) {
    var c = clone(o);
    c.battery = { enabled: false, kwh: 0, costPerKwh: 0 };
    return c;
  }

  function compareRow(label, r, highlight) {
    return "<tr" + (highlight ? ' class="base"' : "") + '><th scope="row">' + label + "</th>" +
      '<td class="num">' + money(r.capexTotal) + "</td>" +
      '<td class="num">' + yrs(r.payback) + "</td>" +
      '<td class="num">' + money(r.net25) + "</td></tr>";
  }

  /** Four futures against the current settings; the policy row flips whichever way is meaningful. */
  function scenariosFor(o) {
    return [
      { label: "Your settings", base: true, apply: function (x) { return x; } },
      o.netMetering
        ? { label: "Net metering ends", tag: "SEG-only 15p", apply: toSeg }
        : { label: "Net metering restored", tag: "1:1 credit", apply: toNetMetering },
      {
        label: "Energy inflation",
        tagOf: function (s) { return (Math.max(0, s.inflation - 0.02) * 100).toFixed(1) + "%/yr"; },
        apply: function (s) { var c = clone(s); c.inflation = Math.max(0, s.inflation - 0.02); return c; }
      },
      {
        label: "Energy inflation",
        tagOf: function (s) { return (Math.min(0.14, s.inflation + 0.02) * 100).toFixed(1) + "%/yr"; },
        apply: function (s) { var c = clone(s); c.inflation = Math.min(0.14, s.inflation + 0.02); return c; }
      },
      {
        label: "SEG-only at 2%/yr inflation",
        apply: function (s) { var c = toSeg(s); c.inflation = 0.02; return c; }
      }
    ];
  }

  /* ------------------------------------------------------------------ *
   * Render
   * ------------------------------------------------------------------ */
  function render(s) {
    if (!state.site) { return; }

    var m = model(s);
    var noBat = s.battery.enabled ? model(withoutBattery(s)) : null;
    var pb = m.payback;
    var storageNote = "";

    if (noBat && pb !== null && noBat.payback !== null) {
      var d = pb - noBat.payback;
      storageNote = d > 0.05
        ? " Storage adds <b>" + nf1.format(d) + " yr</b> to payback."
        : d < -0.05
          ? " Storage shortens payback by <b>" + nf1.format(-d) + " yr</b>."
          : " Storage is roughly payback-neutral.";
    }

    els.lead.textContent = "A " + nf1.format(s.size) + " kWp roof in " + state.site.site.name + " pays back in";
    els.payback.textContent = pb === null ? "25+" : nf1.format(pb);
    els.paybackNote.innerHTML = (pb === null
      ? "Does not recover <b>" + money(m.capexTotal) + "</b> within 25 years at these settings."
      : "Recovers <b>" + money(m.capexTotal) + "</b> in " + (Math.ceil(pb) === 1 ? "year one" : "year " + Math.ceil(pb)) +
        ", then earns <b>" + money(m.net25) + "</b> over 25 years.") + storageNote;

    var policy = model((s.netMetering ? toSeg : toNetMetering)(s));
    var policyDelta = (policy.payback !== null && pb !== null) ? policy.payback - pb : null;
    var policyGap = (policyDelta === null || Math.abs(policyDelta) < 0.05) ? "" :
      " (" + (policyDelta >= 0 ? "+" : "\u2212") + nf1.format(Math.abs(policyDelta)) + " yr)";
    var policyWhy = (policyDelta !== null && policyDelta < -0.5)
      ? " Credits are capped at your import bill, so surplus generation earns nothing."
      : "";
    els.altLine.innerHTML = (s.netMetering ? "If net metering ends" : "With net metering restored") +
      ": <b>" + yrs(policy.payback) + " years</b>" + policyGap + "." + policyWhy;

    els.statYield.textContent = kwh(m.pv);
    els.statSpecific.textContent = "kWh/kWp for " + state.site.site.name;
    els.statSelf.textContent = pct(m.selfShare);
    els.statSelfNote.textContent = kwh(m.self) + " of " + kwh(m.pv);
    els.statSave.textContent = money(m.firstYearSaving) + "/yr";
    els.statBill.textContent = "bill falls to " + money(m.billWithSolar);
    els.statExport.textContent = kwh(m.exported);
    els.statExportNote.textContent = "credited at " + (m.effectiveExportRate * 100).toFixed(1) + "p/kWh" +
      (m.effectiveExportRate < m.exportRate - 0.0005 ? " (cap applied)" : "");

    // Scenario table. The baseline row reuses the model already computed above.
    var basePb = pb;
    function signature(o) {
      var c = clone(o);
      delete c.site;
      return JSON.stringify(c);
    }
    var baseSig = signature(s);
    var scenarios = scenariosFor(s).map(function (sc) {
      var applied = sc.base ? s : sc.apply(s);
      return { sc: sc, sig: signature(applied), r: sc.base ? m : model(applied) };
    }).filter(function (item) {
      // A clamped scenario (inflation already at 0%) would just repeat the baseline.
      return item.sc.base || item.sig !== baseSig;
    });
    var allFinite = scenarios.every(function (item) { return item.r.payback !== null; });
    var slowest = -1, slowestPb = -1;
    if (allFinite) {
      scenarios.forEach(function (item, i) {
        if (item.r.payback > slowestPb) { slowestPb = item.r.payback; slowest = i; }
      });
    }

    var rows = "";
    scenarios.forEach(function (item, i) {
      var sc = item.sc, r = item.r;
      var delta = "\u2014", deltaClass = "num";
      if (sc.base) {
        delta = "\u2014";
      } else if (r.payback === null || basePb === null) {
        delta = r.payback === null ? ">25" : "n/a";
        deltaClass = "num neg";
      } else {
        var d2 = r.payback - basePb;
        delta = Math.abs(d2) < 0.05 ? "\u2014" : (d2 >= 0 ? "+" : "\u2212") + nf1.format(Math.abs(d2)) + " yr";
        // A shorter payback is the good outcome here.
        deltaClass = "num " + (d2 > 0.01 ? "neg" : d2 < -0.01 ? "pos" : "");
      }
      var tag = sc.tagOf ? sc.tagOf(s) : sc.tag;
      if (allFinite && !sc.base && i === slowest) { tag = "slowest"; }
      rows += '<tr' + (sc.base ? ' class="base"' : "") + '><th scope="row">' + sc.label +
        (tag ? '<span class="tag">' + tag + "</span>" : "") + "</th>" +
        '<td class="num">' + yrs(r.payback) + "</td>" +
        '<td class="' + deltaClass + '">' + delta + "</td></tr>";
    });
    els.scenarioBody.innerHTML = rows;

    // With / without storage
    els.compareCard.classList.toggle("is-hidden", !noBat);
    if (noBat) {
      els.compareSize.textContent = nf1.format(s.size) + " kWp array";
      els.compareBody.innerHTML = compareRow("No battery", noBat, false) +
        compareRow(nf1.format(s.battery.kwh) + " kWh battery", m, true);
    }

    // Charts
    var monthly = state.site.monthlyKwhPerKwp.map(function (v) { return v * s.size; });
    els.monthlyChart.innerHTML = barChart(monthly, MONTHS, els.monthlyChart.clientWidth);

    els.cashChart.innerHTML = cashChart(m, noBat, els.cashChart.clientWidth);
    els.cashLegend.innerHTML = noBat
      ? '<span><i class="sw" aria-hidden="true"></i>With storage</span><span><i class="sw alt" aria-hidden="true"></i>Without storage</span>'
      : "";

    els.dayJul.innerHTML = dayChart(m.days.jul, "July \u00b7 average day", els.dayJul.clientWidth);
    els.dayJan.innerHTML = dayChart(m.days.jan, "January \u00b7 average day", els.dayJan.clientWidth);

    // Provenance
    var site = state.site;
    els.siteMeta.textContent = Math.round(site.annualKwhPerKwp) + " kWh/kWp";
    els.chipSource.textContent = site.method.radiationDb + " \u00b7 " + site.method.tilt + "\u00b0 / S \u00b7 " + site.method.losses + "% losses";
    els.fetchedNote.textContent = "Source: PVGIS " + site.method.radiationDb + " \u00b7 " + site.method.years +
      " \u00b7 " + site.site.name + " " + site.site.lat.toFixed(2) + "\u00b0, " + site.site.lon.toFixed(2) +
      "\u00b0 \u00b7 fetched " + site.method.fetched;

  }

  /* ------------------------------------------------------------------ *
   * Data loading
   * ------------------------------------------------------------------ */
  /** Fail fast instead of leaving the headline on "Loading" forever. */
  function fetchJson(url, timeoutMs) {
    var controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    var timer = controller ? window.setTimeout(function () { controller.abort(); }, timeoutMs || 8000) : null;
    return fetch(url, controller ? { signal: controller.signal } : undefined)
      .then(function (r) {
        if (!r.ok) { throw new Error("HTTP " + r.status); }
        return r.json();
      })
      .finally(function () { if (timer) { window.clearTimeout(timer); } });
  }

  function loadSite(slug) {
    els.paybackNote.textContent = "Loading the PVGIS series for this roof\u2026";
    return fetchJson("data/pvgis/" + slug + ".json")
      .then(function (json) {
        if (!json.hourlyWPerKwp || json.hourlyWPerKwp.length !== HOURS) {
          throw new Error("unexpected series length");
        }
        state.site = json;
        render(readSettings());
      })
      .catch(function (err) {
        els.payback.textContent = "\u2014";
        els.paybackNote.textContent = "Could not load the PVGIS series (" + err.message +
          "). Serve this folder over HTTP \u2014 file:// blocks local JSON fetches.";
          });
  }

  function init() {
    fetchJson("data/pvgis/index.json")
      .then(function (json) {
        els.site.innerHTML = json.sites.map(function (s) {
          return '<option value="' + s.slug + '">' + s.name + " \u2014 " + Math.round(s.annualKwhPerKwp) + " kWh/kWp</option>";
        }).join("");
        var london = json.sites.find(function (s) { return s.slug === "london"; });
        if (london) { els.site.value = london.slug; }
        return loadSite(els.site.value);
      })
      .catch(function (err) {
        els.paybackNote.textContent = "Could not load data/pvgis/index.json (" + err.message +
          "). Run `node scripts/fetch-pvgis.mjs`, then serve this folder over HTTP.";
          });
  }

  /* ------------------------------------------------------------------ *
   * Events
   * ------------------------------------------------------------------ */
  function onChange() {
    var s = readSettings();
    syncOutputs(s);
    render(s);
  }

  Array.prototype.forEach.call(
    [els.size, els.capex, els.consumption, els.tariff, els.exportrate, els.inflation, els.batteryKwh, els.batteryCost],
    function (input) { input.addEventListener("input", onChange); }
  );
  els.netmetering.addEventListener("change", onChange);
  els.battery.addEventListener("change", onChange);
  els.site.addEventListener("change", function () { loadSite(els.site.value); });

  // Charts are drawn at real pixel width, so re-draw them when the layout changes.
  var resizeTimer = null;
  window.addEventListener("resize", function () {
    window.clearTimeout(resizeTimer);
    resizeTimer = window.setTimeout(function () { render(readSettings()); }, 150);
  });

  syncOutputs(readSettings());
  init();
})();
