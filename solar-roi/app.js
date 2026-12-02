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
    ink: cssVar("--ink", "#000000"),
    body: cssVar("--body", "#5a5e62"),
    muted: cssVar("--muted", "#b2b2b2"),

    grid: cssVar("--line", "#e5e7eb"),
    paper: cssVar("--paper", "#ffffff"),
    bar: cssVar("--muted", "#b2b2b2"),
    navy: cssVar("--navy", "#0f1ea1")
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
  function esc(v) {
    return String(v).replace(/[&<>\"]/g, function (c) {
      return c === "&" ? "&amp;" : c === "<" ? "&lt;" : c === ">" ? "&gt;" : "&quot;";
    });
  }

  /* ------------------------------------------------------------------ *
   * DOM
   * ------------------------------------------------------------------ */
  var state = { site: null, sites: [], lookup: null };

  function el(id) { return document.getElementById(id); }

  var els = {
    site: el("site"), siteMeta: el("siteMeta"),
    postcode: el("postcode"), postcodeBtn: el("postcodeBtn"),
    postcodeStatus: el("postcodeStatus"), siteDistance: el("siteDistance"),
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
    var W = Math.max(200, Math.round(width || 720));
    var H = Math.round(Math.min(330, Math.max(230, W * 0.52))), padL = 6, padR = 6, padT = 24, padB = 30;
    var showValues = W >= 360;
    // Twelve month labels collide on a phone, so keep every other one.
    var labelEvery = W < 340 ? 2 : 1;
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
        '" height="' + bh.toFixed(1) + '" fill="' + (isPeak ? C.navy : C.bar) + '"></rect>';
      if (showValues) {
        out += '<text x="' + (x + w / 2).toFixed(1) + '" y="' + (y - 6).toFixed(1) +
          '" text-anchor="middle" font-family="Inter,sans-serif" font-size="12" fill="' + C.body + '">' +
          nf0.format(values[i]) + "</text>";
      }
      if (i % labelEvery === 0) {
        out += '<text x="' + (x + w / 2).toFixed(1) + '" y="' + (H - padB + 16) +
          '" text-anchor="middle" font-family="Inter,sans-serif" font-size="12" fill="' + C.body + '">' +
          labels[i] + "</text>";
      }
    }
    out += '<line x1="0" y1="' + (H - padB) + '" x2="' + W + '" y2="' + (H - padB) + '" stroke="' + C.grid + '"></line>';
    return svg(out, W, H, "Monthly generation in kWh");
  }

  function cashChart(main, comparison, width) {
    var W = Math.max(200, Math.round(width || 760));
    // Height grows with width so a full-bleed page does not flatten the curve.
    var H = Math.round(Math.min(430, Math.max(300, W * 0.22))), padL = 68, padR = 16, padT = 20, padB = 32;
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
        '" stroke="' + (ticks[i] === 0 ? C.muted : C.grid) + '"' + (ticks[i] === 0 ? ' stroke-dasharray="4 4"' : "") + "></line>";
      out += '<text x="' + (padL - 8) + '" y="' + (ty + 3.5).toFixed(1) +
        '" text-anchor="end" font-family="Inter,sans-serif" font-size="12" fill="' + C.body + '">' +
        moneyCompact(ticks[i]) + "</text>";
    }

    // The no-battery path is context, so it sits behind the live configuration.
    if (comparison) {
      var alt = "";
      for (i = 0; i <= HORIZON; i++) {
        alt += (i === 0 ? "M" : "L") + X(i).toFixed(1) + " " + Y(comparison.series[i]).toFixed(1) + " ";
      }
      out += '<path d="' + alt + '" fill="none" stroke="' + C.body + '" stroke-width="1.4" stroke-dasharray="4 3"></path>';
    }

    var line = "", area = "";
    for (i = 0; i <= HORIZON; i++) {
      line += (i === 0 ? "M" : "L") + X(i).toFixed(1) + " " + Y(series[i]).toFixed(1) + " ";
    }
    area = line + "L" + X(HORIZON).toFixed(1) + " " + Y(0).toFixed(1) + " L" + X(0).toFixed(1) + " " + Y(0).toFixed(1) + " Z";
    out += '<path d="' + area + '" fill="' + C.navy + '" fill-opacity="0.07"></path>';
    out += '<path d="' + line + '" fill="none" stroke="' + C.navy + '" stroke-width="2" stroke-linejoin="round"></path>';

    if (main.payback !== null && isFinite(main.payback)) {
      var px = X(main.payback);
      out += '<line x1="' + px.toFixed(1) + '" y1="' + padT + '" x2="' + px.toFixed(1) + '" y2="' + (H - padB) +
        '" stroke="' + C.navy + '" stroke-width="1.2"></line>';
      out += '<circle cx="' + px.toFixed(1) + '" cy="' + Y(0).toFixed(1) + '" r="3.5" fill="' + C.paper + '" stroke="' + C.navy + '" stroke-width="2"></circle>';
      var label = "payback " + nf1.format(main.payback) + " yr";
      var lx = px + 8, anchor = "start", labelY = padT + 9;
      // Keep the annotation inside the plot when payback lands near the right edge;
      // drop it a row so it never sits on the top axis tick.
      if (lx + label.length * 6.6 > W - padR) {
        lx = px - 8; anchor = "end"; labelY = padT + 26;
        if (lx - label.length * 6.6 < padL) { lx = padL + 2; anchor = "start"; labelY = padT - 6; }
      }
      out += '<text x="' + lx.toFixed(1) + '" y="' + labelY + '" text-anchor="' + anchor +
        '" font-family="Inter,sans-serif" font-size="12" fill="' + C.ink + '">' + label + "</text>";
    }
    [0, 5, 10, 15, 20, 25].forEach(function (t) {
      out += '<text x="' + X(t).toFixed(1) + '" y="' + (H - 10) + '" text-anchor="middle" font-family="Inter,sans-serif" font-size="12" fill="' + C.body + '">' + t + "</text>";
    });
    return svg(out, W, H, "Cumulative cash position over 25 years, net of " + money(main.capexTotal) + " capital cost");
  }

  function dayChart(day, title, width) {
    var W = Math.max(200, Math.round(width || 420));
    var H = Math.round(Math.min(290, Math.max(200, W * 0.38))), padL = 46, padR = 10, padT = 24, padB = 24;
    var plotW = W - padL - padR, plotH = H - padT - padB;
    var max = 0, i;
    for (i = 0; i < 24; i++) { max = Math.max(max, day.pv[i], day.load[i]); }
    max = max * 1.12 || 1;
    function X(h) { return padL + (h / 23) * plotW; }
    function Y(v) { return padT + (1 - v / max) * plotH; }

    var out = '<text x="' + padL + '" y="13" font-family="Inter,sans-serif" font-size="12" fill="' + C.body + '">' + title + "</text>";
    [0.25, 0.5, 0.75, 1].forEach(function (f) {
      out += '<line x1="' + padL + '" y1="' + Y(max * f).toFixed(1) + '" x2="' + (W - padR) + '" y2="' + Y(max * f).toFixed(1) + '" stroke="' + C.grid + '"></line>';
    });
    out += '<line x1="' + padL + '" y1="' + Y(0) + '" x2="' + (W - padR) + '" y2="' + Y(0) + '" stroke="' + C.muted + '"></line>';

    var area = "", pv = "", line = "";
    for (i = 0; i < 24; i++) {
      area += (i === 0 ? "M" : "L") + X(i).toFixed(1) + " " + Y(day.pv[i]).toFixed(1) + " ";
      pv += (i === 0 ? "M" : "L") + X(i).toFixed(1) + " " + Y(day.pv[i]).toFixed(1) + " ";
      line += (i === 0 ? "M" : "L") + X(i).toFixed(1) + " " + Y(day.load[i]).toFixed(1) + " ";
    }
    area += "L" + X(23).toFixed(1) + " " + Y(0).toFixed(1) + " L" + X(0).toFixed(1) + " " + Y(0).toFixed(1) + " Z";
    out += '<path d="' + area + '" fill="' + C.navy + '" fill-opacity="0.08"></path>';
    out += '<path d="' + pv + '" fill="none" stroke="' + C.navy + '" stroke-width="1.2"></path>';
    out += '<path d="' + line + '" fill="none" stroke="' + C.body + '" stroke-width="1.4" stroke-dasharray="3 3"></path>';

    out += '<text x="' + (padL - 6) + '" y="' + (Y(max) + 3).toFixed(1) + '" text-anchor="end" font-family="Inter,sans-serif" font-size="12" fill="' + C.body + '">' + nf1.format(max) + " kW</text>";
    out += '<text x="' + (padL - 6) + '" y="' + Y(0) + '" text-anchor="end" font-family="Inter,sans-serif" font-size="12" fill="' + C.body + '">0</text>';
    [0, 6, 12, 18, 23].forEach(function (t) {
      out += '<text x="' + X(t).toFixed(1) + '" y="' + (H - 6) + '" text-anchor="middle" font-family="Inter,sans-serif" font-size="12" fill="' + C.body + '">' + (t === 23 ? "24h" : String(t).padStart(2, "0")) + "</text>";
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
      ? "Credits capped at your import bill, no cash-out"
      : "Exports paid at the tariff below";
    els.batteryFields.classList.toggle("is-hidden", !s.battery.enabled);
    els.batteryHint.textContent = s.battery.enabled
      ? "Hourly charge and discharge, 90% round trip"
      : "Off \u2014 solar-only payback";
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

  /** Settings without the site, so two scenarios can be compared for equality. */
  function signature(o) {
    var c = clone(o);
    delete c.site;
    return JSON.stringify(c);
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

    var sizeText = nf1.format(s.size);
    // "an 8 kWp" and "an 11 kWp" read right; every other step takes "a".
    var article = /^(8|11|18)/.test(sizeText) ? "An" : "A";
    els.lead.innerHTML = article + " " + sizeText + " kWp roof in <b class=\"city\">" +
      esc(state.site.site.name) + "</b> pays back in";
    els.payback.textContent = pb === null ? "25+" : nf1.format(pb);
    els.paybackNote.innerHTML = (pb === null
      ? "Does not recover <b>" + money(m.capexTotal) + "</b> within 25 years at these settings."
      : "Recovers <b>" + money(m.capexTotal) + "</b> in " + (Math.ceil(pb) === 1 ? "year one" : "year " + Math.ceil(pb)) +
        ", then earns <b>" + money(m.net25) + "</b> over 25 years.") + storageNote;

    var policy = model((s.netMetering ? toSeg : toNetMetering)(s));
    var policyDelta = (policy.payback !== null && pb !== null) ? policy.payback - pb : null;
    var policyGap = (policyDelta === null || Math.abs(policyDelta) < 0.05) ? "" :
      " (" + (policyDelta >= 0 ? "+" : "\u2212") + nf1.format(Math.abs(policyDelta)) + " yr)";
    // The cap explains why metering can hurt, so it only belongs under "if net metering ends".
    var policyWhy = (s.netMetering && policyDelta !== null && policyDelta < -0.5)
      ? " Credits are capped at your import bill, so surplus generation earns nothing."
      : "";
    els.altLine.innerHTML = (s.netMetering ? "If net metering ends" : "With net metering restored") +
      ": <b>" + yrs(policy.payback) + " years</b>" + policyGap + "." + policyWhy;

    els.statYield.textContent = kwh(m.pv);
    els.statSpecific.innerHTML = "kWh/kWp for <b>" + esc(state.site.site.name) + "</b>";
    els.statSelf.textContent = pct(m.selfShare);
    els.statSelfNote.textContent = kwh(m.self) + " of " + kwh(m.pv);
    els.statSave.textContent = money(m.firstYearSaving) + "/yr";
    els.statBill.textContent = "bill falls to " + money(m.billWithSolar);
    els.statExport.textContent = kwh(m.exported);
    els.statExportNote.textContent = "credited at " + (m.effectiveExportRate * 100).toFixed(1) + "p/kWh" +
      (m.effectiveExportRate < m.exportRate - 0.0005 ? " (cap applied)" : "");

    // Scenario table. The baseline row reuses the model already computed above.
    var basePb = pb;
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
    els.chipSource.textContent = site.method.radiationDb + " \u00b7 " + site.method.tilt + "\u00b0 south \u00b7 " + site.method.losses + "% losses";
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
        if (!r.ok) {
          var err = new Error("HTTP " + r.status);
          err.status = r.status;
          throw err;
        }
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

  /* ------------------------------------------------------------------ *
   * Postcode lookup (postcodes.io, straight from the browser)
   * ------------------------------------------------------------------ */
  var POSTCODE_API = "https://api.postcodes.io";

  function haversineKm(a, b) {
    var rad = Math.PI / 180, R = 6371;
    var dLat = (b.lat - a.lat) * rad, dLon = (b.lon - a.lon) * rad;
    var h = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
    return 2 * R * Math.asin(Math.sqrt(h));
  }

  function nearestSite(lat, lon) {
    var best = null, bestKm = Infinity;
    state.sites.forEach(function (s) {
      var km = haversineKm({ lat: lat, lon: lon }, { lat: s.lat, lon: s.lon });
      if (km < bestKm) { bestKm = km; best = s; }
    });
    return { site: best, km: bestKm };
  }

  /** Accepts "M1 1AE", "M11AE" or an outcode such as "SW1A". */
  function parsePostcode(raw) {
    var v = String(raw || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
    if (!v) { return null; }
    if (/^[A-Z]{1,2}[0-9][A-Z0-9]?[0-9][A-Z]{2}$/.test(v)) { return { q: v, outcode: false }; }
    if (/^[A-Z]{1,2}[0-9][A-Z0-9]?$/.test(v)) { return { q: v, outcode: true }; }
    return null;
  }

  function setStatus(message, kind) {
    els.postcodeStatus.textContent = message;
    els.postcodeStatus.classList.toggle("is-error", kind === "error");
    els.postcodeStatus.classList.toggle("is-ok", kind === "ok");
    els.postcode.setAttribute("aria-invalid", kind === "error" ? "true" : "false");
  }

  function formatKm(km) {
    return km < 10 ? nf1.format(km) + " km" : nf0.format(Math.round(km)) + " km";
  }

  function prettyPostcode(q) {
    var s = String(q || "").replace(/\s+/g, "").toUpperCase();
    return s.length > 4 ? s.slice(0, s.length - 3) + " " + s.slice(-3) : s;
  }

  function clearDistance() {
    els.siteDistance.textContent = "";
    els.siteDistance.removeAttribute("title");
    els.siteDistance.classList.remove("is-stale");
    state.lookup = null;
  }

  // Every lookup takes a token: only the newest response may write to the page.
  var lookupSeq = 0;
  var pendingLookups = 0;

  // Counted rather than token-guarded, so an override between request and response
  // still clears the busy state.
  function setBusy(on) {
    pendingLookups = Math.max(0, pendingLookups + (on ? 1 : -1));
    if (pendingLookups > 0) { els.postcodeBtn.setAttribute("aria-busy", "true"); }
    else { els.postcodeBtn.removeAttribute("aria-busy"); }
  }

  function lookupPostcode() {
    var parsed = parsePostcode(els.postcode.value);
    if (!parsed) {
      clearDistance();
      setStatus("That does not look like a UK postcode. Try M1 1AE or SW1A.", "error");
      return;
    }
    var seq = ++lookupSeq;
    var url = POSTCODE_API + (parsed.outcode ? "/outcodes/" : "/postcodes/") + encodeURIComponent(parsed.q);
    setBusy(true);
    setStatus("Looking up " + prettyPostcode(parsed.q) + "\u2026");

    fetchJson(url, 8000)
      .then(function (json) {
        if (seq !== lookupSeq) { return; }
        var res = json.result;
        if (!res) {
          clearDistance();
          setStatus(prettyPostcode(parsed.q) + " is not in the ONS register \u2014 check it and try again.", "error");
          return;
        }
        var label = (parsed.outcode ? res.outcode : res.postcode) || prettyPostcode(parsed.q);
        var lat = res.latitude, lon = res.longitude;
        // The Crown Dependencies come back with null coordinates, and isFinite(null) is true,
        // so check the type as well; 0,0 would otherwise fake a 5,000 km distance.
        if (typeof lat !== "number" || typeof lon !== "number" || !isFinite(lat) || !isFinite(lon) || (lat === 0 && lon === 0)) {
          clearDistance();
          setStatus(label + " is outside Great Britain, so there is no PVGIS site for it.", "error");
          return;
        }
        var hit = nearestSite(lat, lon);
        if (!hit.site) { throw new Error("no PVGIS sites loaded"); }
        var km = formatKm(hit.km);
        var message = label + " \u2192 nearest PVGIS site is " + hit.site.name + ", " + km + " away." +
          (hit.km > 40 ? " That far out, treat the yield as regional, not local." : "");
        state.lookup = { q: parsed.q, message: message };
        els.siteDistance.textContent = km;
        els.siteDistance.title = label + " \u2192 " + hit.site.name + ", " + km + " away";
        els.siteDistance.classList.remove("is-stale");
        setStatus(message, "ok");
        els.site.value = hit.site.slug;
        loadSite(hit.site.slug);
      })
      .catch(function (err) {
        if (seq !== lookupSeq) { return; }
        clearDistance();
        // Isle of Man postcodes are real but absent from the ONS register, so they 404.
        var outsideGb = /^(IM|JE|GY)/.test(parsed.q);
        setStatus(err && err.status === 404
          ? (outsideGb
            ? prettyPostcode(parsed.q) + " is outside Great Britain, so there is no PVGIS site for it."
            : "No such postcode in the ONS register \u2014 check it and try again.")
          : "Postcode service unavailable \u2014 pick a PVGIS site below.", "error");
      })
      .finally(function () { setBusy(false); });
  }

  function init() {
    fetchJson("data/pvgis/index.json")
      .then(function (json) {
        state.sites = json.sites;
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
  els.site.addEventListener("change", function () {
    lookupSeq += 1; // a manual choice cancels any lookup still in flight
    clearDistance();
    setStatus("Snaps to the nearest PVGIS site");
    loadSite(els.site.value);
  });

  els.postcodeBtn.addEventListener("click", lookupPostcode);
  els.postcode.addEventListener("keydown", function (e) {
    if (e.key === "Enter") {
      e.preventDefault();
      lookupPostcode();
    }
  });

  // Editing the field after a lookup greys the distance until it is refreshed, and
  // swaps the sentence so the page never names a postcode the field does not show.
  els.postcode.addEventListener("input", function () {
    if (!state.lookup) { return; }
    var now = parsePostcode(els.postcode.value);
    var stale = !(now && now.q === state.lookup.q);
    els.siteDistance.classList.toggle("is-stale", stale);
    setStatus(stale ? "Field edited \u2014 press Find to refresh the distance." : state.lookup.message, "ok");
  });

  // Charts are drawn at real pixel width, so re-draw them when the layout changes.
  var resizeTimer = null;
  window.addEventListener("resize", function () {
    window.clearTimeout(resizeTimer);
    resizeTimer = window.setTimeout(function () { render(readSettings()); }, 150);
  });

  syncOutputs(readSettings());
  init();
})();
