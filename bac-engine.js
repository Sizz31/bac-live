/**
 * BAC Live — Minute-by-Minute Widmark Convolution Engine
 *
 * Models blood alcohol concentration (g/100 mL, expressed as %) by convolving
 * each drink's sipping interval [startTime, endTime] with a physiological
 * absorption window and subtracting zero-order elimination continuously,
 * then linearly interpolating to the exact second.
 *
 * Disclaimer: Estimate only. Individual metabolism varies widely. Never use
 * this calculation to decide whether it is safe or legal to drive.
 */

(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.BACEngine = factory();
  }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const ETHANOL_DENSITY_G_PER_ML = 0.789;
  const AU_STD_DRINK_GRAMS = 10.0;
  const AU_LEGAL_LIMIT = 0.05;
  const HIGH_RISK_LIMIT = 0.08;
  const MS_PER_MIN = 60_000;

  const DEFAULT_PROFILE = Object.freeze({
    weightKg: 80,
    weightUnit: 'kg', // 'kg' | 'lb'
    sex: 'male', // 'male' (r=0.68) | 'female' (r=0.55)
    absorptionMinutes: 30, // 20 | 30 | 45
    eliminationRate: 0.015, // 0.012 - 0.020 % per hour
    defaultSipMinutes: 25, // 15 | 25 | 35 | 45
  });

  const DEFAULT_SAVED_DRINKS = Object.freeze([
    { id: 'preset-full-strength', name: 'Full-Strength', volumeMl: 375, abv: 4.8 },
    { id: 'preset-mid-strength', name: 'Mid-Strength', volumeMl: 375, abv: 3.5 },
    { id: 'preset-premix', name: 'Premix Can', volumeMl: 375, abv: 5.0 },
    { id: 'preset-schooner', name: 'Schooner', volumeMl: 425, abv: 4.8 },
    { id: 'preset-wine', name: 'Wine Glass', volumeMl: 150, abv: 13.0 },
    { id: 'preset-shot', name: 'Spirit Shot', volumeMl: 30, abv: 40.0 },
  ]);

  function getWidmarkR(sex) {
    return sex === 'female' ? 0.55 : 0.68;
  }

  function calcEthanolGrams(volumeMl, abv) {
    const vol = Math.max(0, Number(volumeMl) || 0);
    const pct = Math.max(0, Math.min(100, Number(abv) || 0));
    return vol * (pct / 100) * ETHANOL_DENSITY_G_PER_ML;
  }

  function calcStandardDrinks(volumeMl, abv) {
    return calcEthanolGrams(volumeMl, abv) / AU_STD_DRINK_GRAMS;
  }

  function normalizeIngredients(ingredients) {
    if (!Array.isArray(ingredients)) return [];
    return ingredients
      .map((item) => {
        if (!item || typeof item !== 'object') return null;
        const volumeMl = Math.round(Math.max(0, Number(item.volumeMl) || 0) * 10) / 10;
        const abv = Math.round(Math.max(0, Math.min(96, Number(item.abv) || 0)) * 10) / 10;
        if (volumeMl <= 0 || abv <= 0) return null;
        const label = String(item.label || '').trim().slice(0, 32);
        return { label, volumeMl, abv };
      })
      .filter(Boolean);
  }

  function summarizeIngredients(ingredients) {
    const clean = normalizeIngredients(ingredients);
    const totalVolumeMl = Math.round(clean.reduce((s, i) => s + i.volumeMl, 0) * 10) / 10;
    const grams = clean.reduce((s, i) => s + calcEthanolGrams(i.volumeMl, i.abv), 0);
    const effectiveAbv =
      totalVolumeMl > 0
        ? Math.round((grams / (totalVolumeMl * ETHANOL_DENSITY_G_PER_ML)) * 1000) / 10
        : 0;
    return {
      ingredients: clean,
      totalVolumeMl,
      effectiveAbv,
      grams,
      stdDrinks: grams / AU_STD_DRINK_GRAMS,
    };
  }

  function calcDrinkEthanolGrams(drink) {
    if (!drink || typeof drink !== 'object') return 0;
    if (Array.isArray(drink.ingredients) && drink.ingredients.length > 0) {
      return drink.ingredients.reduce(
        (sum, ing) => sum + calcEthanolGrams(ing.volumeMl, ing.abv),
        0
      );
    }
    return calcEthanolGrams(drink.volumeMl, drink.abv);
  }

  function calcDrinkStandardDrinks(drink) {
    return calcDrinkEthanolGrams(drink) / AU_STD_DRINK_GRAMS;
  }

  /**
   * Antiderivative H(x) of clamp(x / T_a, 0, 1) used for exact analytical
   * convolution of uniform sipping over [t_s, t_e] with absorption window T_a.
   */
  function absorptionAntiderivative(x, T_a) {
    if (x <= 0) return 0;
    if (x < T_a) return (x * x) / (2 * T_a);
    return x - T_a / 2;
  }

  /**
   * Cumulative fraction in [0, 1] of a drink absorbed by minute `u`.
   */
  function cumulativeAbsorbedFraction(u, startMin, endMin, absMin) {
    const T_a = Math.max(1, absMin);
    const L = endMin - startMin;
    if (L <= 0.01) {
      if (u <= startMin) return 0;
      if (u >= startMin + T_a) return 1;
      return (u - startMin) / T_a;
    }
    const x1 = u - endMin;
    const x2 = u - startMin;
    const val = (absorptionAntiderivative(x2, T_a) - absorptionAntiderivative(x1, T_a)) / L;
    return Math.max(0, Math.min(1, val));
  }

  /**
   * Resolve a drink's effective end timestamp for simulation.
   * For an actively sipping drink, projects completion at startTime + defaultSipMinutes
   * (or now if elapsed already exceeded pace before auto-finish ran).
   */
  function getEffectiveEndTime(drink, nowMs, defaultSipMinutes) {
    const start = Number(drink.startTime);
    if (drink.isSipping) {
      const paceMs = Math.max(1, Number(defaultSipMinutes) || 25) * MS_PER_MIN;
      return Math.max(nowMs, start + paceMs);
    }
    const end = Number(drink.endTime);
    return Number.isFinite(end) && end >= start ? end : start;
  }

  /**
   * Run a minute-by-minute Widmark simulation across a list of drinks.
   *
   * Returns:
   * - currentBac: exact second-interpolated BAC at `nowMs`
   * - peakBac: highest BAC across the simulated window
   * - peakTimeMs: timestamp of peak BAC
   * - futurePeakBac: highest BAC from `nowMs` onward
   * - timeToUnder05Ms: timestamp when BAC drops below 0.05% (null if already <0.05% and stays <0.05%)
   * - soberTimeMs: timestamp when BAC reaches 0.000% from `nowMs` onward (null if already sober and stays sober)
   * - totalStdDrinks: sum of AU standard drinks in `drinks`
   * - points: [{ t: ms, bac: number }] minute-level timeline for charting
   */
  function simulate(drinks, profileInput, nowMs) {
    const profile = Object.assign({}, DEFAULT_PROFILE, profileInput || {});
    const now = typeof nowMs === 'number' ? nowMs : Date.now();
    const weightKg = Math.max(30, Number(profile.weightKg) || 80);
    const r = getWidmarkR(profile.sex);
    const absMin = Math.max(5, Number(profile.absorptionMinutes) || 30);
    const elimPerHr = Math.max(0.005, Math.min(0.03, Number(profile.eliminationRate) || 0.015));
    const elimPerMin = elimPerHr / 60;
    const defaultSipMin = Math.max(5, Number(profile.defaultSipMinutes) || 25);

    const validDrinks = (Array.isArray(drinks) ? drinks : [])
      .filter((d) => d && Number.isFinite(Number(d.startTime)) && calcDrinkEthanolGrams(d) > 0)
      .map((d) => {
        const grams = calcDrinkEthanolGrams(d);
        const totalBacGain = grams / (weightKg * r * 10);
        const startMs = Number(d.startTime);
        const endMs = getEffectiveEndTime(d, now, defaultSipMin);
        return {
          startMs,
          endMs,
          grams,
          stdDrinks: grams / AU_STD_DRINK_GRAMS,
          totalBacGain,
        };
      });

    const totalStdDrinks = validDrinks.reduce((acc, d) => acc + d.stdDrinks, 0);

    if (validDrinks.length === 0) {
      const startPlot = Math.floor((now - 30 * MS_PER_MIN) / MS_PER_MIN) * MS_PER_MIN;
      const points = [];
      for (let i = 0; i <= 150; i += 5) {
        points.push({ t: startPlot + i * MS_PER_MIN, bac: 0 });
      }
      return {
        currentBac: 0,
        peakBac: 0,
        peakTimeMs: null,
        futurePeakBac: 0,
        timeToUnder05Ms: null,
        soberTimeMs: null,
        totalStdDrinks: 0,
        points,
      };
    }

    const earliestStartMs = Math.min(...validDrinks.map((d) => d.startMs));
    const latestAbsorptionEndMs = Math.max(...validDrinks.map((d) => d.endMs)) + absMin * MS_PER_MIN;

    // Anchor simulation grid on exact whole minutes from earliest drink start (minus 1 min)
    const originMs = Math.floor(earliestStartMs / MS_PER_MIN) * MS_PER_MIN;
    const nowRelMin = (now - originMs) / MS_PER_MIN;
    const latestAbsRelMin = Math.ceil((latestAbsorptionEndMs - originMs) / MS_PER_MIN);

    // Precompute drink coordinates relative to originMs in fractional minutes
    const relDrinks = validDrinks.map((d) => ({
      startMin: (d.startMs - originMs) / MS_PER_MIN,
      endMin: (d.endMs - originMs) / MS_PER_MIN,
      totalBacGain: d.totalBacGain,
    }));

    // Cap simulation horizon to 48 hours past latest absorption to prevent runaway loops
    const maxMin = Math.max(Math.ceil(nowRelMin) + 120, latestAbsRelMin + 60);
    const hardCapMin = Math.max(maxMin, latestAbsRelMin + 48 * 60);

    const bacSeries = [0]; // bacSeries[m] = BAC at originMs + m * MS_PER_MIN
    let bac = 0;
    let peakBac = 0;
    let peakMin = 0;
    let m = 0;

    while (m < hardCapMin) {
      let absorbed = 0;
      for (let i = 0; i < relDrinks.length; i++) {
        const d = relDrinks[i];
        // Skip drinks that cannot contribute to [m, m+1]
        if (m + 1 <= d.startMin || m >= d.endMin + absMin) continue;
        const f0 = cumulativeAbsorbedFraction(m, d.startMin, d.endMin, absMin);
        const f1 = cumulativeAbsorbedFraction(m + 1, d.startMin, d.endMin, absMin);
        const delta = f1 - f0;
        if (delta > 0) {
          absorbed += d.totalBacGain * delta;
        }
      }

      bac = Math.max(0, bac + absorbed - elimPerMin);
      m += 1;
      bacSeries.push(bac);

      if (bac > peakBac) {
        peakBac = bac;
        peakMin = m;
      }

      // Stop once past latest absorption + past now + at least 60 min of buffer after hitting 0
      if (m >= latestAbsRelMin && m >= Math.ceil(nowRelMin) + 60 && bac <= 0) {
        // Add a 30-min zero tail for nice chart framing
        const tailEnd = Math.min(hardCapMin, m + 30);
        while (m < tailEnd) {
          m += 1;
          bacSeries.push(0);
        }
        break;
      }
    }

    function bacAtRelMin(relMin) {
      if (relMin <= 0) return 0;
      const idx = Math.floor(relMin);
      if (idx >= bacSeries.length - 1) return bacSeries[bacSeries.length - 1];
      const frac = relMin - idx;
      return bacSeries[idx] + (bacSeries[idx + 1] - bacSeries[idx]) * frac;
    }

    const currentBac = bacAtRelMin(nowRelMin);
    const peakTimeMs = peakBac > 0.0001 ? originMs + peakMin * MS_PER_MIN : null;

    // Scan forward from nowRelMin to find future peak, time to under 0.05%, and sober time
    let futurePeakBac = currentBac;
    let futurePeakRelMin = nowRelMin;
    const startScanIdx = Math.max(0, Math.floor(nowRelMin));

    for (let i = startScanIdx + 1; i < bacSeries.length; i++) {
      if (bacSeries[i] > futurePeakBac) {
        futurePeakBac = bacSeries[i];
        futurePeakRelMin = i;
      }
    }

    // Time to under 0.05%:
    // Relevant if currentBac >= 0.05 OR futurePeakBac >= 0.05 (will cross above 0.05% then come down)
    let timeToUnder05Ms = null;
    if (currentBac >= AU_LEGAL_LIMIT || futurePeakBac >= AU_LEGAL_LIMIT) {
      const searchStart = Math.max(startScanIdx, Math.floor(futurePeakRelMin));
      for (let i = searchStart; i < bacSeries.length - 1; i++) {
        const y0 = i === startScanIdx && nowRelMin > i ? currentBac : bacSeries[i];
        const x0 = i === startScanIdx && nowRelMin > i ? nowRelMin : i;
        const y1 = bacSeries[i + 1];
        if (y0 >= AU_LEGAL_LIMIT && y1 < AU_LEGAL_LIMIT) {
          const frac = (y0 - AU_LEGAL_LIMIT) / Math.max(1e-9, y0 - y1);
          const crossMin = x0 + frac * (i + 1 - x0);
          timeToUnder05Ms = originMs + crossMin * MS_PER_MIN;
          break;
        }
      }
    }

    // Est. Sober Time (reaches < 0.0005% so displayed 0.000%, or exact 0.000):
    let soberTimeMs = null;
    if (currentBac >= 0.0005 || futurePeakBac >= 0.0005) {
      const searchStart = Math.max(startScanIdx, Math.floor(futurePeakRelMin));
      for (let i = searchStart; i < bacSeries.length - 1; i++) {
        const y0 = i === startScanIdx && nowRelMin > i ? currentBac : bacSeries[i];
        const x0 = i === startScanIdx && nowRelMin > i ? nowRelMin : i;
        const y1 = bacSeries[i + 1];
        if (y0 > 0 && y1 <= 0) {
          const frac = y0 / Math.max(1e-9, y0 - y1);
          const zeroMin = x0 + frac * (i + 1 - x0);
          soberTimeMs = originMs + zeroMin * MS_PER_MIN;
          break;
        }
      }
      // If still non-zero at end of series, extrapolate linearly using elimination rate
      if (soberTimeMs === null && bacSeries[bacSeries.length - 1] > 0) {
        const lastMin = bacSeries.length - 1;
        const extraMin = bacSeries[lastMin] / elimPerMin;
        soberTimeMs = originMs + (lastMin + extraMin) * MS_PER_MIN;
      }
    }

    // Build chart points (downsample gracefully if series is very long, keeping full detail)
    const totalMins = bacSeries.length - 1;
    const step = totalMins > 600 ? 5 : totalMins > 240 ? 2 : 1;
    const points = [];
    for (let i = 0; i < bacSeries.length; i += step) {
      points.push({ t: originMs + i * MS_PER_MIN, bac: bacSeries[i] });
    }
    if (points[points.length - 1].t !== originMs + totalMins * MS_PER_MIN) {
      points.push({ t: originMs + totalMins * MS_PER_MIN, bac: bacSeries[totalMins] });
    }

    return {
      currentBac,
      peakBac,
      peakTimeMs,
      futurePeakBac,
      timeToUnder05Ms,
      soberTimeMs,
      totalStdDrinks,
      points,
    };
  }

  function getBacZone(bac) {
    const rounded = Math.round(Math.max(0, bac) * 1000) / 1000;
    if (rounded <= 0) {
      return {
        key: 'sober',
        label: 'Sober',
        detail: 'No alcohol estimated in system',
        color: '#22c55e',
        bgClass: 'zone-sober',
      };
    }
    if (bac < AU_LEGAL_LIMIT) {
      return {
        key: 'under',
        label: 'Under 0.05%',
        detail: 'Below AU full-licence limit (estimate)',
        color: '#38bdf8',
        bgClass: 'zone-under',
      };
    }
    if (bac < HIGH_RISK_LIMIT) {
      return {
        key: 'amber',
        label: 'Over 0.05% Limit',
        detail: 'Above AU 0.05% legal driving limit',
        color: '#f59e0b',
        bgClass: 'zone-amber',
      };
    }
    return {
      key: 'red',
      label: 'High BAC (0.08%+)',
      detail: 'Significant impairment — do not drive',
      color: '#ef4444',
      bgClass: 'zone-red',
    };
  }

  function toLocalDateKey(tsMs) {
    const d = new Date(tsMs);
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  }

  return {
    ETHANOL_DENSITY_G_PER_ML,
    AU_STD_DRINK_GRAMS,
    AU_LEGAL_LIMIT,
    HIGH_RISK_LIMIT,
    DEFAULT_PROFILE,
    DEFAULT_SAVED_DRINKS,
    getWidmarkR,
    calcEthanolGrams,
    calcStandardDrinks,
    normalizeIngredients,
    summarizeIngredients,
    calcDrinkEthanolGrams,
    calcDrinkStandardDrinks,
    cumulativeAbsorbedFraction,
    getEffectiveEndTime,
    simulate,
    getBacZone,
    toLocalDateKey,
  };
});
