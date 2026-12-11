/*
 * Таблицы: строки текста вида  | ячейка | ячейка |  → рамка и сетка по клеткам тетради, текст и формулы в ячейках.
 *   <  — ячейка объединяется с ячейкой слева,  ^  — с ячейкой сверху.
 *   Строка |---|---| (из Markdown) пропускается. Знак | внутри текста — \|, внутри формулы $…$ — как есть.
 * Координаты результата — мм, X вправо, Y вниз от верха куска таблицы.
 */
(function (root) {
  'use strict';

  /** Одна строка таблицы → массив сырого текста ячеек (| внутри $…$ и \| — не разделители) */
  function splitRow(line) {
    const cells = [];
    let buf = '', math = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === '\\' && line[i + 1] === '|' && !math) { buf += '|'; i++; continue; }
      if (ch === '\\' && line[i + 1] === '$') { buf += '\\$'; i++; continue; }
      if (ch === '$') { math = !math; buf += ch; continue; }
      if (ch === '|' && !math) { cells.push(buf); buf = ''; continue; }
      buf += ch;
    }
    cells.push(buf);
    // всё до первой | и после последней — не ячейки (там могут быть только пробелы и метки выделения)
    const head = cells.shift(), tail = cells.length > 1 ? cells.pop() : '';
    if (cells.length) {
      cells[0] = (head.match(/[\uE000\uE001]/g) || []).join('') + cells[0];
      cells[cells.length - 1] += (tail.match(/[\uE000\uE001]/g) || []).join('');
      if (tail.replace(/[\uE000\uE001\s]/g, '')) cells.push(tail);   // строку закончили без | — последняя ячейка
    }
    return cells;
  }

  const keepRow = r => !r.every(c => /^\s*:?-{2,}:?\s*$/.test(c.replace(/[\uE000\uE001]/g, '')));
  const isRowLine = l => /^\|/.test(l.replace(/[\uE000\uE001]/g, '').trim());

  /**
   * Вынимает таблицы из текста: на месте каждой — строка [[таблица N]].
   * Возвращает { text, tables: [{ rows: [[текст ячейки]], marks: bool }] }
   */
  function extract(text) {
    const lines = text.split('\n'), out = [], tables = [];
    for (let i = 0; i < lines.length;) {
      if (!isRowLine(lines[i])) { out.push(lines[i++]); continue; }
      const raw = [];
      while (i < lines.length && isRowLine(lines[i])) raw.push(lines[i++]);
      const rows = raw.map(splitRow).filter(keepRow);   // без строк |---|---|
      // метки выделения из пропущенной строки |---| не теряем
      const lost = raw.filter(l => !rows.length || /^[\s|:\-\uE000\uE001]+$/.test(l)).join('').match(/[\uE000\uE001]/g) || [];
      if (lost.length && rows.length) rows[rows.length - 1][rows[rows.length - 1].length - 1] += lost.join('');
      out.push(`[[таблица ${tables.length}]]`);
      tables.push({ rows, raw: raw.map(l => ({ line: l, sep: !keepRow(splitRow(l)) })) });
    }
    return { text: out.join('\n'), tables };
  }

  /**
   * Сетка с объединениями. cells[r][c] = { origin: [r0, c0] }; у главной ячейки ещё spanR, spanC, src.
   */
  function grid(rows) {
    const C = Math.max(1, ...rows.map(r => r.length)), R = rows.length;
    const cells = [];
    for (let r = 0; r < R; r++) {
      cells.push([]);
      for (let c = 0; c < C; c++) {
        const raw = rows[r][c] ?? '';
        const t = raw.replace(/[\uE000\uE001]/g, '').trim();
        const self = () => ({ origin: [r, c], spanR: 1, spanC: 1, src: raw });
        let cell = null;
        if (t === '<' && c > 0) {
          const [r0, c0] = cells[r][c - 1].origin, o = cells[r0][c0];
          if (r0 === r) { o.spanC = c - c0 + 1; cell = { origin: [r0, c0] }; }
        } else if (t === '^' && r > 0) {
          const [r0, c0] = cells[r - 1][c].origin, o = cells[r0][c0];
          if (c === c0 && r0 + o.spanR === r) { o.spanR++; cell = { origin: [r0, c0] }; }
          else if (c > c0 && c < c0 + o.spanC && r0 + o.spanR - 1 === r) cell = { origin: [r0, c0] };
        }
        if (cell) {
          // метки выделения из служебной ячейки — к главной, чтобы не потерялись
          const m = raw.match(/[\uE000\uE001]/g);
          if (m) { const [r0, c0] = cell.origin; cells[r0][c0].tail = (cells[r0][c0].tail || '') + m.join(''); }
          cells[r].push(cell);
        } else cells[r].push(self());
      }
    }
    return { R, C, cells };
  }

  /**
   * Вёрстка таблицы.
   * t — { R, C, cells } (у главных ячеек .parts — куски текста: коробки в единицах шрифта, null = пробел)
   * env — { availW, cell, s (мм на единицу шрифта), slant (tg наклона), letterGap, wordGap (единицы шрифта), capHeight,
   *         hiddenRows: [строка не выделена целиком → её сетку не печатать] }
   * Возвращает { w, groups: [{ h, top: [верхняя линия], body: [остальная сетка], text: [текст] }], warnings }
   */
  function layout(t, env) {
    const { R, C, cells } = t;
    const cl = env.cell || 5, s = env.s, warnings = [];
    const pad = Math.max(1, cl * 0.3);
    const up = v => Math.ceil(v / cl - 1e-6) * cl;
    const origins = [];
    for (let r = 0; r < R; r++) for (let c = 0; c < C; c++) if (cells[r][c].spanR) origins.push(cells[r][c]);
    // ширины слов (мм при масштабе 1)
    const wordsOf = o => o.parts.filter(Boolean);
    const natW = o => {
      let w = 0, prev = null;
      for (const p of o.parts) { if (p) { w += (w ? (prev === null ? env.wordGap : env.letterGap) * s : 0) + p.w * s; } prev = p; }
      return w;
    };
    const minW = o => Math.max(0, ...wordsOf(o).map(p => p.w * s));
    const minCol = cl * 2;

    /** Ширины столбцов при масштабе текста k; null — не влезает даже по самым длинным словам */
    function widths(k) {
      const nat = new Array(C).fill(minCol), mn = new Array(C).fill(minCol);
      for (const o of origins) if (o.spanC === 1) {
        const c = o.origin[1];
        nat[c] = Math.max(nat[c], up(natW(o) * k + 2 * pad));
        mn[c] = Math.max(mn[c], up(minW(o) * k + 2 * pad));
      }
      // объединённые по горизонтали — добираем ширину последнему столбцу
      for (const o of origins) if (o.spanC > 1) {
        const c0 = o.origin[1], c1 = c0 + o.spanC - 1;
        const sum = a => a.slice(c0, c1 + 1).reduce((x, y) => x + y, 0);
        const needN = up(natW(o) * k + 2 * pad), needM = up(minW(o) * k + 2 * pad);
        if (sum(mn) < needM) mn[c1] += needM - sum(mn);
        if (sum(nat) < needN) nat[c1] += needN - sum(nat);
      }
      for (let c = 0; c < C; c++) nat[c] = Math.max(nat[c], mn[c]);
      const avail = Math.floor(env.availW / cl + 1e-6) * cl;
      const total = () => nat.reduce((x, y) => x + y, 0);
      // не влезает — сужаем самый широкий столбец, который ещё можно сузить (текст в нём перенесётся)
      while (total() > avail) {
        let best = -1;
        for (let c = 0; c < C; c++) if (nat[c] > mn[c] && (best < 0 || nat[c] > nat[best])) best = c;
        if (best < 0) return null;
        nat[best] -= cl;
      }
      return nat;
    }
    let k = 1, cw = widths(1);
    while (!cw && k > 0.3) { k *= 0.9; cw = widths(k); }
    if (!cw) { cw = new Array(C).fill(Math.max(cl, Math.floor(env.availW / C / cl) * cl)); }
    if (k < 1) warnings.push('Таблица не помещается по ширине — буквы в ней уменьшены.');
    const colX = [0];
    for (let c = 0; c < C; c++) colX.push(colX[c] + cw[c]);

    // перенос текста в ячейках по словам
    const lineH = (asc, desc) => Math.max(cl, up(Math.max(asc, env.capHeight) + desc + 2.4));   // сверху и снизу — не меньше ~1 мм до линий
    const minRow = lineH(env.capHeight, env.capHeight * 0.3);
    for (const o of origins) {
      const [r0, c0] = o.origin;
      const room = colX[c0 + o.spanC] - colX[c0] - 2 * pad;
      const lines = [];
      let cur = { items: [], w: 0 }, gapNext = null;
      for (const p of o.parts) {
        if (!p) { if (cur.items.length) gapNext = env.wordGap; continue; }
        const w = p.w * s * k;
        const g = cur.items.length ? (gapNext ?? env.letterGap) * s * k : 0;
        if (cur.items.length && cur.w + g + w > room + 0.01) { lines.push(cur); cur = { items: [], w: 0 }; }
        const x = cur.items.length ? cur.w + g : 0;
        cur.items.push({ b: p, x }); cur.w = x + w; gapNext = null;
      }
      if (cur.items.length || !lines.length) lines.push(cur);
      for (const ln of lines) {
        ln.asc = Math.max(0, ...ln.items.map(it => it.b.asc * s * k));
        ln.desc = Math.max(0, ...ln.items.map(it => it.b.desc * s * k));
        ln.h = ln.items.length ? lineH(ln.asc, ln.desc) : minRow;
      }
      o.lines = lines;
      o.needH = Math.max(minRow, lines.reduce((a, l) => a + l.h, 0));
      if (lines.length > 1 && lines.some(l => l.items.length === 1 && l.w > room + 0.01)) warnings.push('Слово не помещается в ячейку таблицы.');
    }
    // высоты строк
    const rh = new Array(R).fill(minRow);
    for (const o of origins) if (o.spanR === 1) rh[o.origin[0]] = Math.max(rh[o.origin[0]], o.needH);
    for (const o of origins) if (o.spanR > 1) {
      const r0 = o.origin[0], r1 = r0 + o.spanR - 1;
      const sum = rh.slice(r0, r1 + 1).reduce((x, y) => x + y, 0);
      if (sum < o.needH) rh[r1] += up(o.needH - sum);
    }
    const rowY = [0];
    for (let r = 0; r < R; r++) rowY.push(rowY[r] + rh[r]);

    // куски для переноса на другую страницу: границы строк, через которые не идёт объединённая ячейка
    const cuts = [0];
    for (let b = 1; b < R; b++) if (!origins.some(o => o.origin[0] < b && o.origin[0] + o.spanR > b)) cuts.push(b);
    cuts.push(R);
    const groupOf = r => { let g = 0; while (cuts[g + 1] <= r) g++; return g; };
    const groups = cuts.slice(0, -1).map((a, g) => ({ r0: a, r1: cuts[g + 1], y0: rowY[a], h: rowY[cuts[g + 1]] - rowY[a], top: [], body: [], text: [] }));

    // текст ячеек: по центру ячейки
    for (const o of origins) {
      const [r0, c0] = o.origin, G = groups[groupOf(r0)];
      const x0 = colX[c0], x1 = colX[c0 + o.spanC], y0 = rowY[r0] - G.y0, y1 = rowY[r0 + o.spanR] - G.y0;
      let y = y0 + Math.max(0, (y1 - y0 - o.needH) / 2);
      if (o.lines.length === 1) y = y0 + Math.max(0, (y1 - y0 - o.lines[0].h) / 2);
      for (const ln of o.lines) {
        const base = y + (ln.h - (ln.asc + ln.desc)) / 2 + ln.asc;
        const lx = x0 + Math.max(pad, (x1 - x0 - ln.w) / 2);
        for (const it of ln.items) {
          for (const st of it.b.strokes) G.text.push(st.map(([px, py]) => [lx + it.x + (px + py * slant(env)) * s * k, base - py * s * k]));
        }
        y += ln.h;
      }
    }

    // линии сетки: отрезки по клеткам, соседние — в одну линию
    const covered = (r, c) => cells[r][c].origin;
    const runs = (n, has) => {
      const out = [];
      let a = -1;
      for (let i = 0; i <= n; i++) {
        if (i < n && has(i)) { if (a < 0) a = i; } else if (a >= 0) { out.push([a, i]); a = -1; }
      }
      return out;
    };
    // печать выделенного: сетку куска рисуем, только если все его строки выделены целиком
    const hid = env.hiddenRows || [];
    groups.forEach(G => {
      const tag = hid.slice(G.r0, G.r1).some(Boolean) ? [[NaN, NaN]] : [];
      // горизонтальные: верх куска — отдельно (не рисуем, если кусок продолжает таблицу на той же странице)
      for (let b = G.r0; b <= G.r1; b++) {
        const has = c => b === G.r0 || b === G.r1 || covered(b, c)[0] === b;
        const y = rowY[b] - G.y0;
        for (const [a, e] of runs(C, has)) (b === G.r0 ? G.top : G.body).push([[colX[a], y], [colX[e], y]].concat(tag));
      }
      // вертикальные
      for (let b = 0; b <= C; b++) {
        const has = r => b === 0 || b === C || covered(r, b)[1] === b;
        for (const [a, e] of runs(G.r1 - G.r0, i => has(G.r0 + i))) G.body.push([[colX[b], rowY[G.r0 + a] - G.y0], [colX[b], rowY[G.r0 + e] - G.y0]].concat(tag));
      }
    });
    return { w: colX[C], groups, warnings };
  }
  const slant = env => env.slant || 0;

  root.PlotTable = { extract, grid, layout, splitRow };
})(typeof window !== 'undefined' ? window : globalThis);
