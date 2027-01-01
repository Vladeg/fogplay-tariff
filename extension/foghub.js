/* FogHub — исполнитель во вкладке cabinets (MAIN world).
   Менят ТОЛЬКО одно поле формы: «Цена для игрока в FH за час».
   Никаких галочек, никаких прямых запросов: значение пишется в поле и
   нажимается кнопка «Сохранить» — ровно как это делает человек. */
(function () {
  'use strict';
  let VERSION = '4.9.0';
  try { if (chrome.runtime && chrome.runtime.getManifest) VERSION = chrome.runtime.getManifest().version || VERSION; } catch (e) {}
  if (window.__fptFhReady) { return; }
  window.__fptFhReady = VERSION;

  const MSK_TZ = 'Europe/Moscow';
  const CMD_ATTR = 'data-fpt-cmd';
  const EVT_ATTR = 'data-fpt-evt';

  const PRICE_NAME = 'Pc[streaming_price]';
  const PRICE_ID = 'pc-streaming_price';
  const SITE_MIN = 30;      /* минимум, который принимает сам foghub */
  const SITE_MAX = 600;     /* максимум foghub */
  const LIST_PATH = '/pc/index';

  const DEFAULTS = { minGapMs: 5000, maxGapMs: 7000, attempts: 2 };
  let cfg = Object.assign({}, DEFAULTS);
  const CFG_KEY = 'fptfh_cfg';
  function saveCfg() { try { sessionStorage.setItem(CFG_KEY, JSON.stringify(cfg)); } catch (e) {} }
  function loadCfg() {
    try {
      const raw = sessionStorage.getItem(CFG_KEY);
      if (raw) cfg = Object.assign({}, DEFAULTS, JSON.parse(raw) || {});
    } catch (e) {}
    return cfg;
  }

  /* ── утилиты ── */
  const norm = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const randInt = (a, b) => a + Math.floor(Math.random() * Math.max(0, b - a + 1));
  const $ = (sel, root) => (root || document).querySelector(sel);
  const $$ = (sel, root) => Array.prototype.slice.call((root || document).querySelectorAll(sel));

  const clock = { offsetMs: 0, source: 'не синхронизировано', syncedAt: 0 };
  function mskFmt(d, withSec) {
    const x = d || new Date(Date.now() + clock.offsetMs);
    try {
      return new Intl.DateTimeFormat('ru-RU', { timeZone: MSK_TZ, hour: '2-digit', minute: '2-digit', second: withSec ? '2-digit' : undefined, hour12: false, hourCycle: 'h23' }).format(x);
    } catch (e) {
      const hh = (((x.getUTCHours() + 3) % 24) + 24) % 24;
      const pad = (n) => (n < 10 ? '0' : '') + n;
      return pad(hh) + ':' + pad(x.getUTCMinutes()) + (withSec ? ':' + pad(x.getUTCSeconds()) : '');
    }
  }

  /* сверка часов: HEAD вместо GET и не чаще раза в 10 минут — сайт при частых
     заходах может заблокировать доступ, а точность минут для границ достаточна */
  const CLOCK_KEY = 'fptfh_clock';
  const CLOCK_TTL_MS = 600000;
  async function fetchServerTime() {
    for (const method of ['HEAD', 'GET']) {
      try {
        const res = await fetch(location.origin + LIST_PATH, { method: method, credentials: 'include', cache: 'no-store' });
        const hd = res.headers && res.headers.get('date');
        if (hd) { const t = Date.parse(hd); if (!isNaN(t)) return t; }
      } catch (e) {}
    }
    return null;
  }
  async function syncClock(force) {
    const localNow = Date.now();
    try {
      const cached = JSON.parse(sessionStorage.getItem(CLOCK_KEY) || 'null');
      if (cached && !force && Date.now() - (cached.syncedAt || 0) < CLOCK_TTL_MS) {
        clock.offsetMs = Number(cached.offsetMs) || 0;
        clock.source = cached.source || 'кэш';
        clock.syncedAt = cached.syncedAt;
        return clock;
      }
    } catch (e) {}
    let real = null;
    log('запрос к сайту: сверка часов (HEAD ' + LIST_PATH + ')');
    real = await fetchServerTime();
    if (real !== null) {
      clock.offsetMs = real - localNow;
      clock.source = 'сервер ' + location.hostname;
      clock.syncedAt = Date.now();
      try { sessionStorage.setItem(CLOCK_KEY, JSON.stringify({ offsetMs: clock.offsetMs, source: clock.source, syncedAt: clock.syncedAt })); } catch (e) {}
    } else {
      clock.offsetMs = 0;
      clock.source = 'локальные часы (foghub время не сообщил)';
    }
    return clock;
  }

  /* ── обмен с мостом: атрибут documentElement с очередью ── */
  const outbox = [];
  let outboxBusy = false;
  function pumpOutbox() {
    if (outboxBusy) return;
    outboxBusy = true;
    const step = () => {
      if (!outbox.length) { outboxBusy = false; return; }
      const payload = outbox.shift();
      /* атрибут не снимаем: __seq уникален — мутация возникает на каждой записи */
      try { document.documentElement.setAttribute(EVT_ATTR, JSON.stringify(payload)); } catch (e) {}
      setTimeout(step, 70);
    };
    step();
  }
  function post(d) { outbox.push(Object.assign({ at: mskFmt(new Date(), true), __seq: Date.now() + '-fh' + Math.floor(Math.random() * 1e6) + '-' + outbox.length }, d)); pumpOutbox(); }
  function log(text, kind) { post({ t: 'log', site: 'fh', text: text, kind: kind || '' }); }

  async function flushOutbox(ms) {
    const t0 = Date.now();
    while (outbox.length && Date.now() - t0 < (ms || 6000)) await sleep(120);
  }

  let lastActionAt = 0;
  let stepNo = 0;
  /* ритм переживает перезагрузки страницы: foghub перезагружает её между каждым шагом,
     без сохранения паузы были бы всегда «первые» и равные нулю */
  const RHYTHM_KEY = 'fptfh_rhythm';
  function saveRhythm() { try { sessionStorage.setItem(RHYTHM_KEY, JSON.stringify({ lastActionAt: lastActionAt, stepNo: stepNo })); } catch (e) {} }
  function loadRhythm() {
    try {
      const r = JSON.parse(sessionStorage.getItem(RHYTHM_KEY) || 'null');
      if (r) { lastActionAt = Number(r.lastActionAt) || 0; stepNo = Number(r.stepNo) || 0; }
    } catch (e) {}
  }
  function resetRhythm() { lastActionAt = 0; stepNo = 0; try { sessionStorage.removeItem(RHYTHM_KEY); } catch (e) {} }
  async function gap(label) {
    const lo = Math.max(0, cfg.minGapMs || 0), hi = Math.max(lo, cfg.maxGapMs || lo);
    const target = randInt(lo, hi);
    let waited = 0;
    if (lastActionAt) { const since = Date.now() - lastActionAt; waited = Math.max(0, target - since); }
    const actual = (lastActionAt ? Date.now() - lastActionAt : 0) + waited;
    if (label) log('пауза ' + (waited / 1000).toFixed(1) + ' с (шаг #' + ++stepNo + ', интервал ' + (actual / 1000).toFixed(1) + ' с при норме ' + (lo / 1000) + '–' + (hi / 1000) + ') → ' + label);
    lastActionAt = Date.now() + waited;
    saveRhythm();
    await sleep(waited);
  }

  /* ── задача переживает перезагрузку страницы (foghub перезагружает её при сохранении) ── */
  const TASK_KEY = 'fptfh_task';
  function saveTask(t) { try { sessionStorage.setItem(TASK_KEY, JSON.stringify(Object.assign({ at: Date.now() }, t))); } catch (e) {} }
  function loadTask() {
    let t = null;
    try { const raw = sessionStorage.getItem(TASK_KEY); t = raw ? JSON.parse(raw) : null; } catch (e) { t = null; }
    if (t && Date.now() - (t.at || 0) > 600000) { clearTask(); return null; }
    return t;
  }
  function clearTask() { try { sessionStorage.removeItem(TASK_KEY); } catch (e) {} }

  const state = { running: false, abort: false, plan: [], index: 0, total: 0, phase: 'open', item: null, key: '', heartbeat: null, openTries: 0, openIdx: -1 };
  let navigating = false;
  function go(url) {
    navigating = true;
    try { location.href = url; } catch (e) { navigating = false; }
  }

  /* ── страницы и карточки ── */
  function onListPage() { return /^\/pc\/index/i.test(location.pathname); }
  function editId() {
    const m = /\/pc\/update\b/i.exec(location.pathname) ? /[?&]id=(\d+)/.exec(location.href) : null;
    return m ? m[1] : '';
  }
  function onUpdatePage() { return /\/pc\/update/i.test(location.pathname) && !!editId(); }

  const NAME_RE = /([A-Za-z0-9]{2,14}X\d{1,4})/i;
  function nameOf(text) { const m = NAME_RE.exec(String(text || '')); return m ? m[1] : norm(text); }
  /* хвост имени — цифры в конце: b2z6 -> 6, b2X6 -> 6 (на площадках средняя буква разная) */
  function tailOf(name) { const m = /(\d{1,4})\s*$/.exec(String(name || '')); return m ? m[1] : ''; }

  function pricePair(rowText) {
    const mts = /(?:МТС|MTS)[:\s]*?(\d{1,4})/i.exec(rowText);
    const fh = /\bFH[:\s]*?(\d{1,4})/i.exec(rowText);
    return { mts: mts ? parseInt(mts[1], 10) : null, fh: fh ? parseInt(fh[1], 10) : null };
  }

  function rowStatus(rowText) {
    if (/FH\s*не\s*доступен/i.test(rowText)) return 'FH не доступен';
    if (/Требуется обновление/i.test(rowText)) return 'Требуется обновление';
    if (/Онлайн/i.test(rowText)) return 'Онлайн';
    return '';
  }

  /* строка списка: <tr data-key="569"> ... <a href="/pc/view?id=569">b2X1</a> ...
     цена лежит отдельной ячейкой: <small>МТС: 35₽</small><br><small>FH: 45₽</small> */
  function readRows() {
    const out = [];
    $$('tr[data-key]').forEach((tr) => {
      const a = $$('a[href*="/pc/view"], a[href*="/pc/update"]', tr).filter((x) => /[?&]id=(\d+)/.test(x.getAttribute('href') || ''))[0];
      if (!a) return;
      const idm = /[?&]id=(\d+)/.exec(a.getAttribute('href'));
      const id = idm ? idm[1] : norm(tr.getAttribute('data-key'));
      const name = nameOf(a.innerText || a.textContent);
      if (!name) return;
      const cells = $$('td', tr);
      const priceCell = cells.filter((c) => /\bFH\s*:/i.test(norm(c.innerText)))[0];
      const statusCell = cells.filter((c) => /Онлайн|не доступен|Требуется обновление/i.test(norm(c.innerText)))[0];
      const pr = priceCell ? pricePair(norm(priceCell.innerText)) : pricePair(norm(tr.innerText));
      const status = statusCell ? rowStatus(norm(statusCell.innerText)) : rowStatus(norm(tr.innerText));
      out.push({ name: name, id: id, mts: pr.mts, fh: pr.fh, status: status, tail: tailOf(name), href: a.getAttribute('href') });
    });
    if (!out.length) {
      /* запасной вариант: таблица без data-key */
      $$('a[href*="/pc/view"]').forEach((a) => {
        const idm = /[?&]id=(\d+)/.exec(a.getAttribute('href') || '');
        if (!idm) return;
        const name = nameOf(a.innerText || a.textContent);
        if (!name) return;
        const rowText = norm((a.closest('tr') || a.parentElement || { innerText: '' }).innerText || '');
        const pr = pricePair(rowText);
        out.push({ name: name, id: idm[1], mts: pr.mts, fh: pr.fh, status: rowStatus(rowText), tail: tailOf(name), href: a.getAttribute('href') });
      });
    }
    const seen = new Set();
    const uniq = out.filter((r) => { const k = r.name.toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true; });
    uniq.sort((a, b) => String(a.name).localeCompare(String(b.name), 'ru', { numeric: true }));
    return uniq;
  }

  /* имя из плана fogplay -> строка списка foghub: сначала точное имя, затем хвост (b2z6 -> b2X6) */
  function findRow(rows, wantName) {
    const w = String(wantName || '').toLowerCase();
    const exact = rows.filter((r) => String(r.name).toLowerCase() === w)[0];
    if (exact) return { row: exact, how: 'имя' };
    const tail = tailOf(wantName);
    if (tail) {
      const byTail = rows.filter((r) => r.tail === tail);
      if (byTail.length === 1) return { row: byTail[0], how: 'номер ' + tail };
      if (byTail.length > 1) return { row: null, how: 'на foghub несколько компов с номером ' + tail + ': ' + byTail.map((r) => r.name).join(', ') };
    }
    return { row: null, how: 'нет строки с именем ' + wantName };
  }

  function publishList(force) {
    if (!force && !onListPage()) return;   /* на странице настройки списка нет: не затираем сохранённый */
    post({
      t: 'fhList',
      href: location.href,
      msk: mskFmt(new Date(), true),
      clockSource: clock.source,
      version: VERSION,
      running: state.running,
      computers: readRows()
    });
  }

  /* ── форма цены ── */
  function priceInput() {
    return $('#' + PRICE_ID) || $$('input[name="' + PRICE_NAME + '"]').filter((i) => i.type === 'text')[0] || null;
  }
  function saveButton(form) {
    const b = $$('button[type="submit"]', form).filter((x) => /сохран/i.test(norm(x.innerText)))[0];
    return b || $$('button[type="submit"]', form)[0] || null;
  }
  function formNode() {
    const i = priceInput();
    if (!i) return null;
    return i.closest('form') || null;
  }
  function readPrice() {
    const i = priceInput();
    if (!i) return null;
    const m = /(\d{1,4})/.exec(norm(i.value));
    return m ? parseInt(m[1], 10) : null;
  }

  function setInputValue(input, value) {
    if (!input) return false;
    try { if (input._valueTracker) input._valueTracker.setValue(''); } catch (e) {}
    const proto = HTMLInputElement.prototype;
    let set = null;
    try { const d = Object.getOwnPropertyDescriptor(proto, 'value'); set = d && d.set; } catch (e) {}
    try { if (set) set.call(input, value); else input.value = value; } catch (e) { try { input.value = value; } catch (e2) { return false; } }
    ['input', 'change'].forEach((t) => { try { input.dispatchEvent(new Event(t, { bubbles: true })); } catch (e) {} });
    return true;
  }

  /* ── вход в cabinets: активен или нет ── */
  const AUTH_PAUSE_MS = 10 * 60000;   /* столько времени даём на повторный вход, дальше догон не делаем */

  function authState() {
    if (/\/site\/login|\/user\/restore|\/site\/reg/i.test(location.pathname)) return 'none';
    const hasPassword = !!$$('input[type="password"]').length;
    const hasCabinet = !!$$('a[href*="/pc/index"], a[href*="/pc/view"], a[href*="/pc/update"]').length || !!priceInput();
    const hasSignIn = /Забыли пароль|Регистрация/i.test(norm(document.body ? document.body.innerText : ''));
    if (hasPassword && !hasCabinet) return 'none';
    if (hasSignIn && !hasCabinet) return 'none';
    return 'ok';
  }

  /* прогон остановлен из-за отсутствия входа: задача сохраняется, чтобы продолжить после входа */
  function pauseForAuth(reason) {
    if (state.heartbeat) { clearInterval(state.heartbeat); state.heartbeat = null; }
    state.running = false;
    state.phase = 'auth';
    try { sessionStorage.setItem('fptfh_auth_posted', 'none'); } catch (e) {}
    saveTask({ action: 'run', key: state.key, plan: state.plan, index: state.index, total: state.total, phase: 'auth', item: state.item, cfg: cfg, pausedAt: Date.now() });
    log('⨯ foghub: нет входа в cabinets (' + (reason || 'страница входа') + ') — прогон остановлен на компе ' + (state.index + 1) + ' из ' + state.total, 'err');
    post({ t: 'authLost', site: 'fh', at: mskFmt(new Date(), true), index: state.index, total: state.total, name: (state.plan[state.index] || {}).name || '' });
  }
  function stage() {
    saveTask({
      action: 'run', key: state.key, plan: state.plan, index: state.index, total: state.total,
      phase: state.phase, item: state.item, cfg: cfg,
      /* abort и openTries иначе теряются при перезагрузке страницы:
         «стоп» не переживёт сохранение, а лимит попыток не сработал бы */
      abort: !!state.abort,
      openTries: state.openTries || 0,
      openIdx: state.openIdx,
    });
  }

  function report(name, ok, note) {
    post({ t: 'fhPcStatus', name: name, ok: !!ok, last: note || '' });
  }

  function finishRun() {
    if (state.heartbeat) { clearInterval(state.heartbeat); state.heartbeat = null; }
    state.running = false; state.plan = []; state.index = 0; state.total = 0; state.phase = 'open'; state.item = null;
    clearTask();
    post({ t: 'fhDone' });
  }

  function validationError() {
    const bad = $$('.help-block', document).filter((b) => norm(b.innerText)).map((b) => norm(b.innerText));
    const err = $$('.field-pc-streaming_price .help-block').filter((b) => norm(b.innerText)).map((b) => norm(b.innerText));
    const all = err.length ? err : bad;
    return all.length ? all.join(' · ') : '';
  }

  async function verifyPhase() {
    const it = state.item;
    if (!it) { state.index++; state.phase = 'open'; stage(); return; }
    const now = readPrice();
    const why = validationError();
    if (now === null) { log('✗ ' + it.name + ': после сохранения поле цены не найдено', 'err'); report(it.name, false, 'поле цены не найдено'); state.index++; state.phase = 'open'; stage(); await gap('вернуться к списку'); await flushOutbox(6000); go(location.origin + LIST_PATH); return; }
    if (why) { log('✗ ' + it.name + ': foghub не принял цену ' + it.price + ' — ' + why, 'err'); report(it.name, false, 'сайт отверг: ' + why); }
    else if (now === it.price) { log('✓ ' + it.name + ': цена FH = ' + now + ' подтверждена'); report(it.name, true, 'FH ' + now); }
    else { log('✗ ' + it.name + ': после сохранения на сайте ' + now + ', ожидалось ' + it.price, 'err'); report(it.name, false, 'FH ' + now + ' вместо ' + it.price); }
    state.index++; state.phase = 'open'; stage();
    await gap('вернуться к списку');
    await flushOutbox(6000);
    go(location.origin + LIST_PATH);
  }

  async function applyPhase() {
    const it = state.item;
    const i = priceInput();
    if (!i) { log('✗ ' + (it ? it.name : '?') + ': на странице настройки нет поля «Цена для игрока в FH за час»', 'err'); state.index++; state.phase = 'open'; stage(); await gap('к списку'); go(location.origin + LIST_PATH); return; }
    const form = formNode();
    const btn = form ? saveButton(form) : null;
    if (!btn) { log('✗ ' + (it ? it.name : '?') + ': кнопка «Сохранить» не найдена — ничего не меняем', 'err'); state.index++; state.phase = 'open'; stage(); await gap('к списку'); go(location.origin + LIST_PATH); return; }

    const now = readPrice();
    if (now === it.price) {
      log(it.name + ': цена FH уже ' + now + ' — сохранять не нужно');
      report(it.name, true, 'уже ' + now);
      state.index++; state.phase = 'open'; stage();
      await gap('вернуться к списку');
      await flushOutbox(6000);
      go(location.origin + LIST_PATH);
      return;
    }
    if (it.price < SITE_MIN || it.price > SITE_MAX) {
      log('⚠ ' + it.name + ': пропуск — ' + it.price + ' вне коридора foghub (' + SITE_MIN + '…' + SITE_MAX + ')', 'warn');
      report(it.name, false, 'вне коридора ' + SITE_MIN + '…' + SITE_MAX);
      state.index++; state.phase = 'open'; stage();
      await gap('к списку');
      go(location.origin + LIST_PATH);
      return;
    }

    log('шаг ' + (state.index + 1) + '/' + state.total + ': ' + it.name + ' (id ' + editId() + ') FH ' + (now === null ? '?' : now) + ' → ' + it.price);
    await gap('записать цену ' + it.name);
    setInputValue(i, String(it.price));
    i.dispatchEvent(new Event('blur', { bubbles: true }));
    const back = readPrice();
    if (back !== it.price) { log('✗ ' + it.name + ': поле цены не приняло значение (' + back + ')', 'err'); report(it.name, false, 'поле не приняло значение'); state.index++; state.phase = 'open'; stage(); await gap('к списку'); go(location.origin + LIST_PATH); return; }

    state.phase = 'verify'; stage();          /* индекс НЕ сдвигаем: проверка идёт по этому же компу */
    log('нажимаю «Сохранить» для ' + it.name);
    navigating = true;
    try { btn.click(); } catch (e) { navigating = false; log('✗ ' + it.name + ': клик по «Сохранить» не удался: ' + (e && e.message || e), 'err'); }
    /* если сайт сохранил без перезагрузки страницы (AJAX или тихая валидация),
       машина состояний иначе навсегда застревает в фазе verify — через 15 с проверяем сами */
    setTimeout(() => {
      if (!state.running || navigating !== true || state.phase !== 'verify') return;
      log('⚠ ' + ((state.item || {}).name || '') + ': после «Сохранить» страница не перезагрузилась — проверяю результат сам', 'warn');
      navigating = false;
      proceed().catch((e) => log('✗ FH: ' + (e && e.message || e), 'err'));
    }, 15000);
  }

  async function openPhase() {
    if (state.index >= state.total) { log('все компьютеры пройдены'); finishRun(); return; }
    const it = state.plan[state.index];

    /* защита от цикла «список ↔ настройка»: если страница настройки не открывается
       (изменился id или маршрут), после 6 заходов на одном и том же компьютере
       пропускаем его, а не ходим вечно. Счётчик сбрасывается при смене компьютера */
    if (state.openIdx !== state.index) { state.openIdx = state.index; state.openTries = 0; }
    state.openTries = (state.openTries || 0) + 1;
    if (state.openTries > 6) {
      log('⚠ ' + it.name + ': страница настройки не открывается стабильно — пропуск', 'warn');
      report(it.name, false, 'настройка не открылась');
      state.index++; state.openTries = 0; state.openIdx = -1; state.phase = 'open'; stage();
      return openPhase();
    }

    if (!onListPage()) {
      log('перехожу к списку компьютеров foghub');
      await gap('к списку');
      await flushOutbox(6000);
      go(location.origin + LIST_PATH);
      return;
    }
    const rows = readRows();
    const found = findRow(rows, it.name);
    if (!found.row) {
      log('⚠ ' + it.name + ': в списке foghub не найден (' + found.how + ') — пропуск', 'warn');
      report(it.name, false, 'нет в списке foghub: ' + found.how);
      state.index++; state.openTries = 0; stage();
      return openPhase();
    }
    const row = found.row;
    if (row.status === 'FH не доступен' || row.status === 'Требуется обновление') {
      log('⚠ ' + it.name + ': пропуск — статус «' + row.status + '»', 'warn');
      report(it.name, false, 'статус «' + row.status + '»');
      state.index++; state.openTries = 0; stage();
      return openPhase();
    }
    /* цена видна прямо в списке: комп с правильной ценой настраивать не нужно —
       пропускаем БЕЗ открытия карточки (раньше обходили все компы подряд) */
    if (row.fh !== null && row.fh === it.price) {
      log(it.name + ': FH уже ' + it.price + ' — пропуск без открытия карточки');
      report(it.name, true, 'уже ' + it.price);
      state.index++; state.openTries = 0; state.openIdx = -1; stage();
      return openPhase();
    }

    state.item = { name: row.name, id: row.id, price: it.price };
    state.phase = 'apply'; stage();
    log('открываю настройку ' + row.name + ' (id ' + row.id + ', сопоставление: ' + found.how + ', сейчас FH ' + (row.fh === null ? '?' : row.fh) + ')');
    await gap('открыть ' + row.name);
    await flushOutbox(6000);
    go(location.origin + '/pc/update?id=' + encodeURIComponent(row.id));
  }

  async function proceed() {
    if (!state.running || navigating) return;
    if (state.abort) { log('остановлено по вашей команде'); finishRun(); return; }
    const auth = authState();
    if (auth === 'none') { pauseForAuth('открыта страница входа вместо cabinets'); return; }
    if (state.phase === 'verify' && onUpdatePage()) { await verifyPhase(); return proceed(); }
    if (state.phase === 'apply' && onUpdatePage()) { await applyPhase(); return proceed(); }
    await openPhase();
    if (navigating) return;
    return proceed();
  }

  function fhBeat() {
    if (!state.running) return;
    if (authState() === 'none') { pauseForAuth('во время прогона страница перестала быть кабинетом (' + location.pathname + ')'); return; }
    post({ t: 'fhAlive', index: state.index + 1, total: state.total, name: (state.plan[state.index] || {}).name || '', key: state.key });
  }

  function startRun(plan) {
    state.key = 'fh' + Date.now();
    state.running = true; state.abort = false;
    state.plan = plan; state.index = 0; state.total = plan.length; state.phase = 'open'; state.item = null;
    state.openTries = 0; state.openIdx = -1;
    resetRhythm();
    log('FH старт: ' + plan.length + ' компов · ' + plan.map((p) => p.name + '→' + p.price).join(', ') + ' · по Москве ' + mskFmt(new Date(), true) + ' (' + clock.source + ')');
    state.heartbeat = setInterval(fhBeat, 5000);
    stage();
    proceed().catch((e) => { log('✗ FH запуск прерван: ' + e.message); finishRun(); });
  }

  async function resumeRun(task) {
    state.key = task.key || ('fh' + Date.now());
    if (task.cfg) { cfg = Object.assign({}, DEFAULTS, task.cfg); saveCfg(); }
    state.running = true; state.abort = !!task.abort;
    if (state.abort) { log('FH: остановка была запрошена ранее — продолжаю остановку'); finishRun(); return true; }
    state.plan = task.plan || []; state.total = task.total || state.plan.length;
    state.index = Math.min(Math.max(0, task.index || 0), state.plan.length);
    state.phase = task.phase || 'open'; state.item = task.item || null;
    state.openTries = task.openTries || 0;
    state.openIdx = typeof task.openIdx === 'number' ? task.openIdx : -1;
    loadRhythm();
    log('продолжаю FH запуск (страница перезагрузилась): комп ' + Math.min(state.index + 1, state.total) + ' из ' + state.total + ' · фаза ' + state.phase);
    if (state.heartbeat) clearInterval(state.heartbeat);
    state.heartbeat = setInterval(fhBeat, 5000);
    await proceed().catch((e) => { log('✗ FH продолжение прервано: ' + (e && e.message || e), 'err'); finishRun(); });
  }

  /* ── команды ── */
  const recentCmds = new Map();
  function isDuplicate(key) {
    const now = Date.now();
    recentCmds.forEach((v, k) => { if (now - v > 4000) recentCmds.delete(k); });
    if (recentCmds.has(key)) return true;
    recentCmds.set(key, now);
    return false;
  }

  function handleCmd(msg) {
    if (!msg || !msg.cmd) return;
    if (msg.__seq) { if (lastSeqSeen(msg.__seq)) return; }
    const action = msg.cmd;
    if (action !== 'log' && action !== 'cfg' && action !== 'collect') log('команда: ' + action);
    if (action === 'cfg') { cfg = Object.assign({}, DEFAULTS, msg.cfg || {}); saveCfg(); post({ t: 'fhCfgAck', cfg: cfg }); }
    else if (action === 'collect' || action === 'ping') { publishList(true); }
    else if (action === 'run') {
      const items = (msg.plan || []).map((p) => ({ name: p.name, price: Number(p.price) })).filter((p) => p.name && p.price > 0);
      if (!items.length) { log('FH запуск не начался: нет ни одной цены', 'err'); return; }
      if (state.running) { log('FH уже выполняется — «Стоп» для прерывания'); return; }
      if (msg.cfg) { cfg = Object.assign({}, DEFAULTS, msg.cfg); saveCfg(); }
      syncClock().then(() => startRun(items));
    }
    else if (action === 'stop') {
      state.abort = true;
      /* остановка должна пережить перезагрузку страницы: пишем её в задачу */
      if (state.running) saveTask({ action: 'run', key: state.key, plan: state.plan, index: state.index, total: state.total, phase: 'open', item: state.item, cfg: cfg, abort: true, openTries: state.openTries || 0 });
      else clearTask();
      log('FH остановка запрошена');
    }
    else if (action === 'survey') { publishList(); }
  }

  const seqs = new Set();
  function lastSeqSeen(s) {
    if (seqs.has(s)) return true;
    seqs.add(s);
    if (seqs.size > 200) { const first = seqs.values().next().value; seqs.delete(first); }
    return false;
  }

  /* если команда была выставлена в атрибут до регистрации наблюдателя — не теряем её */
  function takePendingCmd() {
    try {
      const raw = document.documentElement.getAttribute(CMD_ATTR);
      if (raw) {
        document.documentElement.removeAttribute(CMD_ATTR);
        const m = JSON.parse(raw);
        if (m) handleCmd(m);
      }
    } catch (e) {}
  }

  new MutationObserver((records) => {
    records.forEach((r) => {
      if (r.type !== 'attributes' || r.attributeName !== CMD_ATTR) return;
      let msg = null;
      try { msg = JSON.parse(document.documentElement.getAttribute(CMD_ATTR) || 'null'); } catch (e) { msg = null; }
      try { document.documentElement.removeAttribute(CMD_ATTR); } catch (e) {}
      if (msg && !isDuplicate(String(msg.__seq || '') + ':' + String(msg.cmd || ''))) handleCmd(msg);
    });
  }).observe(document.documentElement, { attributes: true, attributeFilter: [CMD_ATTR] });
  takePendingCmd();

  const IS_TOP = (function () { try { return window.self === window.top; } catch (e) { return false; } })();

  function boot() {
    if (!IS_TOP) return;
    if (!/^https?:$/i.test(location.protocol)) return;
    loadCfg();
    const auth = authState();
    if (auth === 'none') {
      const t = loadTask();
      log('открыта страница входа — сессия foghub не активна' + (t ? ('; незавершённый прогон сохранён (комп ' + ((t.index || 0) + 1) + ' из ' + (t.total || '?') + ')') : ''), 'err');
      /* Тревога — один раз на смену состояния входа (sessionStorage переживает
         перезагрузки вкладки). Раньше пуш был только при прерванном прогоне */
      let posted = '';
      try { posted = sessionStorage.getItem('fptfh_auth_posted') || ''; } catch (e) {}
      if (posted !== 'none') {
        try { sessionStorage.setItem('fptfh_auth_posted', 'none'); } catch (e) {}
        post({ t: 'authLost', site: 'fh', at: mskFmt(new Date(), true), index: t ? (t.index || 0) : 0, total: t ? (t.total || 0) : 0, name: (t && t.plan && (t.plan[t.index] || {}).name) || '', idle: !t });
      }
      return;
    }
    try {
      const posted = sessionStorage.getItem('fptfh_auth_posted') || '';
      sessionStorage.setItem('fptfh_auth_posted', 'ok');
      if (posted === 'none' && !loadTask()) post({ t: 'authRestored', site: 'fh', at: mskFmt(new Date(), true), idle: true });
    } catch (e) {}
    let navType = '?';
    try { const nav = performance.getEntriesByType('navigation'); if (nav && nav[0] && nav[0].type) navType = nav[0].type; } catch (e) {}
    log('исполнитель foghub ' + VERSION + ' загрузился: ' + location.pathname + ' · загрузка: ' + navType + ' · пауза ' + Math.round((cfg.minGapMs || 0) / 1000) + '–' + Math.round((cfg.maxGapMs || 0) / 1000) + ' с');
    /* часы не сверяем при загрузке: в простое это был единственный источник
       обращений к сайту. Сверяем при прогоне и по команде */
    {
      let t = loadTask();
      if (t && t.phase === 'auth') {
        const age = Date.now() - (t.pausedAt || t.at || 0);
        if (age > AUTH_PAUSE_MS) {
          clearTask();
          log('foghub: прогон, прерванный из-за отсутствия входа ' + Math.round(age / 60000) + ' мин назад, не догоняем (окно ' + Math.round(AUTH_PAUSE_MS / 60000) + ' мин)', 'warn');
        } else {
          log('foghub: вход восстановлен — догоняю прерванный прогон с компa ' + ((t.index || 0) + 1) + ' из ' + (t.total || '?'));
          try { sessionStorage.setItem('fptfh_auth_posted', 'ok'); } catch (e) {}
          post({ t: 'authRestored', site: 'fh', at: mskFmt(new Date(), true) });
          t.phase = 'open';
          resumeRun(t);
          return;
        }
      } else if (t && t.action === 'run') { resumeRun(t); return; }
      /* в простое список не читаем и не публикуем: только по явной команде проверки или прогона */
    }
  }

  window.addEventListener('error', (e) => {
    try {
      if (e.filename && e.filename.indexOf(location.hostname) < 0) return;
      log('✗ ошибка страницы foghub: ' + (e.message || e.type), 'err');
    } catch (x) {}
  });
  /* после обновления расширения скрипт на вкладке становится «сиротой» и вкладка
     перестаёт отвечать. Ловим признак и перезагружаем вкладку сами */
  function ctxReload() {
    try {
      const last = parseInt(sessionStorage.getItem('fptfh_ctx_reload') || '0', 10);
      if (Date.now() - last < 60000) return;
      sessionStorage.setItem('fptfh_ctx_reload', String(Date.now()));
    } catch (e) {}
    location.reload();
  }
  setInterval(() => {
    try { chrome.runtime.sendMessage({ t: 'fptProbe' }); } catch (e) { ctxReload(); }
  }, 10000);

  /* KeepAlive сессии foghub: раз в 5 минут в простое переключаемся
     список → главная сайта и обратно — кабинет не разлогинивается */
  function keepAlive() {
    if (state.running) return;
    const p = location.pathname.replace(/\/+$/, '') || '/';
    if (p === '/pc/index') location.href = location.origin + '/';
    else if (p !== '/pc/update' && p !== '/pc/view') location.href = location.origin + '/pc/index';
  }
  setInterval(keepAlive, 300000);

  window.addEventListener('unhandledrejection', (e) => { try { log('✗ необработанное обещание foghub: ' + (e.reason && e.reason.message || e.reason)); } catch (x) {} });
  setTimeout(boot, 1200);
})();
