import { messageText, toUserMessage } from '../core/messages';
import Plotly, { type PlotlyHTMLElement } from './plotly';
import type { AppState, Store } from './state/store';
import type { PhotometricDataset } from '../core/model/dataset';
import { displayGrid, litExtent, type AngleBox, type DisplayGrid } from '../core/analysis/display';
import { contourLines, toLineXY } from '../core/analysis/contours';
import {
  decadeTicks,
  displayScaleFor,
  divergingRange,
  levelsForKind,
  parseLevels,
  ratioLogRange,
  valueRange,
  type IntensityScale,
} from '../core/analysis/levels';
import { hSection, vSection, type Section } from '../core/analysis/section';
import { sample } from '../core/geometry/interpolate';
import { subtract } from '../core/ops/arithmetic';
import { fitSegments } from '../core/analysis/cutoff';
import { analyse, cutoffSubjects } from './cutoff';
import { currentEvaluation } from './evaluate';
import { geometryOutline, nearestElement } from '../core/regs/engine';
import { el } from './dom';
import { baseName, fmtCd, fmtDeg, fmtValue, unitFor, type Kind } from './format';
import { bandColors, bandScale, DIVERGING, maskScale, NEGATIVE_LINE, PLOT_FONT, POSITIVE_LINE, SCREEN_RAMP } from './colors';

const OVERLAY_COLOR = '#ff2d87';
const MARKER_COLOR = '#e8590c';
const MAX_DISPLAY_PER_AXIS = 500;

// Display matrices are cached per dataset object and scale (display only).
const cache = new WeakMap<PhotometricDataset, Partial<Record<IntensityScale, DisplayGrid>>>();
function grid(ds: PhotometricDataset, scale: IntensityScale): DisplayGrid {
  const per = cache.get(ds) ?? {};
  per[scale] ??= displayGrid(ds, { scale, maxPerAxis: MAX_DISPLAY_PER_AXIS });
  cache.set(ds, per);
  return per[scale]!;
}

// Contour polylines are cached per display grid and level (display only).
const lineCache = new WeakMap<DisplayGrid, Map<number, { x: (number | null)[]; y: (number | null)[] }>>();
function levelLines(g: DisplayGrid, level: number) {
  let per = lineCache.get(g);
  if (!per) lineCache.set(g, (per = new Map()));
  let xy = per.get(level);
  if (!xy) per.set(level, (xy = toLineXY(contourLines(g.h, g.v, g.z, level))));
  return xy;
}

// Filled isocandela bands (as in HSPRevaluate): the dataset resampled on a fine grid over its coverage,
// each cell holding the number of levels it reaches. Cached per dataset and level set (display only).
const BAND_CELLS = 420;
interface BandGrid { h: number[]; v: number[]; z: (number | null)[][] }
const bandCache = new WeakMap<PhotometricDataset, Map<string, BandGrid>>();
function bandGrid(ds: PhotometricDataset, levels: number[], c: AngleBox): BandGrid {
  let per = bandCache.get(ds);
  if (!per) bandCache.set(ds, (per = new Map()));
  const key = `${levels.join(',')}|${c.hMin},${c.hMax},${c.vMin},${c.vMax}`;
  let g = per.get(key);
  if (g) return g;
  const hs = c.hMax - c.hMin, vs = c.vMax - c.vMin;
  const nh = Math.max(200, Math.round(hs >= vs ? BAND_CELLS : (BAND_CELLS * hs) / vs));
  const nv = Math.max(200, Math.round(vs >= hs ? BAND_CELLS : (BAND_CELLS * vs) / hs)); // ≥ 200: V is often stretched
  const h = Array.from({ length: nh }, (_, i) => c.hMin + (i * hs) / (nh - 1));
  const v = Array.from({ length: nv }, (_, j) => c.vMin + (j * vs) / (nv - 1));
  const z = v.map((vv) =>
    h.map((hh) => {
      const x = sample(ds, hh, vv);
      if (!Number.isFinite(x)) return null;
      let k = 0;
      while (k < levels.length && x >= levels[k]!) k++;
      return k;
    }),
  );
  if (per.size >= 4) per.clear(); // coverage + framed layer, for two level sets (e.g. Linear and Log)
  per.set(key, (g = { h, v, z }));
  return g;
}

// Initial framing: where the light is (intensity), else the full coverage. Cached per dataset.
const frameCache = new WeakMap<PhotometricDataset, AngleBox>();
function frameOf(ds: PhotometricDataset): AngleBox {
  let f = frameCache.get(ds);
  if (!f) {
    const c = ds.coverage;
    const lit = ds.kind === 'intensity' ? litExtent(ds) : null;
    const same = !lit || (lit.hMin === c.hMin && lit.hMax === c.hMax && lit.vMin === c.vMin && lit.vMax === c.vMax);
    frameCache.set(ds, (f = same ? c : lit));
  }
  return f;
}

/** Angle ticks over [lo, hi] labelled L/R (H) or U/D (V), at a step suited to the framed span. */
function angleTicks(lo: number, hi: number, span: number, neg: string, pos: string) {
  const step = span > 150 ? 30 : span > 70 ? 10 : span > 30 ? 5 : span > 12 ? 2 : 1;
  const tickvals: number[] = [];
  for (let t = Math.ceil(lo / step) * step; t <= hi + 1e-9; t += step) tickvals.push(t);
  const ticktext = tickvals.map((t) => (t === 0 ? '0°' : `${Math.abs(t)}°${t < 0 ? neg : pos}`));
  return { tickmode: 'array', tickvals, ticktext };
}

/** Colours of the dark plot screen (styles.css: --screen*), the same in both themes. */
function screenColors() {
  const cs = getComputedStyle(document.documentElement);
  const v = (n: string, d: string) => cs.getPropertyValue(n).trim() || d;
  return { bg: v('--screen', '#0d151d'), ink: v('--screen-ink', '#c7d4de'), dim: v('--screen-dim', '#8494a1'), grid: 'rgba(255,255,255,0.08)', axis: 'rgba(255,255,255,0.55)', mono: v('--font-mono', 'monospace') };
}

function themeColors() {
  const cs = getComputedStyle(document.documentElement);
  return {
    fg: cs.getPropertyValue('--fg').trim() || '#1d1d1b',
    muted: cs.getPropertyValue('--muted').trim() || '#6b6b66',
    grid: cs.getPropertyValue('--grid').trim() || '#d8d8d2',
    line: cs.getPropertyValue('--accent').trim() || '#3b528b',
  };
}

const toDisplay = (x: number, scale: IntensityScale) => (scale === 'log' ? Math.log10(x) : x);

interface PlotAxis {
  _offset: number;
  _length: number;
  p2c(px: number): number;
}

/** Converts a mouse event to data coordinates using Plotly's axis objects. */
function eventToData(plot: HTMLElement, e: MouseEvent): { h: number; v: number } | null {
  const fl = (plot as unknown as { _fullLayout?: { xaxis?: PlotAxis; yaxis?: PlotAxis } })._fullLayout;
  const xa = fl?.xaxis;
  const ya = fl?.yaxis;
  if (!xa || !ya) return null;
  const rect = plot.getBoundingClientRect();
  const px = e.clientX - rect.left - xa._offset;
  const py = e.clientY - rect.top - ya._offset;
  if (px < 0 || px > xa._length || py < 0 || py > ya._length) return null;
  return { h: xa.p2c(px), v: ya.p2c(py) };
}

export interface Viewer {
  render(state: AppState): void;
}

interface Shown {
  ds: PhotometricDataset;
  kind: Kind;
  name: string;
  ov: PhotometricDataset | null;
  ovName: string;
  isPreview: boolean;
}

export function createViewer(root: HTMLElement, store: Store): Viewer {
  // ── Static skeleton ─────────────────────────────────────────────────
  const modeSel = el('select', { attrs: { 'aria-label': 'View' } }, [
    el('option', { text: 'Isocandela bands', attrs: { value: 'contour' } }),
    el('option', { text: 'False-colour map', attrs: { value: 'heatmap' } }),
  ]);
  const scaleSel = el('select', { attrs: { 'aria-label': 'Intensity scale' } }, [
    el('option', { text: 'Linear', attrs: { value: 'linear' } }),
    el('option', { text: 'Log', attrs: { value: 'log' } }),
  ]);
  const levelsSel = el('select', { attrs: { 'aria-label': 'Contour levels' } }, [
    el('option', { text: 'Auto levels', attrs: { value: 'auto' } }),
    el('option', { text: 'Custom levels', attrs: { value: 'custom' } }),
  ]);
  const levelsInput = el('input', {
    class: 'levels-input',
    attrs: { type: 'text', placeholder: 'e.g. 100 500 1000 5000 (cd)', 'aria-label': 'Custom contour levels in cd' },
  });
  const levelsMsg = el('span', { class: 'levels-msg', attrs: { role: 'status' } });
  const fitBtn = el('button', { class: 'btn', text: 'Fit to coverage' });
  const resetBtn = el('button', { class: 'btn', text: 'Reset view' });
  const pngBtn = el('button', { class: 'btn', text: 'PNG' });
  const diffBtn = el('button', { class: 'btn', text: 'Show difference', title: 'Preview selected − overlay without adding it to the workspace' });
  const previewName = el('input', { class: 'name-input', attrs: { type: 'text', 'aria-label': 'Name for the new dataset' } });
  const previewBar = el('div', { class: 'preview-bar', attrs: { role: 'status' } });
  const plot = el('div', { class: 'main-plot' }) as unknown as PlotlyHTMLElement;
  const readout = el('div', { class: 'readout', attrs: { 'aria-live': 'off' } });
  const legend = el('div', { class: 'plot-legend' });
  const bandLegend = el('div', { class: 'band-legend' });
  const notice = el('div', { class: 'view-notice' });
  const secH = el('div', { class: 'section-plot' }) as unknown as PlotlyHTMLElement;
  const secV = el('div', { class: 'section-plot' }) as unknown as PlotlyHTMLElement;
  const secHint = el('p', { class: 'muted section-hint', text: 'Click the view to set a cross-section marker.' });
  const empty = el('div', { class: 'viewer-empty' }, [
    el('p', { text: 'Load an IES file to begin.' }),
    el('p', { class: 'muted', text: 'Drop IES files anywhere on this page, or use “Open IES files…”.' }),
  ]);
  const body = el('div', { class: 'viewer-body' }, [
    previewBar,
    el('div', { class: 'toolbar' }, [modeSel, scaleSel, levelsSel, levelsInput, fitBtn, resetBtn, pngBtn, diffBtn]),
    levelsMsg,
    el('p', { class: 'view-caption', text: 'As seen from the lamp, looking forward: H positive to the right, V positive up.' }),
    el('div', { class: 'screen' }, [plot, el('div', { class: 'below-plot' }, [readout, bandLegend, legend]), notice]),
    el('h3', { text: 'Cross-sections' }),
    secHint,
    el('div', { class: 'sections' }, [secH, secV]),
  ]);
  root.replaceChildren(el('h2', { text: 'Viewer', class: 'sr-only' }), empty, body);

  let current: Shown | null = null;

  modeSel.addEventListener('change', () => store.setView({ mode: modeSel.value as 'contour' | 'heatmap' }));
  scaleSel.addEventListener('change', () => store.setView({ scale: scaleSel.value as IntensityScale }));
  levelsSel.addEventListener('change', () => {
    const mode = levelsSel.value as 'auto' | 'custom';
    if (mode === 'custom') applyCustom();
    else store.setView({ levelsMode: 'auto' });
  });
  const applyCustom = () => {
    const { levels, invalid } = parseLevels(levelsInput.value);
    levelsMsg.textContent = invalid.length ? `Ignored (not positive numbers): ${invalid.join(', ')}` : '';
    store.setView({ levelsMode: 'custom', customLevels: levels });
  };
  levelsInput.addEventListener('change', applyCustom);
  levelsInput.addEventListener('keydown', (e) => e.key === 'Enter' && applyCustom());
  fitBtn.addEventListener('click', () => {
    if (!current) return;
    const c = current.ds.coverage;
    void Plotly.relayout(plot, { 'xaxis.range': [c.hMin, c.hMax], 'yaxis.range': [c.vMin, c.vMax] });
  });
  resetBtn.addEventListener('click', () => {
    if (!current) return;
    const f = frameOf(current.ds);
    void Plotly.relayout(plot, { 'xaxis.range': [f.hMin, f.hMax], 'yaxis.range': [f.vMin, f.vMax] });
  });
  pngBtn.addEventListener('click', () => {
    if (!current) return;
    const mode = store.getState().view.mode === 'contour' ? 'contours' : 'false-colour';
    void Plotly.downloadImage(plot, {
      format: 'png',
      filename: `${baseName(current.name)}-${mode}`,
      width: plot.clientWidth,
      height: plot.clientHeight,
    });
  });
  diffBtn.addEventListener('click', () => {
    const st = store.getState();
    const a = st.entries.find((e) => e.key === st.selectedKey)?.dataset;
    const b = st.entries.find((e) => e.key === st.overlayKey)?.dataset;
    if (!a || !b) return;
    try {
      store.setPreview(subtract(a, b));
      levelsMsg.textContent = '';
    } catch (e) {
      levelsMsg.textContent = `Cannot show the difference. ${messageText(toUserMessage(e))}`;
    }
  });

  // ── Read-out (full-resolution sample(), not the plot's interpolation) ─
  const showReadout = (p: { h: number; v: number } | null) => {
    if (!current || !p) {
      readout.textContent = 'Hover the plot to read values. Click to set a cross-section; drag to zoom.';
      return;
    }
    const lr = (x: number, n: string, q: string) => (Math.abs(x) < 0.05 ? '0.0°' : `${Math.abs(x).toFixed(1)}°${x < 0 ? n : q}`);
    let text = `${fmtValue(current.kind, sample(current.ds, p.h, p.v))} at ${lr(p.h, 'L', 'R')}, ${lr(p.v, 'D', 'U')}`;
    if (current.ov) text += `   overlay ${fmtValue(current.ov.kind as Kind, sample(current.ov, p.h, p.v))}`;
    readout.textContent = text;
  };
  plot.addEventListener('mousemove', (e) => showReadout(eventToData(plot, e)));
  plot.addEventListener('mouseleave', () => showReadout(null));

  // ── Click (not drag) sets the cross-section marker ──────────────────
  let down: { x: number; y: number } | null = null;
  plot.addEventListener('pointerdown', (e) => (down = { x: e.clientX, y: e.clientY }), true);
  // Plotly captures pointerup on its own drag cover, but 'click' still reaches the plot.
  plot.addEventListener(
    'click',
    (e) => {
      if (!down || !current) return;
      const moved = Math.hypot(e.clientX - down.x, e.clientY - down.y);
      down = null;
      if (moved > 4) return;
      const p = eventToData(plot, e);
      if (!p) return;
      // Evaluate tab: a click on an element selects it (table and overlay); elsewhere it sets the section marker
      const st = store.getState();
      const ev = st.panelTab === 'evaluate' ? currentEvaluation(st) : null;
      const hit = ev ? nearestElement(ev.result, p.h, p.v, 0.4) : null;
      if (hit) store.setEvaluate({ selected: hit === st.evaluate.selected ? null : hit });
      else store.setMarker(p);
    },
    true,
  );

  const sectionFigure = (s: Section, o: Section | null, markerAt: number, kind: Kind, logAxis: boolean, names: { ds: string; ov: string }) => {
    const c = themeColors();
    const y = (vals: number[]) => vals.map((x) => (Number.isFinite(x) && (!logAxis || x > 0) ? x : null));
    const data: object[] = [
      { type: 'scatter', mode: 'lines', x: s.angles, y: y(s.values), name: names.ds, line: { color: c.line, width: 1.5 } },
    ];
    if (o) data.push({ type: 'scatter', mode: 'lines', x: o.angles, y: y(o.values), name: names.ov, line: { color: OVERLAY_COLOR, width: 1.5, dash: 'dash' } });
    const other = s.axis === 'H' ? 'V' : 'H';
    const unit = unitFor(kind);
    const shapes: object[] = [
      { type: 'line', xref: 'x', yref: 'paper', x0: markerAt, x1: markerAt, y0: 0, y1: 1, line: { color: MARKER_COLOR, width: 1, dash: 'dot' } },
    ];
    if (kind === 'difference') shapes.push({ type: 'line', xref: 'paper', yref: 'y', x0: 0, x1: 1, y0: 0, y1: 0, line: { color: c.fg, width: 1 } });
    if (kind === 'ratio') shapes.push({ type: 'line', xref: 'paper', yref: 'y', x0: 0, x1: 1, y0: 1, y1: 1, line: { color: c.fg, width: 1 } });
    return {
      data,
      layout: {
        title: { text: `${kind === 'intensity' ? 'I' : kind} vs ${s.axis} at ${other} = ${fmtDeg(s.at)}`, font: { size: 13 } },
        margin: { l: 60, r: 10, t: 34, b: 40 },
        height: 230,
        showlegend: false,
        paper_bgcolor: 'rgba(0,0,0,0)',
        plot_bgcolor: 'rgba(0,0,0,0)',
        font: { color: c.fg, size: 11, family: PLOT_FONT },
        xaxis: { title: { text: `${s.axis} (°)` }, gridcolor: c.grid, zeroline: false },
        yaxis: {
          title: { text: unit || kind },
          type: logAxis ? 'log' : 'linear',
          gridcolor: c.grid,
          rangemode: kind === 'intensity' && !logAxis ? 'tozero' : 'normal',
        },
        shapes,
        hovermode: 'x',
      },
    };
  };

  return {
    render(state) {
      const entry = state.entries.find((e) => e.key === state.selectedKey);
      const ovEntry = state.entries.find((e) => e.key === state.overlayKey);
      const previewDs = state.preview?.dataset ?? null;
      const ds = previewDs ?? entry?.dataset ?? null;
      if (!ds) {
        current = null;
        empty.hidden = false;
        body.hidden = true;
        Plotly.purge(plot);
        Plotly.purge(secH);
        Plotly.purge(secV);
        return;
      }
      empty.hidden = true;
      body.hidden = false;
      const kind = ds.kind as Kind;
      // An overlay is drawn only on a dataset of the same kind (contour levels must mean the same thing)
      // A rotation preview compares against the dataset before rotation; otherwise the chosen overlay
      const compare = state.preview?.compareTo ?? null;
      const ovCandidate = compare ?? ovEntry?.dataset ?? null;
      const ovLabel = compare ? `${compare.name} (before rotation)` : `${ovEntry?.name ?? ''} (overlay)`;
      const ov = ovCandidate && ovCandidate.kind === ds.kind && ovCandidate !== ds ? ovCandidate : null;
      current = { ds, kind, name: ds.name, ov, ovName: ovLabel, isPreview: !!previewDs };
      const view = state.view;
      const sc = screenColors();
      // Main plot sits on the dark screen: ink colours instead of page text colours
      const c = { ...themeColors(), fg: sc.ink, muted: sc.dim, grid: sc.grid };

      // Preview banner
      previewBar.hidden = !previewDs;
      if (previewDs) {
        previewName.value = previewDs.name;
        previewBar.replaceChildren(
          el('strong', { text: 'Preview' }),
          el('span', { text: ` ${kindText(kind)}, not in the workspace yet. Name:` }),
          previewName,
          el('button', {
            class: 'btn primary',
            text: 'Create dataset',
            on: { click: () => store.addDerived(previewDs, previewName.value) },
          }),
          el('button', { class: 'btn', text: 'Close preview', on: { click: () => store.setPreview(null) } }),
        );
      }

      // Toolbar state
      const scale = displayScaleFor(kind, view.scale);
      modeSel.value = view.mode;
      scaleSel.value = scale;
      scaleSel.disabled = kind !== 'intensity';
      scaleSel.title = kind === 'intensity' ? '' : kind === 'ratio' ? 'Ratios are always shown on a log scale centred on 1' : 'Shown on a linear scale';
      levelsSel.value = kind === 'intensity' ? view.levelsMode : 'auto';
      levelsSel.disabled = kind !== 'intensity';
      levelsInput.hidden = kind !== 'intensity' || view.levelsMode !== 'custom';
      if (view.levelsMode === 'auto' && !levelsMsg.textContent?.startsWith('Cannot')) levelsMsg.textContent = '';
      // Offered only when A − B is allowed: both intensity or difference
      const signed = (k: string | undefined) => k === 'intensity' || k === 'difference';
      const ovSelected = !!ovEntry?.dataset && !!entry?.dataset && !previewDs && signed(entry.dataset.kind) && signed(ovEntry.dataset.kind);
      diffBtn.hidden = !ovSelected;
      diffBtn.textContent = ovSelected ? `Show difference (${entry!.name} − ${ovEntry!.name})` : 'Show difference';

      const dg = grid(ds, scale);
      const og = ov ? grid(ov, scale) : null;
      const range = valueRange(ds.values);
      let levels = kind === 'intensity' && view.levelsMode === 'custom' ? view.customLevels : [];
      if (!levels.length) {
        levels = levelsForKind(kind, range, scale);
        if (kind === 'intensity' && view.levelsMode === 'custom') levelsMsg.textContent ||= 'No custom levels entered; showing automatic levels.';
      }
      if (scale === 'log') levels = levels.filter((l) => l > 0);
      const lv = levels.map((l) => toDisplay(l, scale));

      const data: object[] = [];
      // Colour range and scale per kind
      let zmin: number;
      let zmax: number;
      let colorscale: unknown;
      const colorbar: Record<string, unknown> = { title: { text: unitFor(kind) || kind }, thickness: 14 };
      if (kind === 'difference') {
        ({ zmin, zmax } = divergingRange(range));
        colorscale = DIVERGING;
      } else if (kind === 'ratio') {
        ({ zmin, zmax } = ratioLogRange(range));
        colorscale = DIVERGING;
        const ticks = [0.01, 0.02, 0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10, 20, 50, 100].filter((t) => Math.log10(t) >= zmin - 1e-9 && Math.log10(t) <= zmax + 1e-9);
        colorbar['tickvals'] = ticks.map(Math.log10);
        colorbar['ticktext'] = ticks.map(String);
        colorbar['title'] = { text: 'ratio' };
      } else if (kind === 'mask') {
        zmin = 0;
        zmax = 1;
        colorscale = maskScale(c.line);
        colorbar['tickvals'] = [0.25, 0.75];
        colorbar['ticktext'] = ['0 outside', '1 inside'];
        colorbar['title'] = { text: 'mask' };
      } else if (view.mode === 'heatmap') {
        zmax = dg.zmax;
        zmin = scale === 'log' ? Math.max(dg.zmin, zmax - 5) : Math.min(0, dg.zmin);
        colorscale = SCREEN_RAMP;
        if (scale === 'log') {
          const ticks = decadeTicks(10 ** zmin, 10 ** zmax);
          colorbar['tickvals'] = ticks.map(Math.log10);
          colorbar['ticktext'] = ticks.map(fmtCd);
        }
      } else {
        zmin = lv.length ? lv[0]! : 0;
        zmax = lv.length > 1 ? lv[lv.length - 1]! : zmin + 1;
        colorscale = SCREEN_RAMP;
      }
      const bands = kind === 'intensity' && view.mode === 'contour' && levels.length > 0;
      const bandCols = bands ? bandColors(levels.length + 1) : [];
      if (bands) {
        // Whole coverage, plus a sharper layer over the framed (lit) area on top
        const fr = frameOf(ds);
        const boxes = fr === ds.coverage ? [ds.coverage] : [ds.coverage, fr];
        for (const box of boxes) {
          const bg = bandGrid(ds, levels, box);
          data.push({
            type: 'heatmap', x: bg.h, y: bg.v, z: bg.z, colorscale: bandScale(bandCols), zmin: -0.5, zmax: levels.length + 0.5,
            zauto: false, zsmooth: false, hoverinfo: 'skip', showscale: false, name: ds.name,
          });
        }
      }
      bandLegend.hidden = !bands;
      bandLegend.replaceChildren(
        ...levels.map((l, i) => el('span', {}, [el('i', { attrs: { style: `background:${bandCols[i + 1]}` } }), `≥${fmtCd(l)} cd`])),
      );

      const heat = view.mode === 'heatmap' || kind === 'mask';
      if (heat) {
        data.push({
          type: 'heatmap', x: dg.h, y: dg.v, z: dg.z, colorscale, zmin, zmax, zauto: false,
          zsmooth: false, hoverinfo: 'skip', colorbar, name: ds.name,
        });
      }
      if (!heat || kind === 'mask') {
        // Contour lines computed in core, drawn as plain lines
        lv.forEach((l, i) => {
          const { x, y } = levelLines(dg, l);
          let color: string;
          let width = 1.6;
          if (kind === 'difference' || kind === 'ratio') {
            const centre = 0; // zero difference, or ratio 1 (log10 1 = 0)
            color = Math.abs(l - centre) < 1e-12 ? c.fg : l > centre ? POSITIVE_LINE : NEGATIVE_LINE;
            if (Math.abs(l - centre) < 1e-12) width = 2.6;
          } else if (kind === 'mask') {
            color = c.fg;
          } else {
            color = 'rgba(0,0,0,0.35)';
            width = 0.8;
          }
          data.push({ type: 'scatter', mode: 'lines', x, y, line: { color, width }, hoverinfo: 'skip', showlegend: false, name: fmtValue(kind, levels[i]!) });
        });
        if (lv.length && kind !== 'mask' && !bands) {
          const cb = { ...colorbar };
          if (kind === 'intensity') {
            cb['tickvals'] = lv;
            cb['ticktext'] = levels.map(fmtCd);
          } else if (kind === 'difference') {
            cb['tickvals'] = lv;
            cb['ticktext'] = levels.map((l) => (l > 0 ? `+${fmtCd(l)}` : fmtCd(l)));
          }
          data.push({
            type: 'scatter', mode: 'markers', x: [null], y: [null], hoverinfo: 'skip', showlegend: false,
            marker: { color: [zmin], cmin: zmin, cmax: zmax, colorscale, showscale: true, colorbar: cb },
          });
        }
      }
      if (og) {
        for (const l of lv) {
          const { x, y } = levelLines(og, l);
          data.push({ type: 'scatter', mode: 'lines', x, y, line: { color: OVERLAY_COLOR, width: 1.6, dash: 'dash' }, hoverinfo: 'skip', showlegend: false });
        }
      }
      // Cut-off tab: trace points, fitted segments, elbow and scan line (the comparison dataset dashed)
      if (state.panelTab === 'cutoff' && kind === 'intensity') {
        const subj = cutoffSubjects(state);
        const sets: Array<{ d: PhotometricDataset; dash: string; color: string }> = [];
        if (subj.main) sets.push({ d: subj.main, dash: 'solid', color: c.fg });
        if (subj.other) sets.push({ d: subj.other, dash: 'dash', color: OVERLAY_COLOR });
        for (const { d, dash, color } of sets) {
          const a = analyse(d, state.cutoff);
          const pts = a.trace.points.filter((p) => Number.isFinite(p.v));
          data.push({
            type: 'scatter', mode: 'markers', x: pts.map((p) => p.h), y: pts.map((p) => p.v), hoverinfo: 'skip', showlegend: false,
            marker: { size: 5, color, symbol: dash === 'solid' ? 'circle' : 'circle-open' },
          });
          if (a.trace.fit) {
            const seg = fitSegments(a.trace.fit, a.settings.traffic, a.settings.hMin, a.settings.hMax);
            for (const line of [seg.horizontal, seg.shoulder]) {
              data.push({ type: 'scatter', mode: 'lines', x: line.map((q) => q[0]), y: line.map((q) => q[1]), hoverinfo: 'skip', showlegend: false, line: { color: MARKER_COLOR, width: 2, dash } });
            }
            data.push({
              type: 'scatter', mode: 'markers', x: [a.trace.fit.elbow.h], y: [a.trace.fit.elbow.v], hoverinfo: 'skip', showlegend: false,
              marker: { size: 11, color: MARKER_COLOR, symbol: 'x-thin', line: { width: 2, color: MARKER_COLOR } },
            });
          }
        }
        if (subj.main) {
          const a = analyse(subj.main, state.cutoff);
          data.push({
            type: 'scatter', mode: 'lines', hoverinfo: 'skip', showlegend: false,
            x: [a.settings.scanH, a.settings.scanH], y: [a.settings.vMin, a.settings.vMax], line: { color: c.muted, width: 1, dash: 'dot' },
          });
        }
      }
      // Evaluate tab: every element coloured by status; the selected one thicker and labelled
      const ev = state.panelTab === 'evaluate' ? currentEvaluation(state) : null;
      if (ev) {
        const colour = { pass: '#2b8a3e', fail: '#c92a2a', 'not-evaluated': '#868e96' } as const;
        for (const e of ev.result.elements) {
          const o = geometryOutline(e.geometry);
          if (!o.h.length) continue;
          const sel = e.name === state.evaluate.selected;
          const col = colour[e.status];
          const single = o.h.length === 1;
          data.push({
            type: 'scatter', mode: single ? (sel ? 'markers+text' : 'markers') : sel ? 'lines+text' : 'lines',
            x: o.h, y: o.v, hoverinfo: 'skip', showlegend: false,
            text: sel ? [e.name, ...Array(o.h.length - 1).fill('')] : undefined, textposition: 'top right', textfont: { color: col, size: 12 },
            line: { color: col, width: sel ? 3.5 : 1.8, dash: e.type === 'global' ? 'dot' : 'solid' },
            marker: { color: col, size: sel ? 13 : 8, symbol: e.type === 'global' ? 'star' : 'circle', line: { color: sel ? c.fg : col, width: sel ? 2 : 0 } },
            fill: e.geometry.kind === 'zone' ? 'toself' : 'none',
            fillcolor: e.geometry.kind === 'zone' ? `${col}${sel ? '33' : '14'}` : undefined,
          });
          if (!single && e.geometry.kind === 'point' && e.geometry.radius > 0) {
            data.push({ type: 'scatter', mode: 'markers', x: [e.geometry.h], y: [e.geometry.v], hoverinfo: 'skip', showlegend: false, marker: { color: col, size: sel ? 10 : 6 } });
          }
        }
      }
      const cov = ds.coverage;
      data.push({
        type: 'scatter', mode: 'lines', hoverinfo: 'skip', showlegend: false,
        x: [cov.hMin, cov.hMax, cov.hMax, cov.hMin, cov.hMin],
        y: [cov.vMin, cov.vMin, cov.vMax, cov.vMax, cov.vMin],
        line: { color: c.muted, width: 1, dash: 'dot' },
      });

      const m = view.marker;
      const fr = frameOf(ds);
      // 1° H = 1° V, except for wide, flat beams (low beams): stretch V so the frame is at most ~2.2 : 1, like an aiming screen
      const frH = fr.hMax - fr.hMin || 1, frV = fr.vMax - fr.vMin || 1;
      const vStretch = Math.max(1, frH / frV / 2.2);
      // Height follows the framed aspect, so wide, flat beams don't leave empty screen. Set on the element too:
      // with only layout.height, the container can collapse to 0 px on a re-render and the plot spills over the panel below.
      const plotH = Math.round(Math.min(560, Math.max(300, ((plot.clientWidth || 800) - 72) * ((frV * vStretch) / frH) + 56)));
      plot.style.height = `${plotH}px`;
      const layout = {
        uirevision: previewDs ? `preview:${entry?.key ?? ''}` : (entry?.key ?? ''),
        margin: { l: 56, r: 16, t: 12, b: 44 },
        height: plotH,
        paper_bgcolor: sc.bg,
        plot_bgcolor: sc.bg,
        font: { color: sc.ink, size: 12, family: PLOT_FONT },
        showlegend: false,
        hovermode: false,
        dragmode: 'zoom',
        xaxis: {
          title: { text: 'H' }, range: [fr.hMin, fr.hMax], ...angleTicks(cov.hMin, cov.hMax, fr.hMax - fr.hMin, 'L', 'R'), tickfont: { family: sc.mono, size: 11 },
          gridcolor: sc.grid, zeroline: false, showline: false, constrain: 'domain',
        },
        yaxis: {
          title: { text: 'V' }, range: [fr.vMin, fr.vMax], ...angleTicks(cov.vMin, cov.vMax, fr.vMax - fr.vMin, 'D', 'U'), tickfont: { family: sc.mono, size: 11 },
          gridcolor: sc.grid, zeroline: false, showline: false, scaleanchor: 'x', scaleratio: vStretch, constrain: 'domain',
        },
        shapes: [
          // H-V axes, dashed, as in HSPRevaluate
          // Lines span the data coverage, so they stay inside the plot when the aspect lock shrinks it
          { type: 'line', x0: 0, x1: 0, y0: cov.vMin, y1: cov.vMax, layer: 'above', line: { color: sc.axis, width: 1, dash: 'dash' } },
          { type: 'line', x0: cov.hMin, x1: cov.hMax, y0: 0, y1: 0, layer: 'above', line: { color: sc.axis, width: 1, dash: 'dash' } },
          ...(m
            ? [
                { type: 'line', x0: m.h, x1: m.h, y0: cov.vMin, y1: cov.vMax, layer: 'above', line: { color: MARKER_COLOR, width: 1.2 } },
                { type: 'line', x0: cov.hMin, x1: cov.hMax, y0: m.v, y1: m.v, layer: 'above', line: { color: MARKER_COLOR, width: 1.2 } },
              ]
            : []),
        ],
      };
      void Plotly.react(plot, data, layout, {
        responsive: true,
        displaylogo: false,
        scrollZoom: true,
        modeBarButtonsToRemove: ['select2d', 'lasso2d', 'toImage', 'autoScale2d'],
      });

      legend.replaceChildren(
        ...[
          el('span', { class: 'leg leg-solid', text: `${ds.name}${previewDs ? ' (preview)' : ''}` }),
          ov ? el('span', { class: 'leg leg-dash', text: ovLabel }) : null,
          kind === 'difference' ? el('span', { class: 'leg leg-zero', text: 'zero line' }) : null,
          state.panelTab === 'cutoff' && kind === 'intensity' ? el('span', { class: 'leg leg-cut', text: 'cut-off trace, fit and elbow (×); dotted: scan H' }) : null,
          ev ? el('span', { class: 'leg leg-eval', text: 'regulation elements: green pass, red fail, grey not evaluated (click to select)' }) : null,
          el('span', { class: 'leg leg-cov', text: 'data coverage' }),
        ].filter((n): n is HTMLSpanElement => n !== null),
      );
      const notes: string[] = [];
      if (dg.downsampled || og?.downsampled) {
        const every = (n: number) => (n === 1 ? 'every' : `every ${n}${n === 2 ? 'nd' : n === 3 ? 'rd' : 'th'}`);
        notes.push(
          `Display downsampled for speed: drawing ${every(dg.stride.h)} H and ${every(dg.stride.v)} V grid line${og?.downsampled ? ' (overlay downsampled too)' : ''}. Read-out, sections and exports use the full data.`,
        );
      }
      if (kind === 'intensity' && scale === 'log' && dg.floor !== null) notes.push(`Log scale: values ≤ 0 are drawn at ${dg.floor.toPrecision(2)} cd (display only).`);
      if (kind === 'difference') notes.push('Red: first dataset higher; blue: lower. The heavy line is zero.');
      if (kind === 'ratio') notes.push('Log colour scale centred on 1: red above 1, blue below. The heavy line is 1.');
      const article = (k: string) => (/^[aeiou]/.test(k) ? `an ${k}` : `a ${k}`);
      if (ovCandidate && !ov && ovCandidate !== ds) notes.push(`Overlay "${ovCandidate.name}" is hidden: it is ${article(ovCandidate.kind)}, this view shows ${article(kind)}.`);
      notes.push('Areas without data are left empty.');
      notice.textContent = notes.join(' ');
      showReadout(null);

      if (m) {
        secHint.hidden = true;
        const names = { ds: ds.name, ov: ovLabel };
        const logAxis = kind === 'intensity' && scale === 'log';
        const fh = sectionFigure(hSection(ds, m.v), ov ? hSection(ov, m.v) : null, m.h, kind, logAxis, names);
        const fv = sectionFigure(vSection(ds, m.h), ov ? vSection(ov, m.h) : null, m.v, kind, logAxis, names);
        const cfg = { responsive: true, displaylogo: false, modeBarButtonsToRemove: ['select2d', 'lasso2d'] };
        void Plotly.react(secH, fh.data, fh.layout, cfg);
        void Plotly.react(secV, fv.data, fv.layout, cfg);
      } else {
        secHint.hidden = false;
        Plotly.purge(secH);
        Plotly.purge(secV);
      }
    },
  };
}

function kindText(kind: Kind): string {
  return kind === 'intensity' ? 'Intensity (cd)' : kind === 'difference' ? 'Difference (signed cd)' : kind === 'ratio' ? 'Ratio (no unit)' : 'Mask (0/1)';
}
