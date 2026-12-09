/*
 * Генерация G-code из штрихов страницы.
 */
(function (root) {
  'use strict';

  /** Удаляет почти совпадающие соседние точки */
  /** Убирает точки, лежащие почти на прямой (отклонение < eps мм) — меньше коротких отрезков, плавнее ход */
  function rdp(pts, eps) {
    if (pts.length < 3) return pts;
    const keep = new Uint8Array(pts.length); keep[0] = keep[pts.length - 1] = 1;
    const st = [[0, pts.length - 1]];
    while (st.length) {
      const [a, b] = st.pop();
      const [ax, ay] = pts[a], [bx, by] = pts[b];
      const dx = bx - ax, dy = by - ay, L = Math.hypot(dx, dy);
      let md = 0, mi = -1;
      for (let i = a + 1; i < b; i++) {
        const d = L ? Math.abs(dy * (pts[i][0] - ax) - dx * (pts[i][1] - ay)) / L : Math.hypot(pts[i][0] - ax, pts[i][1] - ay);
        if (d > md) { md = d; mi = i; }
      }
      if (md > eps && mi > 0) { keep[mi] = 1; st.push([a, mi], [mi, b]); }
    }
    return pts.filter((p, i) => keep[i]);
  }

  function simplify(stroke, minSeg) {
    if (stroke.length < 2) return stroke.slice();
    stroke = rdp(stroke, 0.02);
    const out = [stroke[0]];
    for (let i = 1; i < stroke.length; i++) {
      const p = stroke[i], q = out[out.length - 1];
      if (Math.hypot(p[0] - q[0], p[1] - q[1]) >= minSeg || i === stroke.length - 1) out.push(p);
    }
    if (out.length === 2 && Math.hypot(out[0][0] - out[1][0], out[0][1] - out[1][1]) < 1e-9) out[1] = [out[1][0] + minSeg * 0.5, out[1][1]];
    return out;
  }

  /** Жадная оптимизация порядка штрихов (ближайший сосед, с разворотом штриха) */
  function optimizeOrder(strokes, start) {
    const left = strokes.slice();
    const res = [];
    let cur = start || [0, 0];
    while (left.length) {
      let best = 0, bestD = Infinity, rev = false;
      for (let i = 0; i < left.length; i++) {
        const s = left[i];
        const a = s[0], b = s[s.length - 1];
        const da = (a[0] - cur[0]) ** 2 + (a[1] - cur[1]) ** 2;
        if (da < bestD) { bestD = da; best = i; rev = false; }
        const db = (b[0] - cur[0]) ** 2 + (b[1] - cur[1]) ** 2;
        if (db < bestD) { bestD = db; best = i; rev = true; }
        if (bestD === 0) break;
      }
      let s = left.splice(best, 1)[0];
      if (rev) s = s.slice().reverse();
      res.push(s);
      cur = s[s.length - 1];
    }
    return res;
  }

  /**
   * Перевод координат страницы (мм, Y вниз от верхнего края) в координаты станка.
   * cfg: pageW, pageH, offsetX, offsetY, rotation (0/90/180/270), mirrorX, mirrorY
   * offsetX/offsetY — где на столе находится левый нижний угол (по габариту) тетради.
   */
  function makeTransform(cfg) {
    const W = cfg.pageW, H = cfg.pageH;
    const r = ((cfg.rotation || 0) % 360 + 360) % 360;
    const rot = (u, v) => {
      switch (r) {
        case 90: return [-v, u];
        case 180: return [-u, -v];
        case 270: return [v, -u];
        default: return [u, v];
      }
    };
    const corners = [[0, 0], [W, 0], [W, H], [0, H]].map(([u, v]) => rot(u, v));
    const minX = Math.min(...corners.map(c => c[0])), minY = Math.min(...corners.map(c => c[1]));
    const bw = Math.max(...corners.map(c => c[0])) - minX;
    const bh = Math.max(...corners.map(c => c[1])) - minY;
    const fn = ([x, y]) => {
      const [rx, ry] = rot(x, H - y);
      let X = rx - minX, Y = ry - minY;
      if (cfg.mirrorX) X = bw - X;
      if (cfg.mirrorY) Y = bh - Y;
      return [X + (+cfg.offsetX || 0), Y + (+cfg.offsetY || 0)];
    };
    fn.bboxW = bw; fn.bboxH = bh;
    // обратное преобразование: станок → лист
    const unrot = (a, b) => {
      switch (r) {
        case 90: return [b, -a];
        case 180: return [-a, -b];
        case 270: return [-b, a];
        default: return [a, b];
      }
    };
    fn.inverse = ([X, Y]) => {
      X -= (+cfg.offsetX || 0); Y -= (+cfg.offsetY || 0);
      if (cfg.mirrorX) X = bw - X;
      if (cfg.mirrorY) Y = bh - Y;
      const [u, v] = unrot(X + minX, Y + minY);
      return [u, H - v];
    };
    return fn;
  }

  /** Точка старта ручки в координатах листа */
  function startOnPage(cfg) {
    return makeTransform(cfg).inverse([+cfg.startX || 0, +cfg.startY || 0]);
  }

  /**
   * Порядок письма на странице (координаты листа).
   * cfg.order: 'lines' — строка за строкой сверху вниз, слева направо (как пишет человек);
   *            'shortest' — кратчайший путь по всей странице; 'asis' — как сверстано.
   */
  function orderPage(page, cfg) {
    const start = startOnPage(cfg);
    const strokes = page.strokes.filter(s => s.length >= 1);
    const order = cfg.order || 'lines';
    if (order === 'shortest') return optimizeOrder(strokes, start);
    if (order === 'asis') { const r = strokes.slice(); r.lines = (page.lineOf || []).slice(); return r; }
    // по строкам: строки по возрастанию номера, внутри — по порядку письма слева направо;
    // штрих переворачиваем, если его конец ближе к ручке
    const lineOf = page.lineOf || [];
    const idx = strokes.map((s, i) => i);
    idx.sort((a, b) => (lineOf[a] || 0) - (lineOf[b] || 0) || a - b);
    const res = [];
    res.lines = [];                      // номер строки текста для каждого штриха (для «дописать строку и закончить»)
    let cur = start;
    for (const i of idx) {
      res.lines.push(lineOf[i] || 0);
      let st = page.strokes[i];
      const a = st[0], b = st[st.length - 1];
      if ((b[0] - cur[0]) ** 2 + (b[1] - cur[1]) ** 2 < (a[0] - cur[0]) ** 2 + (a[1] - cur[1]) ** 2 - 1e-9) st = st.slice().reverse();
      res.push(st);
      cur = st[st.length - 1];
    }
    return res;
  }

  function lines(txt) {
    return (txt || '').split('\n').map(l => l.replace(/\s+$/, '')).filter(l => l.length);
  }

  /**
   * Строит G-code для одной страницы.
   * Возвращает {code:[строки], stats:{draw, travel, lifts, time}, machineStrokes}
   */
  let grpSeq = 0;   // сквозной номер группы команд ручки
  function pageGcode(page, cfg, pageNo, totalPages) {
    const tf = makeTransform(cfg);
    const d = Math.max(0, Math.min(5, cfg.decimals ?? 2));
    const f = v => (+v.toFixed(d)).toString();
    const minSeg = cfg.minSegment || 0.05;

    const ordered = orderPage(page, cfg);
    const strokes = [], strokeLine = [];
    ordered.forEach((s, i) => {
      const m = simplify(s.map(tf), minSeg);
      if (m.length >= 2) { strokes.push(m); strokeLine.push(ordered.lines ? ordered.lines[i] : null); }
    });

    const out = [], meta = [];
    let cur = -1; // номер текущего штриха
    let pos = [+cfg.startX || 0, +cfg.startY || 0], down = false; // ручка стартует из точки старта
    // meta[i] — к какому штриху относится строка и опущена ли ручка после неё (для показа печати);
    // kind — 'up'/'down' (команды ручки, grp — номер группы) или 'travel' (холостой ход): их можно заменить на паузе
    let kind = null, grp = null;
    const push = (...ls) => { for (const l of ls) { out.push(l); meta.push({ page: pageNo - 1, stroke: cur, pen: down, line: cur >= 0 && cur < strokeLine.length ? strokeLine[cur] : null, kind, grp }); } };
    const pushK = (k, ls) => { kind = k; grp = k === 'travel' ? null : ++grpSeq; push(...ls); kind = null; grp = null; };
    const sub = t => t.replace(/\{page\}/g, pageNo).replace(/\{pages\}/g, totalPages);
    push(`; --- Страница ${pageNo} из ${totalPages} ---`);
    let draw = 0, travel = 0, lifts = 0;
    const travelCmd = cfg.travelG0 ? 'G0' : 'G1';
    const penUp = lines(sub(cfg.penUp)), penDown = lines(sub(cfg.penDown));

    // Поднимаем ручку в начале страницы
    pushK('up', penUp);
    // продолжение прерванной печати: первые n штрихов этой страницы уже написаны
    const skip = cfg.skipFor && cfg.skipFor.page === pageNo - 1 ? Math.max(0, cfg.skipFor.n | 0) : 0;
    strokes.forEach((s, si) => {
      if (si < skip) return;
      cur = si;
      const a = s[0];
      const gap = Math.hypot(a[0] - pos[0], a[1] - pos[1]);
      let needF = false;
      if (down && gap <= (cfg.joinDistance || 0)) {
        // следующий штрих начинается рядом — рисуем, не поднимая ручку
        if (gap > 0) { draw += gap; push(`G1 X${f(a[0])} Y${f(a[1])}`); }
      } else {
        if (down) { down = false; pushK('up', penUp); }
        travel += gap;
        pushK('travel', [`${travelCmd} X${f(a[0])} Y${f(a[1])}${cfg.travelG0 ? '' : ' F' + cfg.feedTravel}`]);
        down = true; pushK('down', penDown); lifts++;
        needF = true;
      }
      for (let i = 1; i < s.length; i++) {
        const p = s[i];
        draw += Math.hypot(p[0] - s[i - 1][0], p[1] - s[i - 1][1]);
        push(`G1 X${f(p[0])} Y${f(p[1])}${needF ? ' F' + cfg.feedDraw : ''}`);
        needF = false;
      }
      pos = s[s.length - 1];
    });
    cur = strokes.length;
    if (down) { down = false; pushK('up', penUp); }

    const time = draw / Math.max(1, cfg.feedDraw) + travel / Math.max(1, cfg.feedTravel) + lifts * 2 * (cfg.penDelay || 0) / 60;
    return { code: out, meta, stats: { draw, travel, lifts, time, strokes: strokes.length }, machineStrokes: strokes };
  }

  /** Полная программа: несколько страниц с паузами между ними */
  function program(pages, cfg, which) {
    const total = pages.length;
    const list = which == null ? pages.map((p, i) => i) : Array.isArray(which) ? which : [which];
    const out = [], meta = [];
    const none = n => { while (meta.length < n) meta.push({ page: -1, stroke: -1, pen: false }); };
    const hdr = t => lines(t.replace(/\{startX\}/g, +cfg.startX || 0).replace(/\{startY\}/g, +cfg.startY || 0).replace(/\{pages\}/g, total).replace(/\{page\}/g, list.length === 1 ? list[0] + 1 : 1));
    out.push('; Сгенерировано: Плоттер-конспект (формулы в G-code)');
    out.push(`; ${cfg.spread ? 'Разворот' : 'Лист'} ${cfg.pageW}x${cfg.pageH} мм, смещение X${cfg.offsetX} Y${cfg.offsetY}, поворот ${cfg.rotation}°`);
    out.push(`; Ручка должна стоять в точке старта X${+cfg.startX || 0} Y${+cfg.startY || 0} (поднята)`);
    out.push(...hdr(cfg.header));
    const stats = { draw: 0, travel: 0, lifts: 0, time: 0, strokes: 0 };
    list.forEach((idx, k) => {
      const r = pageGcode(pages[idx], cfg, idx + 1, total);
      none(out.length);
      out.push(...r.code); meta.push(...r.meta);
      for (const key in stats) stats[key] += r.stats[key];
      if (k < list.length - 1) {
        out.push(...lines((cfg.betweenPages || '').replace(/\{startX\}/g, +cfg.startX || 0).replace(/\{startY\}/g, +cfg.startY || 0).replace(/\{page\}/g, idx + 1).replace(/\{next\}/g, idx + 2).replace(/\{pages\}/g, total)));
      }
    });
    // в конце — всегда поднять ручку и вернуться в точку дома
    none(out.length);
    out.push('; --- конец: ручку вверх и домой ---');
    none(out.length);
    const g = ++grpSeq;
    for (const l of lines(cfg.penUp)) { out.push(l); meta.push({ page: -1, stroke: -1, pen: false, kind: 'up', grp: g }); }
    out.push('G90', `G0 X${+cfg.startX || 0} Y${+cfg.startY || 0}`);
    none(out.length);
    out.push(...hdr(cfg.footer));
    none(out.length);
    return { text: out.join('\n') + '\n', lines: out, meta, stats };
  }

  root.PlotGcode = { pageGcode, program, makeTransform, simplify, optimizeOrder, orderPage, startOnPage };
})(typeof window !== 'undefined' ? window : globalThis);
