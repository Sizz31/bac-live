/**
 * BAC Live — Application Controller
 * Mobile-first live BAC tracker, Widmark visualizer, drink logger, and daily history.
 */

(function () {
  'use strict';

  const {
    DEFAULT_PROFILE,
    DEFAULT_SAVED_DRINKS,
    AU_LEGAL_LIMIT,
    calcStandardDrinks,
    normalizeIngredients,
    summarizeIngredients,
    calcDrinkStandardDrinks,
    simulate,
    getBacZone,
    toLocalDateKey,
  } = window.BACEngine;

  const { loadAllState, saveFullState, generateId } = window.BACStorage;

  const MS_PER_MIN = 60_000;
  const LB_PER_KG = 2.2046226218;

  function defaultCocktailIngredients() {
    return [
      { label: 'Spirit', volumeMl: 30, abv: 40 },
      { label: 'Liqueur', volumeMl: 15, abv: 20 },
    ];
  }

  // Application state
  let state = {
    profile: Object.assign({}, DEFAULT_PROFILE),
    activeSessionId: '',
    savedDrinks: [],
    drinks: [],
    storageEngine: 'IndexedDB',
  };

  let ui = {
    activeTab: 'live', // 'live' | 'history'
    editingPresets: false,
    drinkMode: 'single', // 'single' | 'mix'
    mixIngredients: defaultCocktailIngredients(),
    presetMode: 'single', // 'single' | 'mix'
    presetIngredients: defaultCocktailIngredients(),
    startOffsetMode: '0', // '0' | '-15' | '-30' | '-60' | 'custom'
    finishMode: 'sipping', // 'sipping' | 'instant' | '20' | '40' | 'custom'
    finishModeManuallySet: false,
    profileDraftUnit: 'kg',
    lastUndoDrink: null,
    toastTimer: null,
  };

  let bacChart = null;
  let lastSim = null;
  let tickInterval = null;

  // DOM references cache
  const $ = (id) => document.getElementById(id);

  // =========================================================================
  // Formatting Helpers
  // =========================================================================

  function formatTime(tsMs, includeSeconds = false) {
    if (!Number.isFinite(tsMs)) return '--:--';
    const d = new Date(tsMs);
    return d.toLocaleTimeString('en-AU', {
      hour: 'numeric',
      minute: '2-digit',
      second: includeSeconds ? '2-digit' : undefined,
      hour12: true,
    });
  }

  function formatTimeInputValue(tsMs) {
    const d = new Date(tsMs);
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  }

  function formatDurationShort(ms) {
    const totalSec = Math.max(0, Math.round(ms / 1000));
    const totalMin = Math.ceil(totalSec / 60);
    if (totalMin < 1) return '<1m';
    const h = Math.floor(totalMin / 60);
    const m = totalMin % 60;
    if (h === 0) return `${m}m`;
    if (m === 0) return `${h}h`;
    return `${h}h ${m}m`;
  }

  function formatElapsedMmSs(ms) {
    const totalSec = Math.max(0, Math.floor(ms / 1000));
    const m = Math.floor(totalSec / 60);
    const s = totalSec % 60;
    return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }

  function formatBac(val) {
    const safe = Math.max(0, Number(val) || 0);
    return `${safe.toFixed(3)}%`;
  }

  function formatDateHeading(dateKey) {
    const todayKey = toLocalDateKey(Date.now());
    const yesterdayKey = toLocalDateKey(Date.now() - 86_400_000);
    const [y, m, d] = dateKey.split('-').map(Number);
    const dt = new Date(y, m - 1, d);
    const nice = dt.toLocaleDateString('en-AU', {
      weekday: 'short',
      day: 'numeric',
      month: 'short',
    });
    if (dateKey === todayKey) return `Today · ${nice}`;
    if (dateKey === yesterdayKey) return `Yesterday · ${nice}`;
    if (y !== new Date().getFullYear()) return `${nice} ${y}`;
    return nice;
  }

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  /**
   * Parse HH:MM wall-clock input into a timestamp near `referenceMs`.
   * Handles midnight wraparound intelligently (e.g., logging 11:45 PM at 12:15 AM).
   */
  function parseWallTimeNear(hhmm, referenceMs, allowFutureMinutes = 30) {
    if (!hhmm || !hhmm.includes(':')) return referenceMs;
    const [hh, mm] = hhmm.split(':').map(Number);
    if (!Number.isFinite(hh) || !Number.isFinite(mm)) return referenceMs;

    const ref = new Date(referenceMs);
    const candidate = new Date(
      ref.getFullYear(),
      ref.getMonth(),
      ref.getDate(),
      hh,
      mm,
      0,
      0
    ).getTime();

    const diffMin = (candidate - referenceMs) / MS_PER_MIN;
    if (diffMin > allowFutureMinutes) {
      // Likely yesterday evening when past midnight
      return candidate - 86_400_000;
    }
    if (diffMin < -18 * 60) {
      // Likely next day early morning relative to late evening reference
      return candidate + 86_400_000;
    }
    return candidate;
  }

  function parseEndTimeAfter(hhmm, startMs) {
    if (!hhmm || !hhmm.includes(':')) return startMs;
    const [hh, mm] = hhmm.split(':').map(Number);
    if (!Number.isFinite(hh) || !Number.isFinite(mm)) return startMs;

    const start = new Date(startMs);
    let candidate = new Date(
      start.getFullYear(),
      start.getMonth(),
      start.getDate(),
      hh,
      mm,
      0,
      0
    ).getTime();

    if (candidate < startMs) {
      // Crossed midnight (e.g. started 23:50, finished 00:15)
      const nextDay = candidate + 86_400_000;
      if (nextDay - startMs <= 12 * 3600_000) {
        candidate = nextDay;
      } else {
        candidate = startMs;
      }
    }
    return candidate;
  }

  function refreshIcons() {
    if (window.lucide && typeof window.lucide.createIcons === 'function') {
      window.lucide.createIcons();
    }
  }

  // =========================================================================
  // Toast Notifications (Polite Live Region)
  // =========================================================================

  function showToast(message, options = {}) {
    const region = $('toast-region');
    if (!region) return;
    if (ui.toastTimer) clearTimeout(ui.toastTimer);

    const undoHtml = options.undo
      ? `<button type="button" id="toast-undo-btn" class="ml-2 rounded-lg bg-sky-500/20 px-2.5 py-1 text-xs font-semibold text-sky-300 hover:bg-sky-500/30">Undo</button>`
      : '';

    region.innerHTML = `
      <div class="pointer-events-auto flex items-center gap-2 rounded-xl border border-white/15 bg-slate-900/95 px-4 py-2.5 text-xs font-medium text-slate-100 shadow-xl backdrop-blur-md">
        <span>${escapeHtml(message)}</span>
        ${undoHtml}
      </div>
    `;

    if (options.undo) {
      const undoBtn = $('toast-undo-btn');
      if (undoBtn) {
        undoBtn.addEventListener('click', () => {
          options.undo();
          region.innerHTML = '';
        });
      }
    }

    ui.toastTimer = setTimeout(() => {
      region.innerHTML = '';
    }, options.duration || 3600);
  }

  // =========================================================================
  // State Persistence & Session Helpers
  // =========================================================================

  async function persistState() {
    state.drinks.sort((a, b) => a.startTime - b.startTime);
    const engine = await saveFullState(state);
    state.storageEngine = engine;
    const statusEl = $('storage-engine-status');
    if (statusEl) {
      statusEl.textContent = `Saved locally in browser ${engine} (with fallback mirror)`;
    }
  }

  function getSessionDrinks() {
    return state.drinks.filter((d) => d.sessionId === state.activeSessionId);
  }

  function getActiveSippingDrink() {
    const sessionDrinks = getSessionDrinks();
    for (let i = sessionDrinks.length - 1; i >= 0; i--) {
      if (sessionDrinks[i].isSipping) return sessionDrinks[i];
    }
    return null;
  }

  /**
   * Auto-finish any active sipping drink whose elapsed time >= defaultSipMinutes.
   * Returns true if a drink was auto-finished.
   */
  function enforceSipPaceAutoFinish(nowMs) {
    const paceMs = Math.max(5, Number(state.profile.defaultSipMinutes) || 25) * MS_PER_MIN;
    let changed = false;
    let finishedName = '';

    for (const drink of state.drinks) {
      if (drink.isSipping) {
        const autoEnd = drink.startTime + paceMs;
        if (nowMs >= autoEnd) {
          drink.isSipping = false;
          drink.endTime = autoEnd;
          changed = true;
          finishedName = drink.name;
        }
      }
    }

    if (changed) {
      persistState();
      renderSessionLog();
      if (ui.activeTab === 'history') renderHistoryTab();
      showToast(`Auto-finished ${finishedName} (${state.profile.defaultSipMinutes}m sip pace)`);
    }
    return changed;
  }

  /**
   * Finish any currently sipping drink at `finishMs` (used when starting a new drink
   * or tapping "Finished Drink").
   */
  function finishActiveDrink(finishMs, silent = false) {
    const active = getActiveSippingDrink();
    if (!active) return null;
    const end = Math.max(active.startTime, finishMs);
    active.isSipping = false;
    active.endTime = end;
    if (!silent) {
      persistState();
      renderSessionLog();
      if (ui.activeTab === 'history') renderHistoryTab();
      updateLiveView(Date.now());
      showToast(`Finished ${active.name}`);
    }
    return active;
  }

  function isMixDrink(drink) {
    return Boolean(drink && Array.isArray(drink.ingredients) && drink.ingredients.length > 0);
  }

  function formatDrinkBreakdown(drink) {
    if (!isMixDrink(drink)) {
      return `${drink.volumeMl} mL · ${drink.abv}%`;
    }
    return drink.ingredients
      .map((ing) => {
        const lbl = ing.label ? `${ing.label} ` : '';
        return `${lbl}${ing.volumeMl}mL ${ing.abv}%`;
      })
      .join(' + ');
  }

  function formatDrinkCompactMeta(drink) {
    if (!isMixDrink(drink)) {
      return `${drink.volumeMl}mL · ${drink.abv}%`;
    }
    const n = drink.ingredients.length;
    return `${n}x · ${drink.volumeMl}mL`;
  }

  function renderIngredientRowsHtml(list, scope) {
    const canRemove = list.length > 1;
    return list
      .map((ing, idx) => {
        const safeLabel = escapeHtml(ing.label || '');
        return `
          <div class="rounded-xl border border-white/[0.07] bg-[#0c121d] p-2.5" data-ing-row="${idx}">
            <div class="flex items-center gap-1.5">
              <input
                type="text"
                maxlength="32"
                value="${safeLabel}"
                placeholder="Alcohol ${idx + 1} (e.g. Gin, Cointreau)"
                data-scope="${scope}"
                data-ing-idx="${idx}"
                data-ing-field="label"
                aria-label="Alcohol ${idx + 1} name"
                class="dark-input-compact min-w-0 flex-1 rounded-lg px-2.5 text-xs placeholder:text-slate-500"
              >
              ${
                canRemove
                  ? `<button
                      type="button"
                      data-action="remove-ingredient"
                      data-scope="${scope}"
                      data-ing-idx="${idx}"
                      class="flex h-[34px] w-[34px] shrink-0 items-center justify-center rounded-lg border border-white/10 text-slate-400 hover:bg-red-500/20 hover:text-red-300 transition"
                      aria-label="Remove alcohol ${idx + 1}"
                    >
                      <i data-lucide="x" class="h-3.5 w-3.5" aria-hidden="true"></i>
                    </button>`
                  : ''
              }
            </div>
            <div class="mt-2 grid grid-cols-2 gap-2">
              <div class="relative">
                <input
                  type="number"
                  inputmode="decimal"
                  min="1"
                  max="2000"
                  step="any"
                  value="${ing.volumeMl}"
                  data-scope="${scope}"
                  data-ing-idx="${idx}"
                  data-ing-field="volumeMl"
                  aria-label="Alcohol ${idx + 1} volume in millilitres"
                  class="dark-input-compact font-mono-num w-full rounded-lg pl-2.5 pr-9 text-xs font-medium"
                >
                <span class="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 text-[11px] text-slate-400">mL</span>
              </div>
              <div class="relative">
                <input
                  type="number"
                  inputmode="decimal"
                  min="0.1"
                  max="96"
                  step="any"
                  value="${ing.abv}"
                  data-scope="${scope}"
                  data-ing-idx="${idx}"
                  data-ing-field="abv"
                  aria-label="Alcohol ${idx + 1} ABV percentage"
                  class="dark-input-compact font-mono-num w-full rounded-lg pl-2.5 pr-11 text-xs font-medium"
                >
                <span class="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 text-[11px] text-slate-400">% ABV</span>
              </div>
            </div>
          </div>
        `;
      })
      .join('');
  }

  /**
   * Log a new drink. Automatically finishes an active sipping drink when logging
   * a current drink (or starting a new sipping drink).
   */
  function logDrink({ name, volumeMl, abv, ingredients, startTime, endTime, isSipping, saveAsPreset }) {
    const now = Date.now();
    const cleanIngredients = normalizeIngredients(ingredients);
    const hasMix = cleanIngredients.length > 0;

    let cleanVol;
    let cleanAbv;
    if (hasMix) {
      const summary = summarizeIngredients(cleanIngredients);
      cleanVol = summary.totalVolumeMl;
      cleanAbv = summary.effectiveAbv;
    } else {
      cleanVol = Math.max(5, Math.round(Number(volumeMl) * 10) / 10);
      cleanAbv = Math.max(0.1, Math.min(96, Math.round(Number(abv) * 10) / 10));
    }

    const defaultName = hasMix
      ? cleanIngredients.length > 1
        ? `Cocktail (${cleanIngredients.length} alcohols)`
        : cleanIngredients[0].label || `${cleanVol} mL · ${cleanAbv}%`
      : `${cleanVol} mL · ${cleanAbv}%`;

    const cleanName = (name || '').trim() || defaultName;
    const start = Number.isFinite(startTime) ? startTime : now;

    // Auto-finish existing active drink if starting a new sipping drink or logging a new current drink
    const active = getActiveSippingDrink();
    if (active && (isSipping || start >= active.startTime)) {
      active.isSipping = false;
      active.endTime = Math.max(active.startTime, Math.min(now, start));
    }

    const drink = {
      id: generateId('drk'),
      name: cleanName,
      volumeMl: cleanVol,
      abv: cleanAbv,
      startTime: start,
      endTime: isSipping ? null : Math.max(start, Number.isFinite(endTime) ? endTime : start),
      isSipping: Boolean(isSipping),
      sessionId: state.activeSessionId,
      dateKey: toLocalDateKey(start),
    };
    if (hasMix) {
      drink.ingredients = cleanIngredients;
    }

    state.drinks.push(drink);

    if (saveAsPreset) {
      const sig = hasMix ? JSON.stringify(cleanIngredients) : '';
      const exists = state.savedDrinks.some((p) => {
        const pSig = isMixDrink(p) ? JSON.stringify(normalizeIngredients(p.ingredients)) : '';
        return (
          p.name.toLowerCase() === cleanName.toLowerCase() &&
          Number(p.volumeMl) === cleanVol &&
          Number(p.abv) === cleanAbv &&
          pSig === sig
        );
      });
      if (!exists) {
        const newPreset = {
          id: generateId('preset'),
          name: cleanName,
          volumeMl: cleanVol,
          abv: cleanAbv,
        };
        if (hasMix) newPreset.ingredients = cleanIngredients;
        state.savedDrinks.push(newPreset);
        renderSavedDrinks();
      }
    }

    persistState();
    renderSessionLog();
    if (ui.activeTab === 'history') renderHistoryTab();
    updateLiveView(Date.now());

    const std = calcDrinkStandardDrinks(drink).toFixed(2);
    if (drink.isSipping) {
      showToast(`Started ${cleanName} (${std} std)`);
    } else {
      showToast(`Logged ${cleanName} (${std} std)`);
    }
  }

  function quickAddSavedDrink(preset) {
    const now = Date.now();
    // Multi-alcohol cocktails default to sipping even if pure spirit volume <= 60 mL
    const isShot = !isMixDrink(preset) && Number(preset.volumeMl) <= 60;
    logDrink({
      name: preset.name,
      volumeMl: preset.volumeMl,
      abv: preset.abv,
      ingredients: isMixDrink(preset) ? preset.ingredients : null,
      startTime: now,
      endTime: isShot ? now : null,
      isSipping: !isShot,
      saveAsPreset: false,
    });
  }

  // =========================================================================
  // SVG Radial Gauge Rendering
  // =========================================================================

  const GAUGE_CX = 130;
  const GAUGE_CY = 130;
  const GAUGE_R = 100;
  const GAUGE_START_DEG = 135;
  const GAUGE_SWEEP_DEG = 270;
  const GAUGE_ARC_LEN = 2 * Math.PI * GAUGE_R * (GAUGE_SWEEP_DEG / 360);

  function polarToCartesian(cx, cy, r, angleDeg) {
    const rad = (angleDeg * Math.PI) / 180;
    return {
      x: cx + r * Math.cos(rad),
      y: cy + r * Math.sin(rad),
    };
  }

  function describeArc(cx, cy, r, startDeg, sweepDeg) {
    const start = polarToCartesian(cx, cy, r, startDeg);
    const end = polarToCartesian(cx, cy, r, startDeg + sweepDeg);
    const largeArcFlag = sweepDeg > 180 ? 1 : 0;
    return `M ${start.x.toFixed(2)} ${start.y.toFixed(2)} A ${r} ${r} 0 ${largeArcFlag} 1 ${end.x.toFixed(2)} ${end.y.toFixed(2)}`;
  }

  function initGaugeGeometry() {
    const d = describeArc(GAUGE_CX, GAUGE_CY, GAUGE_R, GAUGE_START_DEG, GAUGE_SWEEP_DEG);
    const track = $('gauge-track');
    const prog = $('gauge-progress');
    if (track) track.setAttribute('d', d);
    if (prog) {
      prog.setAttribute('d', d);
      prog.setAttribute('stroke-dasharray', GAUGE_ARC_LEN.toFixed(2));
      prog.setAttribute('stroke-dashoffset', GAUGE_ARC_LEN.toFixed(2));
    }
  }

  function updateGauge(currentBac, peakBac) {
    const maxScale = Math.max(0.15, Math.ceil((Math.max(currentBac, peakBac) + 0.01) / 0.05) * 0.05);
    const ratio = Math.max(0, Math.min(1, currentBac / maxScale));
    const offset = GAUGE_ARC_LEN * (1 - ratio);
    const zone = getBacZone(currentBac);

    const prog = $('gauge-progress');
    if (prog) {
      prog.setAttribute('stroke-dashoffset', offset.toFixed(2));
      prog.setAttribute('stroke', zone.color);
    }

    // Position the 0.05% Australian legal limit marker on the arc
    const limitRatio = Math.min(1, AU_LEGAL_LIMIT / maxScale);
    const limitAngle = GAUGE_START_DEG + limitRatio * GAUGE_SWEEP_DEG;
    const pInner = polarToCartesian(GAUGE_CX, GAUGE_CY, GAUGE_R - 13, limitAngle);
    const pOuter = polarToCartesian(GAUGE_CX, GAUGE_CY, GAUGE_R + 13, limitAngle);
    const pCenter = polarToCartesian(GAUGE_CX, GAUGE_CY, GAUGE_R, limitAngle);
    const pLabel = polarToCartesian(GAUGE_CX, GAUGE_CY, GAUGE_R + 27, limitAngle);

    const tick = $('gauge-limit-tick');
    const dot = $('gauge-limit-dot');
    const label = $('gauge-limit-label');
    const maxLabel = $('gauge-max-label');

    if (tick) {
      tick.setAttribute('x1', pInner.x.toFixed(1));
      tick.setAttribute('y1', pInner.y.toFixed(1));
      tick.setAttribute('x2', pOuter.x.toFixed(1));
      tick.setAttribute('y2', pOuter.y.toFixed(1));
    }
    if (dot) {
      dot.setAttribute('cx', pCenter.x.toFixed(1));
      dot.setAttribute('cy', pCenter.y.toFixed(1));
    }
    if (label) {
      label.setAttribute('x', pLabel.x.toFixed(1));
      label.setAttribute('y', (pLabel.y + 4).toFixed(1));
    }
    if (maxLabel) {
      maxLabel.textContent = `${maxScale.toFixed(2)}%`;
    }

    // Update center text and zone styling
    const valEl = $('bac-value-display');
    const zoneLabelEl = $('bac-zone-label');
    const zoneDetailEl = $('bac-zone-detail');
    const dotEl = $('live-clock-dot');
    const svgEl = $('bac-gauge-svg');

    const bacStr = formatBac(currentBac);
    if (valEl) {
      valEl.textContent = bacStr;
      valEl.style.color = zone.color;
    }
    if (zoneLabelEl) {
      zoneLabelEl.textContent = zone.label;
      const badgeStyles = {
        sober: 'bg-emerald-500/15 text-emerald-300',
        under: 'bg-sky-500/15 text-sky-300',
        amber: 'bg-amber-500/15 text-amber-300',
        red: 'bg-red-500/15 text-red-300',
      };
      zoneLabelEl.className = `mt-2 rounded-full px-3 py-0.5 text-xs font-semibold ${badgeStyles[zone.key]}`;
    }
    if (zoneDetailEl) {
      zoneDetailEl.textContent = `${zone.detail} · AU limit 0.050%`;
    }
    if (dotEl) {
      dotEl.style.backgroundColor = zone.color;
    }
    if (svgEl) {
      svgEl.setAttribute(
        'aria-label',
        `Estimated Blood Alcohol Concentration ${bacStr}, ${zone.label}`
      );
    }
  }

  // =========================================================================
  // Chart.js Live BAC Curve
  // =========================================================================

  let chartNowMs = Date.now();
  let chartCurrentBac = 0;

  const bacReferencePlugin = {
    id: 'bacReferencePlugin',
    afterDatasetsDraw(chart) {
      const { ctx, chartArea, scales } = chart;
      if (!chartArea || !scales.x || !scales.y) return;

      const { left, right, top, bottom } = chartArea;

      ctx.save();

      // 1. Subtle warning zone shading above 0.05%
      const yLimit = scales.y.getPixelForValue(AU_LEGAL_LIMIT);
      if (yLimit >= top && yLimit <= bottom) {
        ctx.fillStyle = 'rgba(245, 158, 11, 0.06)';
        ctx.fillRect(left, top, right - left, Math.max(0, yLimit - top));

        // Dashed 0.05% limit line
        ctx.beginPath();
        ctx.setLineDash([6, 4]);
        ctx.lineWidth = 1.5;
        ctx.strokeStyle = 'rgba(245, 158, 11, 0.85)';
        ctx.moveTo(left, yLimit);
        ctx.lineTo(right, yLimit);
        ctx.stroke();
        ctx.setLineDash([]);

        // Label pill on right
        const txt = '0.05% AU';
        ctx.font = '600 10px "JetBrains Mono", monospace';
        const tw = ctx.measureText(txt).width;
        const padX = 5;
        const boxW = tw + padX * 2;
        const boxH = 16;
        const boxX = right - boxW - 4;
        const boxY = Math.max(top + 2, yLimit - boxH - 4);

        ctx.fillStyle = 'rgba(15, 23, 42, 0.9)';
        ctx.beginPath();
        ctx.roundRect(boxX, boxY, boxW, boxH, 4);
        ctx.fill();
        ctx.strokeStyle = 'rgba(245, 158, 11, 0.5)';
        ctx.lineWidth = 1;
        ctx.stroke();

        ctx.fillStyle = '#fbbf24';
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.fillText(txt, boxX + padX, boxY + boxH / 2 + 0.5);
      }

      // 2. Vertical "Now" line + live dot marker
      const xNow = scales.x.getPixelForValue(chartNowMs);
      const yNow = scales.y.getPixelForValue(chartCurrentBac);

      if (xNow >= left && xNow <= right) {
        const zone = getBacZone(chartCurrentBac);

        ctx.beginPath();
        ctx.setLineDash([3, 3]);
        ctx.lineWidth = 1.25;
        ctx.strokeStyle = 'rgba(148, 163, 184, 0.65)';
        ctx.moveTo(xNow, top + 18);
        ctx.lineTo(xNow, bottom);
        ctx.stroke();
        ctx.setLineDash([]);

        // "Now" pill at top
        const nowTxt = 'Now';
        ctx.font = '600 10px Inter, system-ui, sans-serif';
        const nw = ctx.measureText(nowTxt).width;
        const nBoxW = nw + 10;
        const nBoxH = 16;
        const nBoxX = Math.max(left, Math.min(right - nBoxW, xNow - nBoxW / 2));
        const nBoxY = top + 1;

        ctx.fillStyle = 'rgba(56, 189, 248, 0.2)';
        ctx.beginPath();
        ctx.roundRect(nBoxX, nBoxY, nBoxW, nBoxH, 4);
        ctx.fill();
        ctx.strokeStyle = 'rgba(56, 189, 248, 0.6)';
        ctx.lineWidth = 1;
        ctx.stroke();

        ctx.fillStyle = '#e0f2fe';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(nowTxt, nBoxX + nBoxW / 2, nBoxY + nBoxH / 2 + 0.5);

        // Live dot on curve
        if (yNow >= top && yNow <= bottom) {
          ctx.beginPath();
          ctx.arc(xNow, yNow, 8, 0, Math.PI * 2);
          ctx.fillStyle = `${zone.color}33`;
          ctx.fill();

          ctx.beginPath();
          ctx.arc(xNow, yNow, 4.5, 0, Math.PI * 2);
          ctx.fillStyle = zone.color;
          ctx.fill();
          ctx.lineWidth = 2;
          ctx.strokeStyle = '#090d14';
          ctx.stroke();
        }
      }

      ctx.restore();
    },
  };

  function initChart() {
    const canvas = $('bac-chart');
    if (!canvas || typeof window.Chart === 'undefined') return;

    const ctx = canvas.getContext('2d');
    bacChart = new window.Chart(ctx, {
      type: 'line',
      data: {
        datasets: [
          {
            label: 'Estimated BAC',
            data: [],
            parsing: false,
            borderWidth: 2.5,
            pointRadius: 0,
            pointHoverRadius: 4,
            tension: 0.25,
            fill: true,
            backgroundColor: (context) => {
              const chart = context.chart;
              const { ctx: c, chartArea } = chart;
              if (!chartArea) return 'rgba(56, 189, 248, 0.14)';
              const grad = c.createLinearGradient(0, chartArea.top, 0, chartArea.bottom);
              grad.addColorStop(0, 'rgba(56, 189, 248, 0.25)');
              grad.addColorStop(1, 'rgba(56, 189, 248, 0.01)');
              return grad;
            },
            segment: {
              borderColor: (segCtx) => {
                const y = Math.max(segCtx.p0.parsed.y, segCtx.p1.parsed.y);
                if (y >= 0.08) return '#ef4444';
                if (y >= 0.05) return '#f59e0b';
                if (y > 0.0004) return '#38bdf8';
                return '#22c55e';
              },
            },
          },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        animation: false,
        interaction: {
          mode: 'nearest',
          axis: 'x',
          intersect: false,
        },
        plugins: {
          legend: { display: false },
          tooltip: {
            backgroundColor: '#0f172a',
            borderColor: 'rgba(255,255,255,0.14)',
            borderWidth: 1,
            titleColor: '#94a3b8',
            bodyColor: '#f8fafc',
            titleFont: { family: 'Inter, sans-serif', size: 11 },
            bodyFont: { family: 'JetBrains Mono, monospace', size: 12, weight: '600' },
            padding: 10,
            displayColors: false,
            callbacks: {
              title: (items) => {
                if (!items.length) return '';
                return formatTime(items[0].parsed.x);
              },
              label: (item) => `Est. BAC: ${formatBac(item.parsed.y)}`,
            },
          },
        },
        scales: {
          x: {
            type: 'linear',
            grid: {
              color: 'rgba(148, 163, 184, 0.08)',
              drawTicks: false,
            },
            border: { display: false },
            ticks: {
              color: '#64748b',
              font: { family: 'JetBrains Mono, monospace', size: 10 },
              maxTicksLimit: 5,
              padding: 6,
              callback: (val) => {
                const d = new Date(val);
                return d.toLocaleTimeString('en-AU', {
                  hour: 'numeric',
                  minute: '2-digit',
                  hour12: true,
                });
              },
            },
          },
          y: {
            min: 0,
            suggestedMax: 0.08,
            grid: {
              color: 'rgba(148, 163, 184, 0.08)',
              drawTicks: false,
            },
            border: { display: false },
            ticks: {
              color: '#64748b',
              font: { family: 'JetBrains Mono, monospace', size: 10 },
              padding: 6,
              maxTicksLimit: 5,
              callback: (val) => `${Number(val).toFixed(2)}%`,
            },
          },
        },
      },
      plugins: [bacReferencePlugin],
    });
  }

  function updateChart(sim, nowMs) {
    if (!bacChart) {
      initChart();
      if (!bacChart) return;
    }
    chartNowMs = nowMs;
    chartCurrentBac = sim.currentBac;

    const pts = sim.points.map((p) => ({ x: p.t, y: p.bac }));
    const yMax = Math.max(0.08, Math.ceil((sim.peakBac + 0.015) / 0.02) * 0.02);

    bacChart.data.datasets[0].data = pts;
    bacChart.options.scales.x.min = pts[0]?.t;
    bacChart.options.scales.x.max = pts[pts.length - 1]?.t;
    bacChart.options.scales.y.max = yMax;
    bacChart.update('none');
  }

  // =========================================================================
  // Live Hero, Active Banner & Stat Tiles Update (runs every second)
  // =========================================================================

  function updateActiveDrinkBanner(nowMs) {
    const banner = $('active-drink-banner');
    const active = getActiveSippingDrink();
    if (!banner) return;

    if (!active) {
      banner.hidden = true;
      return;
    }

    banner.hidden = false;
    const paceMin = Math.max(5, Number(state.profile.defaultSipMinutes) || 25);
    const paceMs = paceMin * MS_PER_MIN;
    const elapsedMs = Math.max(0, nowMs - active.startTime);
    const pct = Math.min(100, (elapsedMs / paceMs) * 100);
    const std = calcDrinkStandardDrinks(active).toFixed(1);

    $('active-drink-title').textContent = active.name;
    $('active-drink-meta').textContent = `${formatDrinkBreakdown(active)} · ${std} std`;
    $('active-drink-elapsed').textContent = formatElapsedMmSs(elapsedMs);
    $('active-drink-pace').textContent = `${String(paceMin).padStart(2, '0')}:00`;
    $('active-drink-progress').value = pct;
  }

  function updateLiveView(nowMs) {
    enforceSipPaceAutoFinish(nowMs);

    const sessionDrinks = getSessionDrinks();
    const sim = simulate(sessionDrinks, state.profile, nowMs);
    lastSim = sim;

    // Live clock
    const clockEl = $('live-clock-text');
    if (clockEl) clockEl.textContent = formatTime(nowMs, true);

    // Active drink banner
    updateActiveDrinkBanner(nowMs);

    // Gauge
    updateGauge(sim.currentBac, sim.peakBac);

    // Tile 1: Est. Peak BAC & time
    const peakEl = $('stat-peak-bac');
    const peakTimeEl = $('stat-peak-time');
    if (peakEl && peakTimeEl) {
      peakEl.textContent = formatBac(sim.peakBac);
      const peakZone = getBacZone(sim.peakBac);
      peakEl.style.color = sim.peakBac > 0.0004 ? peakZone.color : '#f1f5f9';
      if (!sim.peakTimeMs) {
        peakTimeEl.textContent = 'No drinks logged';
      } else if (Math.abs(sim.peakTimeMs - nowMs) < 90_000) {
        peakTimeEl.textContent = `Peaking now (${formatTime(sim.peakTimeMs)})`;
      } else if (sim.peakTimeMs > nowMs) {
        peakTimeEl.textContent = `Est. at ${formatTime(sim.peakTimeMs)}`;
      } else {
        peakTimeEl.textContent = `Passed at ${formatTime(sim.peakTimeMs)}`;
      }
    }

    // Tile 2: Est. Time to Under 0.05%
    const u05DurEl = $('stat-under05-duration');
    const u05TimeEl = $('stat-under05-time');
    if (u05DurEl && u05TimeEl) {
      if (sim.timeToUnder05Ms && sim.timeToUnder05Ms > nowMs) {
        u05DurEl.textContent = formatDurationShort(sim.timeToUnder05Ms - nowMs);
        u05DurEl.className = 'mt-1 font-mono-num text-lg font-semibold text-amber-400';
        u05TimeEl.textContent = `Under at ${formatTime(sim.timeToUnder05Ms)}`;
      } else {
        u05DurEl.textContent = 'Now';
        u05DurEl.className = 'mt-1 font-mono-num text-lg font-semibold text-emerald-400';
        u05TimeEl.textContent =
          sim.currentBac >= 0.0005 ? 'Staying under 0.05%' : 'Below AU limit';
      }
    }

    // Tile 3: Est. Sober Time (0.000%)
    const soberDurEl = $('stat-sober-duration');
    const soberTimeEl = $('stat-sober-time');
    if (soberDurEl && soberTimeEl) {
      if (sim.soberTimeMs && sim.soberTimeMs > nowMs) {
        soberDurEl.textContent = formatDurationShort(sim.soberTimeMs - nowMs);
        soberDurEl.className = 'mt-1 font-mono-num text-lg font-semibold text-sky-300';
        soberTimeEl.textContent = `Sober at ${formatTime(sim.soberTimeMs)}`;
      } else {
        soberDurEl.textContent = 'Now';
        soberDurEl.className = 'mt-1 font-mono-num text-lg font-semibold text-emerald-400';
        soberTimeEl.textContent = 'At 0.000%';
      }
    }

    // Tile 4: Total Australian Standard Drinks
    const stdEl = $('stat-std-drinks');
    const countEl = $('stat-drink-count');
    if (stdEl && countEl) {
      stdEl.textContent = `${sim.totalStdDrinks.toFixed(1)} std`;
      const n = sessionDrinks.length;
      countEl.textContent = `${n} ${n === 1 ? 'drink' : 'drinks'} · 10g = 1 std`;
    }

    // Chart
    updateChart(sim, nowMs);
  }

  // =========================================================================
  // Header Profile Summary
  // =========================================================================

  function renderProfileSummary() {
    const p = state.profile;
    const displayWeight =
      p.weightUnit === 'lb'
        ? `${Math.round(p.weightKg * LB_PER_KG)} lb`
        : `${Math.round(p.weightKg * 10) / 10} kg`;
    const sexLabel = p.sex === 'female' ? 'Female' : 'Male';
    const elimStr = `${Number(p.eliminationRate).toFixed(3)}%/h`;
    const el = $('header-profile-summary');
    if (el) el.textContent = `${displayWeight} · ${sexLabel} · ${elimStr}`;
  }

  // =========================================================================
  // Saved Drinks Quick-Add Grid
  // =========================================================================

  function renderSavedDrinks() {
    const grid = $('saved-drinks-grid');
    const footer = $('edit-presets-footer');
    const editBtn = $('toggle-edit-presets-btn');
    if (!grid) return;

    if (footer) footer.hidden = !ui.editingPresets;
    if (editBtn) {
      editBtn.setAttribute('aria-pressed', String(ui.editingPresets));
      editBtn.innerHTML = ui.editingPresets
        ? `<i data-lucide="check" class="h-3.5 w-3.5 text-sky-400" aria-hidden="true"></i><span>Done</span>`
        : `<i data-lucide="pencil" class="h-3.5 w-3.5" aria-hidden="true"></i><span>Edit</span>`;
    }

    if (state.savedDrinks.length === 0) {
      grid.innerHTML = `
        <div class="col-span-2 rounded-xl border border-dashed border-white/10 p-4 text-center text-xs text-slate-400">
          No saved drinks. Tap "New" or restore AU defaults.
        </div>
      `;
      refreshIcons();
      return;
    }

    grid.innerHTML = state.savedDrinks
      .map((preset) => {
        const std = calcDrinkStandardDrinks(preset).toFixed(1);
        const mix = isMixDrink(preset);
        const isShot = !mix && Number(preset.volumeMl) <= 60;
        const badgeText = mix ? 'Mix' : isShot ? 'Instant' : 'Sip';
        const badgeClass = mix
          ? 'bg-emerald-500/15 text-emerald-300'
          : isShot
            ? 'bg-amber-500/15 text-amber-300'
            : 'bg-sky-500/15 text-sky-300';

        if (ui.editingPresets) {
          return `
            <div class="preset-card flex flex-col justify-between rounded-xl p-3">
              <div>
                <div class="truncate text-sm font-semibold text-slate-100">${escapeHtml(preset.name)}</div>
                <div class="mt-0.5 font-mono-num text-[11px] text-slate-400">${escapeHtml(formatDrinkCompactMeta(preset))}</div>
              </div>
              <div class="mt-2.5 flex items-center gap-1.5">
                <button
                  type="button"
                  data-action="edit-preset"
                  data-id="${escapeHtml(preset.id)}"
                  class="flex-1 rounded-lg bg-slate-800 px-2 py-1.5 text-xs font-medium text-sky-300 hover:bg-slate-700"
                  aria-label="Edit ${escapeHtml(preset.name)}"
                >Edit</button>
                <button
                  type="button"
                  data-action="delete-preset"
                  data-id="${escapeHtml(preset.id)}"
                  class="rounded-lg bg-red-500/15 px-2.5 py-1.5 text-xs font-medium text-red-300 hover:bg-red-500/25"
                  aria-label="Delete ${escapeHtml(preset.name)}"
                >
                  <i data-lucide="trash-2" class="h-3.5 w-3.5" aria-hidden="true"></i>
                </button>
              </div>
            </div>
          `;
        }

        return `
          <button
            type="button"
            data-action="quick-add"
            data-id="${escapeHtml(preset.id)}"
            class="preset-card touch-target flex flex-col items-start justify-between rounded-xl p-2.5 text-left"
          >
            <div class="flex w-full items-center justify-between gap-1">
              <span class="truncate text-[13px] font-semibold text-slate-100">${escapeHtml(preset.name)}</span>
              <span class="shrink-0 rounded-md ${badgeClass} px-1.5 py-0.5 text-[10px] font-semibold">
                ${badgeText}
              </span>
            </div>
            <div class="mt-2 flex w-full items-baseline justify-between gap-1.5">
              <span class="font-mono-num min-w-0 truncate text-[11px] text-slate-400">${escapeHtml(formatDrinkCompactMeta(preset))}</span>
              <span class="font-mono-num shrink-0 whitespace-nowrap text-[11px] font-semibold text-slate-200">${std} std</span>
            </div>
          </button>
        `;
      })
      .join('');

    refreshIcons();
  }

  // =========================================================================
  // Add a Drink Form Helpers (Single Pour + Cocktail / Mix)
  // =========================================================================

  function renderMixIngredients() {
    const listEl = $('cocktail-ingredients-list');
    if (!listEl) return;
    listEl.innerHTML = renderIngredientRowsHtml(ui.mixIngredients, 'add');
    refreshIcons();
    syncAddFormPreview();
  }

  function setDrinkMode(mode) {
    ui.drinkMode = mode === 'mix' ? 'mix' : 'single';
    const isMix = ui.drinkMode === 'mix';

    const singleBtn = $('drink-mode-single');
    const mixBtn = $('drink-mode-mix');
    if (singleBtn && mixBtn) {
      singleBtn.setAttribute('aria-pressed', String(!isMix));
      mixBtn.setAttribute('aria-pressed', String(isMix));
      singleBtn.className = `rounded-lg px-3 py-2 text-xs font-semibold transition ${
        !isMix ? 'bg-sky-500/20 text-sky-200' : 'text-slate-400 hover:text-slate-200'
      }`;
      mixBtn.className = `rounded-lg px-3 py-2 text-xs font-semibold transition ${
        isMix ? 'bg-sky-500/20 text-sky-200' : 'text-slate-400 hover:text-slate-200'
      }`;
    }

    const singleFields = $('single-pour-fields');
    const mixFields = $('cocktail-mix-fields');
    if (singleFields) singleFields.hidden = isMix;
    if (mixFields) mixFields.hidden = !isMix;

    // Keep native required validation aligned with visible mode
    const volIn = $('drink-volume-input');
    const abvIn = $('drink-abv-input');
    if (volIn) volIn.required = !isMix;
    if (abvIn) abvIn.required = !isMix;

    if (isMix) {
      if (!ui.finishModeManuallySet) {
        setFinishMode('sipping', false);
      }
      renderMixIngredients();
    } else {
      syncAddFormPreview();
    }
  }

  function syncAddFormPreview() {
    const preview = $('form-std-preview');

    if (ui.drinkMode === 'mix') {
      const summary = summarizeIngredients(ui.mixIngredients);
      if (preview) preview.textContent = `${summary.stdDrinks.toFixed(2)} AU std`;
      const mixSummary = $('cocktail-total-summary');
      if (mixSummary) {
        mixSummary.textContent = `${summary.totalVolumeMl} mL · ${summary.effectiveAbv}% eff.`;
      }
    } else {
      const vol = Number($('drink-volume-input')?.value) || 0;
      const abv = Number($('drink-abv-input')?.value) || 0;
      const std = calcStandardDrinks(vol, abv);
      if (preview) preview.textContent = `${std.toFixed(2)} AU std`;

      // Sync active quick size chip
      document.querySelectorAll('.size-chip').forEach((btn) => {
        btn.setAttribute('aria-pressed', String(Number(btn.dataset.ml) === vol));
      });
    }

    // Update submit button label
    const label = $('add-drink-submit-label');
    if (label) {
      label.textContent = ui.finishMode === 'sipping' ? 'Start Drinking' : 'Log Drink';
    }
  }

  function syncStartTimeInputFromOffset() {
    if (ui.startOffsetMode === 'custom') return;
    const offsetMin = Number(ui.startOffsetMode) || 0;
    const ts = Date.now() + offsetMin * MS_PER_MIN;
    const input = $('drink-start-time-input');
    if (input) input.value = formatTimeInputValue(ts);
  }

  function setFinishMode(mode, manual = true) {
    ui.finishMode = mode;
    if (manual) ui.finishModeManuallySet = true;
    document.querySelectorAll('.finish-chip').forEach((btn) => {
      btn.setAttribute('aria-pressed', String(btn.dataset.mode === mode));
    });
    const wrap = $('custom-end-time-wrap');
    if (wrap) {
      wrap.hidden = mode !== 'custom';
      if (mode === 'custom' && !$('drink-end-time-input').value) {
        $('drink-end-time-input').value = formatTimeInputValue(Date.now());
      }
    }
    syncAddFormPreview();
  }

  function setStartOffsetMode(offsetStr) {
    ui.startOffsetMode = offsetStr;
    document.querySelectorAll('.start-chip').forEach((btn) => {
      btn.setAttribute('aria-pressed', String(btn.dataset.offset === offsetStr));
    });
    syncStartTimeInputFromOffset();
  }

  // =========================================================================
  // Editable Session Log
  // =========================================================================

  function renderSessionLog() {
    const list = $('session-log-list');
    const empty = $('session-log-empty');
    const archiveBtn = $('new-session-btn');
    if (!list || !empty) return;

    const sessionDrinks = getSessionDrinks().slice().sort((a, b) => b.startTime - a.startTime);

    if (archiveBtn) archiveBtn.hidden = sessionDrinks.length === 0;
    empty.hidden = sessionDrinks.length > 0;

    if (sessionDrinks.length === 0) {
      list.innerHTML = '';
      return;
    }

    list.innerHTML = sessionDrinks
      .map((drink) => {
        const std = calcDrinkStandardDrinks(drink).toFixed(2);
        const startVal = formatTimeInputValue(drink.startTime);
        const endVal = drink.endTime ? formatTimeInputValue(drink.endTime) : '';
        const isInstant = !drink.isSipping && drink.endTime <= drink.startTime + 30_000;

        return `
          <li class="surface-tile rounded-xl p-3">
            <div class="flex items-start justify-between gap-2">
              <div class="min-w-0">
                <div class="flex items-center gap-2">
                  <span class="truncate text-sm font-semibold text-slate-100">${escapeHtml(drink.name)}</span>
                  ${
                    drink.isSipping
                      ? `<span class="shrink-0 rounded-full bg-sky-500/20 px-2 py-0.5 text-[10px] font-semibold text-sky-300">Sipping</span>`
                      : isInstant
                        ? `<span class="shrink-0 rounded-full bg-slate-700/80 px-2 py-0.5 text-[10px] font-medium text-slate-300">Instant</span>`
                        : ''
                  }
                </div>
                <p class="mt-0.5 font-mono-num text-[11px] text-slate-400">
                  ${escapeHtml(formatDrinkBreakdown(drink))} · ${std} std
                </p>
              </div>

              <div class="flex shrink-0 items-center gap-1.5">
                <button
                  type="button"
                  data-action="repeat-drink"
                  data-id="${escapeHtml(drink.id)}"
                  class="rounded-lg border border-white/10 bg-slate-800 px-2.5 py-1.5 font-mono-num text-xs font-semibold text-sky-300 hover:bg-slate-700 transition"
                  aria-label="Add another ${escapeHtml(drink.name)}"
                >+1</button>
                <button
                  type="button"
                  data-action="delete-drink"
                  data-id="${escapeHtml(drink.id)}"
                  class="rounded-lg border border-white/10 bg-slate-800/70 p-1.5 text-slate-400 hover:bg-red-500/20 hover:text-red-300 transition"
                  aria-label="Delete ${escapeHtml(drink.name)}"
                >
                  <i data-lucide="trash-2" class="h-4 w-4" aria-hidden="true"></i>
                </button>
              </div>
            </div>

            <!-- Inline editable start & finish times -->
            <div class="mt-2.5 grid grid-cols-2 gap-2 border-t border-white/[0.06] pt-2.5 text-xs">
              <div class="flex flex-col gap-1">
                <label for="start-${escapeHtml(drink.id)}" class="text-[10px] font-medium uppercase tracking-wide text-slate-400">Start</label>
                <input
                  id="start-${escapeHtml(drink.id)}"
                  type="time"
                  value="${startVal}"
                  data-action="edit-start"
                  data-id="${escapeHtml(drink.id)}"
                  class="dark-input-compact font-mono-num w-full rounded-lg px-2 text-xs"
                >
              </div>

              ${
                drink.isSipping
                  ? `<div class="flex flex-col justify-end">
                      <button
                        type="button"
                        data-action="finish-row-drink"
                        data-id="${escapeHtml(drink.id)}"
                        class="min-h-[34px] w-full rounded-lg bg-sky-500/20 px-2.5 py-1.5 text-xs font-semibold text-sky-300 hover:bg-sky-500/30"
                      >Finish now</button>
                    </div>`
                  : `<div class="flex flex-col gap-1">
                      <label for="end-${escapeHtml(drink.id)}" class="text-[10px] font-medium uppercase tracking-wide text-slate-400">Finish</label>
                      <input
                        id="end-${escapeHtml(drink.id)}"
                        type="time"
                        value="${endVal}"
                        data-action="edit-end"
                        data-id="${escapeHtml(drink.id)}"
                        class="dark-input-compact font-mono-num w-full rounded-lg px-2 text-xs"
                      >
                    </div>`
              }
            </div>
          </li>
        `;
      })
      .join('');

    refreshIcons();
  }

  // =========================================================================
  // History & Stats Tab (Grouped by Date + 7d / 30d Summaries)
  // =========================================================================

  function renderHistoryTab() {
    const daysList = $('history-days-list');
    const emptyEl = $('history-empty');
    const totalDaysBadge = $('history-total-days-badge');
    if (!daysList || !emptyEl) return;

    // Group all drinks by local YYYY-MM-DD
    const byDate = new Map();
    for (const d of state.drinks) {
      const key = d.dateKey || toLocalDateKey(d.startTime);
      if (!byDate.has(key)) byDate.set(key, []);
      byDate.get(key).push(d);
    }

    const sortedKeys = Array.from(byDate.keys()).sort((a, b) => b.localeCompare(a));

    // Compute per-day summaries (including accurate Peak BAC via Widmark simulation)
    const now = Date.now();
    const daySummaries = sortedKeys.map((dateKey) => {
      const drinks = byDate.get(dateKey).slice().sort((a, b) => a.startTime - b.startTime);
      const totalStd = drinks.reduce((s, d) => s + calcDrinkStandardDrinks(d), 0);

      // Include any carryover drinks from up to 12 hours before earliest drink on this day
      const earliest = drinks[0].startTime;
      const contextDrinks = state.drinks.filter(
        (d) =>
          (d.dateKey || toLocalDateKey(d.startTime)) === dateKey ||
          (d.startTime >= earliest - 12 * 3600_000 && d.startTime < earliest)
      );
      const sim = simulate(contextDrinks, state.profile, Math.max(now, drinks[drinks.length - 1].startTime));

      return {
        dateKey,
        drinks,
        drinkCount: drinks.length,
        totalStd,
        peakBac: sim.peakBac,
      };
    });

    // Rolling 7-day & 30-day calendar windows (inclusive of today)
    function computeWindowStats(windowDays) {
      const todayMidnight = new Date();
      todayMidnight.setHours(0, 0, 0, 0);
      const cutoffMs = todayMidnight.getTime() - (windowDays - 1) * 86_400_000;

      let totalStd = 0;
      let drinkingDays = 0;
      let maxPeak = 0;

      for (const day of daySummaries) {
        const [y, m, d] = day.dateKey.split('-').map(Number);
        const dayMs = new Date(y, m - 1, d).getTime();
        if (dayMs >= cutoffMs) {
          totalStd += day.totalStd;
          drinkingDays += 1;
          if (day.peakBac > maxPeak) maxPeak = day.peakBac;
        }
      }

      return {
        totalStd,
        avgPerDay: totalStd / windowDays,
        drinkingDays,
        maxPeak,
      };
    }

    const stats7 = computeWindowStats(7);
    const stats30 = computeWindowStats(30);

    $('stat-7d-total').textContent = stats7.totalStd.toFixed(1);
    $('stat-7d-avg').textContent = `${stats7.avgPerDay.toFixed(1)} std`;
    $('stat-7d-days').textContent = `${stats7.drinkingDays} drinking ${stats7.drinkingDays === 1 ? 'day' : 'days'}`;
    $('stat-7d-peak').textContent = formatBac(stats7.maxPeak);

    $('stat-30d-total').textContent = stats30.totalStd.toFixed(1);
    $('stat-30d-avg').textContent = `${stats30.avgPerDay.toFixed(1)} std`;
    $('stat-30d-days').textContent = `${stats30.drinkingDays} drinking ${stats30.drinkingDays === 1 ? 'day' : 'days'}`;
    $('stat-30d-peak').textContent = formatBac(stats30.maxPeak);

    if (totalDaysBadge) {
      totalDaysBadge.textContent = `${daySummaries.length} ${daySummaries.length === 1 ? 'day' : 'days'} recorded`;
    }

    emptyEl.hidden = daySummaries.length > 0;
    if (daySummaries.length === 0) {
      daysList.innerHTML = '';
      return;
    }

    daysList.innerHTML = daySummaries
      .map((day, idx) => {
        const zone = getBacZone(day.peakBac);
        const pillColors = {
          sober: 'bg-emerald-500/15 text-emerald-300',
          under: 'bg-sky-500/15 text-sky-300',
          amber: 'bg-amber-500/15 text-amber-300',
          red: 'bg-red-500/15 text-red-300',
        };

        const drinkRows = day.drinks
          .map((dr) => {
            const std = calcDrinkStandardDrinks(dr).toFixed(2);
            const timeRange = dr.isSipping
              ? `${formatTime(dr.startTime)} · Sipping`
              : dr.endTime && dr.endTime > dr.startTime + 30_000
                ? `${formatTime(dr.startTime)} – ${formatTime(dr.endTime)}`
                : `${formatTime(dr.startTime)} (instant)`;

            return `
              <li class="flex items-center justify-between gap-2 border-t border-white/[0.06] py-2.5 first:border-t-0">
                <div class="min-w-0">
                  <p class="truncate text-xs font-medium text-slate-200">${escapeHtml(dr.name)}</p>
                  <p class="font-mono-num text-[11px] text-slate-400">
                    ${escapeHtml(formatDrinkBreakdown(dr))} · ${timeRange}
                  </p>
                </div>
                <div class="flex shrink-0 items-center gap-2">
                  <span class="font-mono-num text-xs font-semibold text-slate-300">${std} std</span>
                  <button
                    type="button"
                    data-action="delete-history-drink"
                    data-id="${escapeHtml(dr.id)}"
                    class="rounded-md p-1 text-slate-500 hover:bg-red-500/20 hover:text-red-300"
                    aria-label="Delete ${escapeHtml(dr.name)} from history"
                  >
                    <i data-lucide="trash-2" class="h-3.5 w-3.5" aria-hidden="true"></i>
                  </button>
                </div>
              </li>
            `;
          })
          .join('');

        return `
          <details class="history-day" ${idx === 0 ? 'open' : ''}>
            <summary>
              <i data-lucide="chevron-right" class="day-chevron h-4 w-4" aria-hidden="true"></i>
              <div class="min-w-0 flex-1">
                <div class="flex items-center justify-between gap-2">
                  <span class="truncate text-sm font-semibold text-slate-100">${escapeHtml(formatDateHeading(day.dateKey))}</span>
                  <span class="font-mono-num shrink-0 rounded-full px-2 py-0.5 text-[11px] font-semibold ${pillColors[zone.key]}">
                    Peak ${formatBac(day.peakBac)}
                  </span>
                </div>
                <div class="mt-0.5 flex items-center gap-2 text-xs text-slate-400">
                  <span class="font-mono-num font-medium text-slate-300">${day.totalStd.toFixed(1)} AU std</span>
                  <span aria-hidden="true">·</span>
                  <span>${day.drinkCount} ${day.drinkCount === 1 ? 'drink' : 'drinks'}</span>
                </div>
              </div>
            </summary>
            <div class="border-t border-white/[0.06] bg-[#0c121d]/70 px-4 py-1.5">
              <ul role="list">${drinkRows}</ul>
            </div>
          </details>
        `;
      })
      .join('');

    refreshIcons();
  }

  // =========================================================================
  // Dialog Helpers (with Safari backdrop light-dismiss fallback)
  // =========================================================================

  function attachBackdropDismiss(dialogEl) {
    if (!dialogEl) return;
    dialogEl.addEventListener('click', (e) => {
      if (e.target !== dialogEl) return;
      const rect = dialogEl.getBoundingClientRect();
      const inside =
        e.clientX >= rect.left &&
        e.clientX <= rect.right &&
        e.clientY >= rect.top &&
        e.clientY <= rect.bottom;
      if (!inside) {
        dialogEl.close();
      }
    });
  }

  // Profile Modal
  function openProfileDialog() {
    const p = state.profile;
    ui.profileDraftUnit = p.weightUnit || 'kg';

    const weightVal =
      ui.profileDraftUnit === 'lb'
        ? Math.round(p.weightKg * LB_PER_KG * 2) / 2
        : Math.round(p.weightKg * 2) / 2;

    $('profile-weight-input').value = weightVal;
    syncProfileUnitButtons(ui.profileDraftUnit);

    document.querySelectorAll('.sex-chip').forEach((btn) => {
      btn.setAttribute('aria-pressed', String(btn.dataset.sex === p.sex));
    });
    document.querySelectorAll('.abs-chip').forEach((btn) => {
      btn.setAttribute('aria-pressed', String(Number(btn.dataset.abs) === Number(p.absorptionMinutes)));
    });
    document.querySelectorAll('.pace-chip').forEach((btn) => {
      btn.setAttribute('aria-pressed', String(Number(btn.dataset.pace) === Number(p.defaultSipMinutes)));
    });

    const slider = $('profile-elim-slider');
    slider.value = Number(p.eliminationRate).toFixed(3);
    updateElimSliderUI(slider);

    $('profile-dialog').showModal();
  }

  function syncProfileUnitButtons(unit) {
    ui.profileDraftUnit = unit;
    const kgBtn = $('unit-kg-btn');
    const lbBtn = $('unit-lb-btn');
    const suffix = $('profile-weight-unit-suffix');

    if (kgBtn && lbBtn) {
      kgBtn.setAttribute('aria-pressed', String(unit === 'kg'));
      lbBtn.setAttribute('aria-pressed', String(unit === 'lb'));
      kgBtn.className = `rounded-md px-2.5 py-1 text-xs font-semibold transition ${
        unit === 'kg' ? 'bg-sky-500 text-slate-950' : 'text-slate-400 hover:text-slate-200'
      }`;
      lbBtn.className = `rounded-md px-2.5 py-1 text-xs font-semibold transition ${
        unit === 'lb' ? 'bg-sky-500 text-slate-950' : 'text-slate-400 hover:text-slate-200'
      }`;
    }
    if (suffix) suffix.textContent = unit;
  }

  function updateElimSliderUI(slider) {
    const val = Number(slider.value);
    const min = Number(slider.min);
    const max = Number(slider.max);
    const pct = ((val - min) / (max - min)) * 100;
    slider.style.setProperty('--range-progress', `${pct}%`);
    $('profile-elim-value').textContent = `${val.toFixed(3)}% / hr`;
  }

  // Preset Modal (Single Pour + Cocktail / Mix)
  function renderPresetIngredients() {
    const listEl = $('preset-ingredients-list');
    if (!listEl) return;
    listEl.innerHTML = renderIngredientRowsHtml(ui.presetIngredients, 'preset');
    refreshIcons();
    updatePresetHint();
  }

  function setPresetMode(mode) {
    ui.presetMode = mode === 'mix' ? 'mix' : 'single';
    const isMix = ui.presetMode === 'mix';

    const singleBtn = $('preset-mode-single');
    const mixBtn = $('preset-mode-mix');
    if (singleBtn && mixBtn) {
      singleBtn.setAttribute('aria-pressed', String(!isMix));
      mixBtn.setAttribute('aria-pressed', String(isMix));
      singleBtn.className = `rounded-lg px-3 py-1.5 text-xs font-semibold transition ${
        !isMix ? 'bg-sky-500/20 text-sky-200' : 'text-slate-400 hover:text-slate-200'
      }`;
      mixBtn.className = `rounded-lg px-3 py-1.5 text-xs font-semibold transition ${
        isMix ? 'bg-sky-500/20 text-sky-200' : 'text-slate-400 hover:text-slate-200'
      }`;
    }

    const singleFields = $('preset-single-fields');
    const mixFields = $('preset-mix-fields');
    if (singleFields) singleFields.hidden = isMix;
    if (mixFields) mixFields.hidden = !isMix;

    const volIn = $('preset-volume-input');
    const abvIn = $('preset-abv-input');
    if (volIn) volIn.required = !isMix;
    if (abvIn) abvIn.required = !isMix;

    if (isMix) {
      renderPresetIngredients();
    } else {
      updatePresetHint();
    }
  }

  function openPresetDialog(preset = null) {
    $('preset-dialog-title').textContent = preset ? 'Edit Saved Drink' : 'New Saved Drink';
    $('preset-edit-id').value = preset ? preset.id : '';
    $('preset-name-input').value = preset ? preset.name : '';
    $('preset-volume-input').value = preset ? preset.volumeMl : 375;
    $('preset-abv-input').value = preset ? preset.abv : 4.8;

    if (preset && isMixDrink(preset)) {
      ui.presetIngredients = preset.ingredients.map((i) => Object.assign({}, i));
      setPresetMode('mix');
    } else {
      ui.presetIngredients = defaultCocktailIngredients();
      setPresetMode('single');
    }

    $('preset-dialog').showModal();
  }

  function updatePresetHint() {
    if (ui.presetMode === 'mix') {
      const summary = summarizeIngredients(ui.presetIngredients);
      const count = summary.ingredients.length;
      $('preset-std-hint').textContent = `${summary.stdDrinks.toFixed(2)} AU std · ${count} ${count === 1 ? 'alcohol' : 'alcohols'} · Starts sipping`;
      return;
    }
    const vol = Number($('preset-volume-input').value) || 0;
    const abv = Number($('preset-abv-input').value) || 0;
    const std = calcStandardDrinks(vol, abv).toFixed(2);
    const modeNote = vol <= 60 ? 'Logs instant' : 'Starts sipping';
    $('preset-std-hint').textContent = `${std} AU standard drinks · ${modeNote}`;
  }

  // =========================================================================
  // JSON Export & Import Backup
  // =========================================================================

  function exportBackupJson() {
    const payload = {
      app: 'BAC Live',
      version: 1,
      exportedAt: new Date().toISOString(),
      profile: state.profile,
      activeSessionId: state.activeSessionId,
      savedDrinks: state.savedDrinks,
      drinks: state.drinks,
    };

    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `bac-live-backup-${toLocalDateKey(Date.now())}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    showToast('Exported JSON backup');
  }

  async function importBackupFile(file) {
    if (!file) return;
    try {
      const text = await file.text();
      const data = JSON.parse(text);

      if (!data || typeof data !== 'object' || !Array.isArray(data.drinks)) {
        showToast('Invalid backup file format');
        return;
      }

      const validDrinks = data.drinks
        .filter((d) => {
          if (!d || !Number.isFinite(Number(d.startTime))) return false;
          const ings = normalizeIngredients(d.ingredients);
          return ings.length > 0 || (Number(d.volumeMl) > 0 && Number(d.abv) > 0);
        })
        .map((d) => {
          const ings = normalizeIngredients(d.ingredients);
          const hasMix = ings.length > 0;
          const summary = hasMix ? summarizeIngredients(ings) : null;
          const item = {
            id: String(d.id || generateId('drk')),
            name: String(d.name || `${d.volumeMl} mL · ${d.abv}%`),
            volumeMl: hasMix ? summary.totalVolumeMl : Number(d.volumeMl),
            abv: hasMix ? summary.effectiveAbv : Number(d.abv),
            startTime: Number(d.startTime),
            endTime: d.isSipping ? null : Number(d.endTime || d.startTime),
            isSipping: Boolean(d.isSipping),
            sessionId: String(d.sessionId || state.activeSessionId),
            dateKey: String(d.dateKey || toLocalDateKey(Number(d.startTime))),
          };
          if (hasMix) item.ingredients = ings;
          return item;
        });

      const validPresets = Array.isArray(data.savedDrinks) && data.savedDrinks.length > 0
        ? data.savedDrinks
            .filter((p) => {
              if (!p || !p.name) return false;
              const ings = normalizeIngredients(p.ingredients);
              return ings.length > 0 || (Number(p.volumeMl) > 0 && Number(p.abv) > 0);
            })
            .map((p) => {
              const ings = normalizeIngredients(p.ingredients);
              const hasMix = ings.length > 0;
              const summary = hasMix ? summarizeIngredients(ings) : null;
              const presetItem = {
                id: String(p.id || generateId('preset')),
                name: String(p.name),
                volumeMl: hasMix ? summary.totalVolumeMl : Number(p.volumeMl),
                abv: hasMix ? summary.effectiveAbv : Number(p.abv),
              };
              if (hasMix) presetItem.ingredients = ings;
              return presetItem;
            })
        : state.savedDrinks;

      const confirmed = window.confirm(
        `Restore backup with ${validDrinks.length} logged drinks and ${validPresets.length} saved presets? This replaces current local data.`
      );
      if (!confirmed) return;

      if (data.profile && typeof data.profile === 'object') {
        state.profile = Object.assign({}, DEFAULT_PROFILE, data.profile);
      }
      if (data.activeSessionId) {
        state.activeSessionId = String(data.activeSessionId);
      }
      state.savedDrinks = validPresets;
      state.drinks = validDrinks;

      await persistState();
      renderProfileSummary();
      renderSavedDrinks();
      renderSessionLog();
      renderHistoryTab();
      updateLiveView(Date.now());
      showToast(`Imported ${validDrinks.length} drinks`);
    } catch (_err) {
      showToast('Could not read JSON backup file');
    }
  }

  // =========================================================================
  // Tab Switching
  // =========================================================================

  function switchTab(tabName) {
    ui.activeTab = tabName;
    const isLive = tabName === 'live';

    $('panel-live').hidden = !isLive;
    $('panel-history').hidden = isLive;

    $('tab-live').setAttribute('aria-selected', String(isLive));
    $('tab-history').setAttribute('aria-selected', String(!isLive));

    if (!isLive) {
      renderHistoryTab();
    } else {
      updateLiveView(Date.now());
    }
    window.scrollTo({ top: 0, behavior: 'instant' });
  }

  // =========================================================================
  // Event Binding
  // =========================================================================

  function bindEvents() {
    // Bottom tab navigation
    $('tab-live').addEventListener('click', () => switchTab('live'));
    $('tab-history').addEventListener('click', () => switchTab('history'));

    // Active drink finish button
    $('finish-active-drink-btn').addEventListener('click', () => {
      finishActiveDrink(Date.now());
    });

    // Saved Drinks controls & delegated grid clicks
    $('toggle-edit-presets-btn').addEventListener('click', () => {
      ui.editingPresets = !ui.editingPresets;
      renderSavedDrinks();
    });

    $('add-preset-btn').addEventListener('click', () => openPresetDialog(null));

    $('reset-presets-btn').addEventListener('click', () => {
      state.savedDrinks = DEFAULT_SAVED_DRINKS.map((d) => Object.assign({}, d));
      persistState();
      renderSavedDrinks();
      showToast('Restored Australian default drinks');
    });

    $('saved-drinks-grid').addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-action]');
      if (!btn) return;
      const action = btn.dataset.action;
      const id = btn.dataset.id;
      const preset = state.savedDrinks.find((p) => p.id === id);

      if (action === 'quick-add' && preset) {
        quickAddSavedDrink(preset);
      } else if (action === 'edit-preset' && preset) {
        openPresetDialog(preset);
      } else if (action === 'delete-preset' && preset) {
        state.savedDrinks = state.savedDrinks.filter((p) => p.id !== id);
        persistState();
        renderSavedDrinks();
        showToast(`Deleted preset "${preset.name}"`);
      }
    });

    // Add a Drink form — Single Pour vs Cocktail / Mix
    $('drink-mode-single').addEventListener('click', () => setDrinkMode('single'));
    $('drink-mode-mix').addEventListener('click', () => setDrinkMode('mix'));

    $('add-ingredient-btn').addEventListener('click', () => {
      ui.mixIngredients.push({ label: '', volumeMl: 30, abv: 40 });
      renderMixIngredients();
    });

    document.querySelectorAll('.quick-ing-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        ui.mixIngredients.push({
          label: btn.dataset.label || '',
          volumeMl: Number(btn.dataset.ml) || 30,
          abv: Number(btn.dataset.abv) || 40,
        });
        renderMixIngredients();
      });
    });

    $('cocktail-ingredients-list').addEventListener('input', (e) => {
      const input = e.target.closest('input[data-ing-field]');
      if (!input) return;
      const idx = Number(input.dataset.ingIdx);
      const field = input.dataset.ingField;
      if (!ui.mixIngredients[idx]) return;
      if (field === 'label') {
        ui.mixIngredients[idx].label = input.value;
      } else {
        ui.mixIngredients[idx][field] = input.value === '' ? '' : Number(input.value);
      }
      syncAddFormPreview();
    });

    $('cocktail-ingredients-list').addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-action="remove-ingredient"]');
      if (!btn) return;
      const idx = Number(btn.dataset.ingIdx);
      if (ui.mixIngredients.length <= 1) return;
      ui.mixIngredients.splice(idx, 1);
      renderMixIngredients();
    });

    $('drink-volume-input').addEventListener('input', () => {
      const vol = Number($('drink-volume-input').value) || 0;
      if (!ui.finishModeManuallySet) {
        setFinishMode(vol <= 60 ? 'instant' : 'sipping', false);
      }
      syncAddFormPreview();
    });

    $('drink-abv-input').addEventListener('input', syncAddFormPreview);

    document.querySelectorAll('.size-chip').forEach((chip) => {
      chip.addEventListener('click', () => {
        const ml = Number(chip.dataset.ml);
        $('drink-volume-input').value = ml;
        // Set helpful typical ABV if still matching standard quick taps
        if (!ui.finishModeManuallySet) {
          setFinishMode(ml <= 60 ? 'instant' : 'sipping', false);
        }
        syncAddFormPreview();
      });
    });

    document.querySelectorAll('.start-chip').forEach((chip) => {
      chip.addEventListener('click', () => {
        setStartOffsetMode(chip.dataset.offset);
      });
    });

    $('drink-start-time-input').addEventListener('input', () => {
      ui.startOffsetMode = 'custom';
      document.querySelectorAll('.start-chip').forEach((btn) => {
        btn.setAttribute('aria-pressed', 'false');
      });
    });

    document.querySelectorAll('.finish-chip').forEach((chip) => {
      chip.addEventListener('click', () => {
        setFinishMode(chip.dataset.mode, true);
      });
    });

    $('add-drink-form').addEventListener('submit', (e) => {
      e.preventDefault();
      const now = Date.now();
      const name = $('drink-name-input').value;

      let volumeMl = 0;
      let abv = 0;
      let ingredients = null;

      if (ui.drinkMode === 'mix') {
        const summary = summarizeIngredients(ui.mixIngredients);
        if (summary.ingredients.length === 0 || summary.grams <= 0) {
          showToast('Add at least one alcohol with valid mL and ABV %');
          return;
        }
        ingredients = summary.ingredients;
        volumeMl = summary.totalVolumeMl;
        abv = summary.effectiveAbv;
      } else {
        volumeMl = Number($('drink-volume-input').value);
        abv = Number($('drink-abv-input').value);
        if (!Number.isFinite(volumeMl) || volumeMl <= 0 || !Number.isFinite(abv) || abv <= 0) {
          showToast('Enter a valid volume and ABV %');
          return;
        }
      }

      let startTime = now;
      if (ui.startOffsetMode === 'custom') {
        startTime = parseWallTimeNear($('drink-start-time-input').value, now, 30);
      } else {
        startTime = now + (Number(ui.startOffsetMode) || 0) * MS_PER_MIN;
      }

      let isSipping = false;
      let endTime = startTime;

      if (ui.finishMode === 'sipping') {
        isSipping = true;
        endTime = null;
      } else if (ui.finishMode === 'instant') {
        endTime = startTime;
      } else if (ui.finishMode === '20' || ui.finishMode === '40') {
        endTime = startTime + Number(ui.finishMode) * MS_PER_MIN;
      } else if (ui.finishMode === 'custom') {
        endTime = parseEndTimeAfter($('drink-end-time-input').value, startTime);
      }

      const saveAsPreset = $('remember-drink-toggle').checked;

      logDrink({ name, volumeMl, abv, ingredients, startTime, endTime, isSipping, saveAsPreset });

      // Reset form conveniences
      $('drink-name-input').value = '';
      $('remember-drink-toggle').checked = false;
      ui.finishModeManuallySet = false;
      setStartOffsetMode('0');
      if (ui.drinkMode === 'mix') {
        setFinishMode('sipping', false);
      } else {
        setFinishMode(volumeMl <= 60 ? 'instant' : 'sipping', false);
      }
    });

    // Session Log actions (inline time edit, +1 repeat, finish, delete)
    $('session-log-list').addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-action]');
      if (!btn) return;
      const action = btn.dataset.action;
      const id = btn.dataset.id;
      const drink = state.drinks.find((d) => d.id === id);
      if (!drink) return;

      if (action === 'repeat-drink') {
        const now = Date.now();
        const isShot = !isMixDrink(drink) && drink.volumeMl <= 60;
        logDrink({
          name: drink.name,
          volumeMl: drink.volumeMl,
          abv: drink.abv,
          ingredients: isMixDrink(drink) ? drink.ingredients : null,
          startTime: now,
          endTime: isShot ? now : null,
          isSipping: !isShot,
          saveAsPreset: false,
        });
      } else if (action === 'finish-row-drink') {
        drink.isSipping = false;
        drink.endTime = Math.max(drink.startTime, Date.now());
        persistState();
        renderSessionLog();
        if (ui.activeTab === 'history') renderHistoryTab();
        updateLiveView(Date.now());
        showToast(`Finished ${drink.name}`);
      } else if (action === 'delete-drink') {
        const removed = Object.assign({}, drink);
        state.drinks = state.drinks.filter((d) => d.id !== id);
        persistState();
        renderSessionLog();
        if (ui.activeTab === 'history') renderHistoryTab();
        updateLiveView(Date.now());
        showToast(`Removed ${removed.name}`, {
          undo: () => {
            state.drinks.push(removed);
            persistState();
            renderSessionLog();
            if (ui.activeTab === 'history') renderHistoryTab();
            updateLiveView(Date.now());
          },
        });
      }
    });

    $('session-log-list').addEventListener('change', (e) => {
      const input = e.target.closest('input[data-action]');
      if (!input) return;
      const action = input.dataset.action;
      const id = input.dataset.id;
      const drink = state.drinks.find((d) => d.id === id);
      if (!drink) return;

      if (action === 'edit-start') {
        const prevDuration =
          !drink.isSipping && Number.isFinite(drink.endTime)
            ? Math.max(0, drink.endTime - drink.startTime)
            : 0;
        const newStart = parseWallTimeNear(input.value, drink.startTime, 120);
        drink.startTime = newStart;
        drink.dateKey = toLocalDateKey(newStart);
        if (!drink.isSipping) {
          if (drink.endTime < newStart) {
            drink.endTime = newStart + prevDuration;
          }
        }
        persistState();
        renderSessionLog();
        if (ui.activeTab === 'history') renderHistoryTab();
        updateLiveView(Date.now());
        showToast(`Updated start time for ${drink.name}`);
      } else if (action === 'edit-end') {
        const newEnd = parseEndTimeAfter(input.value, drink.startTime);
        drink.endTime = Math.max(drink.startTime, newEnd);
        drink.isSipping = false;
        persistState();
        renderSessionLog();
        if (ui.activeTab === 'history') renderHistoryTab();
        updateLiveView(Date.now());
        showToast(`Updated finish time for ${drink.name}`);
      }
    });

    // Archive Session button
    $('new-session-btn').addEventListener('click', () => {
      if (lastSim && lastSim.currentBac >= 0.001) {
        const ok = window.confirm(
          'Archive this session and clear the Live tracker? All drinks remain saved in History & Stats.'
        );
        if (!ok) return;
      }
      // Finish any sipping drink before archiving
      finishActiveDrink(Date.now(), true);
      state.activeSessionId = generateId('sess');
      persistState();
      renderSessionLog();
      updateLiveView(Date.now());
      showToast('Session archived to History & Stats');
    });

    // History tab delete drink
    $('history-days-list').addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-action="delete-history-drink"]');
      if (!btn) return;
      const id = btn.dataset.id;
      const drink = state.drinks.find((d) => d.id === id);
      if (!drink) return;

      const removed = Object.assign({}, drink);
      state.drinks = state.drinks.filter((d) => d.id !== id);
      persistState();
      renderHistoryTab();
      renderSessionLog();
      updateLiveView(Date.now());
      showToast(`Deleted ${removed.name} from history`, {
        undo: () => {
          state.drinks.push(removed);
          persistState();
          renderHistoryTab();
          renderSessionLog();
          updateLiveView(Date.now());
        },
      });
    });

    // Backup Export / Import
    $('export-json-btn').addEventListener('click', exportBackupJson);
    $('import-json-btn').addEventListener('click', () => {
      const fileInput = $('import-json-file');
      fileInput.value = '';
      fileInput.click();
    });
    $('import-json-file').addEventListener('change', (e) => {
      const file = e.target.files?.[0];
      if (file) importBackupFile(file);
    });

    // Profile Modal events
    const profileDialog = $('profile-dialog');
    attachBackdropDismiss(profileDialog);

    $('open-profile-btn').addEventListener('click', openProfileDialog);
    $('close-profile-btn').addEventListener('click', () => profileDialog.close());
    $('cancel-profile-btn').addEventListener('click', () => profileDialog.close());

    $('unit-kg-btn').addEventListener('click', () => {
      if (ui.profileDraftUnit === 'kg') return;
      const currentLb = Number($('profile-weight-input').value) || 176;
      $('profile-weight-input').value = Math.round((currentLb / LB_PER_KG) * 2) / 2;
      syncProfileUnitButtons('kg');
    });

    $('unit-lb-btn').addEventListener('click', () => {
      if (ui.profileDraftUnit === 'lb') return;
      const currentKg = Number($('profile-weight-input').value) || 80;
      $('profile-weight-input').value = Math.round(currentKg * LB_PER_KG * 2) / 2;
      syncProfileUnitButtons('lb');
    });

    document.querySelectorAll('.sex-chip').forEach((btn) => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('.sex-chip').forEach((b) =>
          b.setAttribute('aria-pressed', String(b === btn))
        );
      });
    });

    document.querySelectorAll('.abs-chip').forEach((btn) => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('.abs-chip').forEach((b) =>
          b.setAttribute('aria-pressed', String(b === btn))
        );
      });
    });

    document.querySelectorAll('.pace-chip').forEach((btn) => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('.pace-chip').forEach((b) =>
          b.setAttribute('aria-pressed', String(b === btn))
        );
      });
    });

    $('profile-elim-slider').addEventListener('input', (e) => {
      updateElimSliderUI(e.target);
    });

    $('profile-form').addEventListener('submit', (e) => {
      e.preventDefault();
      const rawWeight = Number($('profile-weight-input').value);
      if (!Number.isFinite(rawWeight) || rawWeight <= 0) return;

      const weightKg =
        ui.profileDraftUnit === 'lb' ? rawWeight / LB_PER_KG : rawWeight;
      const clampedKg = Math.max(30, Math.min(260, Math.round(weightKg * 10) / 10));

      const sexBtn = document.querySelector('.sex-chip[aria-pressed="true"]');
      const absBtn = document.querySelector('.abs-chip[aria-pressed="true"]');
      const paceBtn = document.querySelector('.pace-chip[aria-pressed="true"]');
      const elimRate = Number($('profile-elim-slider').value) || 0.015;

      state.profile = {
        weightKg: clampedKg,
        weightUnit: ui.profileDraftUnit,
        sex: sexBtn ? sexBtn.dataset.sex : 'male',
        absorptionMinutes: absBtn ? Number(absBtn.dataset.abs) : 30,
        eliminationRate: Math.max(0.012, Math.min(0.02, elimRate)),
        defaultSipMinutes: paceBtn ? Number(paceBtn.dataset.pace) : 25,
      };

      persistState();
      renderProfileSummary();
      updateLiveView(Date.now());
      if (ui.activeTab === 'history') renderHistoryTab();
      profileDialog.close();
      showToast('Profile saved');
    });

    // Edit/Add Preset Modal events
    const presetDialog = $('preset-dialog');
    attachBackdropDismiss(presetDialog);

    $('close-preset-btn').addEventListener('click', () => presetDialog.close());
    $('cancel-preset-btn').addEventListener('click', () => presetDialog.close());
    $('preset-volume-input').addEventListener('input', updatePresetHint);
    $('preset-abv-input').addEventListener('input', updatePresetHint);
    $('preset-mode-single').addEventListener('click', () => setPresetMode('single'));
    $('preset-mode-mix').addEventListener('click', () => setPresetMode('mix'));

    $('add-preset-ingredient-btn').addEventListener('click', () => {
      ui.presetIngredients.push({ label: '', volumeMl: 30, abv: 40 });
      renderPresetIngredients();
    });

    $('preset-ingredients-list').addEventListener('input', (e) => {
      const input = e.target.closest('input[data-ing-field]');
      if (!input) return;
      const idx = Number(input.dataset.ingIdx);
      const field = input.dataset.ingField;
      if (!ui.presetIngredients[idx]) return;
      if (field === 'label') {
        ui.presetIngredients[idx].label = input.value;
      } else {
        ui.presetIngredients[idx][field] = input.value === '' ? '' : Number(input.value);
      }
      updatePresetHint();
    });

    $('preset-ingredients-list').addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-action="remove-ingredient"]');
      if (!btn) return;
      const idx = Number(btn.dataset.ingIdx);
      if (ui.presetIngredients.length <= 1) return;
      ui.presetIngredients.splice(idx, 1);
      renderPresetIngredients();
    });

    $('preset-form').addEventListener('submit', (e) => {
      e.preventDefault();
      const editId = $('preset-edit-id').value;
      const name = $('preset-name-input').value.trim();
      if (!name) return;

      let volumeMl = 0;
      let abv = 0;
      let ingredients = null;

      if (ui.presetMode === 'mix') {
        const summary = summarizeIngredients(ui.presetIngredients);
        if (summary.ingredients.length === 0 || summary.grams <= 0) {
          showToast('Add at least one alcohol with valid mL and ABV %');
          return;
        }
        ingredients = summary.ingredients;
        volumeMl = summary.totalVolumeMl;
        abv = summary.effectiveAbv;
      } else {
        volumeMl = Math.max(5, Number($('preset-volume-input').value));
        abv = Math.max(0.1, Math.min(96, Number($('preset-abv-input').value)));
        if (!Number.isFinite(volumeMl) || !Number.isFinite(abv)) return;
      }

      if (editId) {
        const existing = state.savedDrinks.find((p) => p.id === editId);
        if (existing) {
          existing.name = name;
          existing.volumeMl = volumeMl;
          existing.abv = abv;
          if (ingredients) {
            existing.ingredients = ingredients;
          } else {
            delete existing.ingredients;
          }
        }
      } else {
        const item = {
          id: generateId('preset'),
          name,
          volumeMl,
          abv,
        };
        if (ingredients) item.ingredients = ingredients;
        state.savedDrinks.push(item);
      }

      persistState();
      renderSavedDrinks();
      presetDialog.close();
      showToast(editId ? `Updated "${name}"` : `Saved "${name}"`);
    });

    // Keep live state crisp immediately when returning to iOS Home Screen PWA
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        syncStartTimeInputFromOffset();
        updateLiveView(Date.now());
      }
    });
  }

  // =========================================================================
  // Bootstrap
  // =========================================================================

  async function init() {
    initGaugeGeometry();
    state = await loadAllState(DEFAULT_PROFILE, DEFAULT_SAVED_DRINKS);

    const statusEl = $('storage-engine-status');
    if (statusEl) {
      statusEl.textContent = `Saved locally in browser ${state.storageEngine} (with fallback mirror)`;
    }

    renderProfileSummary();
    renderSavedDrinks();
    renderSessionLog();
    syncStartTimeInputFromOffset();
    syncAddFormPreview();
    bindEvents();
    refreshIcons();

    // Initialize chart once Chart.js is loaded
    initChart();
    updateLiveView(Date.now());

    // Update live BAC hero, timers, and chart every second
    tickInterval = setInterval(() => {
      const now = Date.now();
      if (ui.startOffsetMode !== 'custom') {
        // Keep "Now" / relative start time picker fresh if user hasn't typed a custom time
        if (document.activeElement !== $('drink-start-time-input')) {
          syncStartTimeInputFromOffset();
        }
      }
      if (ui.activeTab === 'live') {
        updateLiveView(now);
      } else {
        enforceSipPaceAutoFinish(now);
      }
    }, 1000);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
