/* Страница расширения: список компьютеров, у каждого — свой тариф (из вкладки «Тарифы») и время. */
(function () {
  'use strict';

  const PLANS_KEY = 'fogplay_plans';
  let VERSION = '4.9.0';
  try { if (chrome.runtime && chrome.runtime.getManifest) VERSION = chrome.runtime.getManifest().version || VERSION; } catch (e) {}
  const ALIVE_MS = 12 * 3600000; /* периодических опросов нет: считаем мост живым с последнего ответа, проверку делает фон перед сменой */
  const SETTINGS_KEY = 'fogplay_settings';
  const TARIFFS_KEY = 'fogplay_tariffs';
  const STATE_KEY = 'fogplay_state';
  const FH_STATE_KEY = 'fogplay_fh_state';
  /* FH_FACTOR, TARIFF_MIN и fhPrice приходят из shared.js (подключён в options.html) */

  let computers = [];
  let tariffs = [];
  let plans = {};
  let fhComputers = [];
  let fhTabId = null;
  let fhConnected = false;
  let fhLastSeen = 0;
  let settings = { minGapMs: 5000, maxGapMs: 7000, attempts: 2 };
  let clockText = '—';
  let clockSource = '';
  let connected = false;
  let authLostAt = 0, authSite = '', bgAlive = true, nextLine = '';
  let lastSeenAt = 0;
  let lastEventAt = 0;
  let eventCount = 0;
  let events = '';
  let openName = null;
  let tabId = null;
  let tabs = [];
  let running = false;
  let lastRunNames = null;
  let failedNames = [];
  let heartbeatAt = 0;

  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel, root) => Array.prototype.slice.call((root || document).querySelectorAll(sel));
  const el = (tag, cls, html) => { const e = document.createElement(tag); if (cls) e.className = cls; if (html != null) e.innerHTML = html; return e; };
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const clamp = (v, a, b) => { if (isNaN(v)) return a; return Math.max(a, Math.min(b, v)); };
  const pad = (n) => { n = clamp(parseInt(n, 10), 0, 99); return (n < 10 ? '0' : '') + n; };
  const cssEsc = (s) => String(s).replace(/["\\]/g, '\\$&');
  const norm2 = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();

  /* ── выбор вкладки кабинета и отправка команд только в неё ── */
  function refreshTabs(cb) {
    chrome.tabs.query({ url: 'https://fogplay.mts.ru/*' }, (list) => {
      tabs = list || [];
      const sel = $('#tab');
      sel.innerHTML = '';
      tabs.forEach((t) => {
        const o = el('option', null, '#' + t.id + ' · ' + (t.url || '').replace('https://', ''));
        o.value = String(t.id);
        sel.appendChild(o);
      });
      if (!tabs.length) { tabId = null; sel.appendChild(el('option', null, 'нет вкладок fogplay.mts.ru')); sel.disabled = true; }
      else {
        sel.disabled = false;
        const pref = tabs.find((t) => /computers/i.test(t.url || '')) || tabs.find((t) => /merchant/i.test(t.url || '')) || tabs[0];
        if (!tabId || !tabs.some((t) => t.id === tabId)) tabId = pref.id;
        sel.value = String(tabId);
      }
      if (cb) cb();
    });
  }

  function cmd(payload, cb) {
    if (!tabId) { addLog('', 'нет выбранной вкладки кабинета — откройте «Компьютеры» и нажмите «Обновить список»', 'err'); setStatus(false); if (cb) cb(false); return; }
    /* __seq уникален для каждого нажатия: иначе мост и исполнитель глотали бы
       второй запуск того же плана (например, сразу после «Стоп») как дубль */
    const withSeq = Object.assign({ __seq: Date.now() + '-o' + Math.floor(Math.random() * 1e6) }, payload);
    chrome.tabs.sendMessage(tabId, { t: 'cmd', ...withSeq }, (resp) => {
      if (chrome.runtime.lastError) {
        addLog('', 'вкладка ' + tabId + ' не отвечает: ' + chrome.runtime.lastError.message + ' — если расширение только что обновлено, перезагрузите вкладку (Ctrl+Shift+R)', 'err');
        setStatus(false);
        tabId = null;
        refreshTabs();
        if (cb) cb(false);
        return;
      }
      if (cb) cb(true, resp);
    });
  }

  /* ── вкладка cabinets foghub ── */
  function refreshFhTabs(cb) {
    chrome.tabs.query({ url: 'https://foghub.ru/*' }, (list) => {
      const sel = $('#fhtab');
      const fhTabs = list || [];
      if (sel) {
        sel.innerHTML = '';
        fhTabs.forEach((t) => { const o = el('option', null, '#' + t.id + ' · ' + (t.url || '').replace('https://', '')); o.value = String(t.id); sel.appendChild(o); });
        if (!fhTabs.length) { sel.appendChild(el('option', null, 'нет вкладок foghub.ru')); sel.disabled = true; }
        else {
          sel.disabled = false;
          const pref = fhTabs.find((t) => /pc\/index/i.test(t.url || '')) || fhTabs.find((t) => /pc\//i.test(t.url || '')) || fhTabs[0];
          if (!fhTabId || !fhTabs.some((t) => t.id === fhTabId)) fhTabId = pref.id;
          sel.value = String(fhTabId);
        }
      }
      if (!fhTabs.length) fhTabId = null;
      if (cb) cb();
    });
  }

  function cmdFh(payload, cb) {
    if (!fhTabId) {
      if (payload.cmd !== 'cfg') addLog('', 'foghub: вкладка cabinets не выбрана — команда ' + payload.cmd + ' не отправлена', 'warn');
      if (cb) cb(false);
      return false;
    }
    const withSeq = Object.assign({ __seq: Date.now() + '-of' + Math.floor(Math.random() * 1e6) }, payload);
    chrome.tabs.sendMessage(fhTabId, { t: 'cmd', ...withSeq }, (resp) => {
      if (chrome.runtime.lastError) {
        addLog('', 'foghub: вкладка ' + fhTabId + ' не отвечает: ' + chrome.runtime.lastError.message + ' — если расширение только что обновлено, перезагрузите вкладку foghub (Ctrl+Shift+R)', 'err');
        fhConnected = false; fhTabId = null; refreshFhTabs();
        if (cb) cb(false);
        return;
      }
      if (cb) cb(true, resp);
    });
    return true;
  }

  /* ── приём событий ── */
  let evtErrCount = 0;
  chrome.runtime.onMessage.addListener((msg) => {
    if (!msg || msg.t !== 'evt' || !msg.detail) return;
    const d = msg.detail;
    lastEventAt = Date.now();
    eventCount++; events = d.t; renderCounters();

    try {
    if (d.t === 'pcList') {
      const fresh = d.computers || [];
      const prevNames = computers.map((c) => String(c.name).toUpperCase()).join('|');
      const old = new Map(computers.map((c) => [String(c.name).toUpperCase(), c]));
      computers = fresh.map((c) => {
        const prev = old.get(String(c.name).toUpperCase());
        return { name: c.name, id: c.id || (prev && prev.id) || '', tariff: c.tariff || (prev && prev.tariff) || '', status: c.status || (prev && prev.status) || '' };
      });
      if (!computers.length && old.size) computers = Array.from(old.values());
      const freshNames = new Set(computers.map((c) => String(c.name).toUpperCase()));
      old.forEach((c, key) => { if (!freshNames.has(key)) computers.push(c); });
      computers.sort((a, b) => String(a.name).localeCompare(String(b.name), 'ru', { numeric: true }));
      const names = computers.map((c) => String(c.name).toUpperCase()).join('|');
      const prev = prevNames;
      connected = true; lastSeenAt = Date.now();
      clockText = d.msk || clockText; clockSource = d.clockSource || clockSource;
      noteServerClock(d.msk);
      chrome.storage.local.set({ [STATE_KEY]: { href: d.href, onComputers: d.onComputers, msk: d.msk, clockSource: d.clockSource, computers: computers, at: Date.now() } });
      renderStatus(); renderOrphans();
      if (names !== prev) { renderList(); addLog('', 'список: ' + computers.length + ' компов — ' + computers.map((c) => c.name + (c.id ? '#' + c.id : '')).join(', ')); }
      else updatePcHeaders();
    } else if (d.t === 'log') {
      addLog(d.at, (d.site === 'fh' ? 'foghub: ' : '') + d.text, d.cls || undefined);
    } else if (d.t === 'progress') {
      runIndex = d.index || 0; runTotal = d.total || 0; runName = d.name || '';
      addLog('', '(' + d.index + '/' + d.total + ') ' + d.name);
      markDot(d.name, 'run');
      renderProgress();
    } else if (d.t === 'pcStatus') {
      runDone += d.ok ? 1 : 0;
      addLog('', d.name + ': ' + (d.ok ? 'сохранено' : 'ошибка') + (d.last ? (' — ' + d.last) : ''));
      markDot(d.name, d.ok ? 'ok' : 'err');
      if (!d.ok && failedNames.indexOf(d.name) < 0) failedNames.push(d.name);
      if (d.ok) failedNames = failedNames.filter((n) => n !== d.name);
      renderRetry(); renderProgress();
    } else if (d.t === 'survey') {
      runTotal = d.total || 0;
      (d.skip || []).forEach((n) => markDot(n, 'ok'));
      renderProgress();
    } else if (d.t === 'tariffs') {
      const got = (d.tariffs || []).filter((x) => x && typeof x.price === 'number');
      const before = tariffs.map((x) => x.price).join(',');
      tariffs = dedupeTariffs(got);
      if (tariffs.length) { chrome.storage.local.set({ [TARIFFS_KEY]: tariffs }); renderList(); addLog('', 'тарифы получены: ' + tariffs.length + ' шт. (используются для подстановки цены в строках плана)'); }
      else {
        tariffs = [];
        chrome.storage.local.set({ [TARIFFS_KEY]: [] });
        renderList();
        addLog('', 'тарифы не получены: ' + (d.error || 'нет данных') + (d.pageText ? (' · текст страницы: ' + d.pageText) : (d.samples && d.samples.length ? (' · на странице видно: ' + d.samples.join(' | ')) : '')), 'err');
      }
    } else if (d.t === 'authLost') {
      authLostAt = Date.now(); authSite = d.site === 'fh' ? 'fh' : 'mts';
      renderStatus();
    } else if (d.t === 'authRestored') {
      authLostAt = 0; authSite = '';
      renderStatus();
    } else if (d.t === 'alive') {
      heartbeatAt = Date.now();
      connected = true; lastSeenAt = Date.now();
      running = true;
      runIndex = d.index || runIndex; runTotal = d.total || runTotal; runName = d.name || runName; runDone = (d.done === undefined) ? runDone : d.done;
      renderStatus('выполняется ' + (d.index || 0) + '/' + (d.total || 0) + ' · ' + (d.name || ''));
      renderProgress();
    } else if (d.t === 'done') {
      running = false;
      if (Array.isArray(d.failed)) failedNames = d.failed.slice();
      renderRetry(); renderStatus(); renderProgress();
      cmd({ cmd: 'collect' });
      if (lastRunNames && lastRunNames.length) { const names = lastRunNames; lastRunNames = null; addLog('', 'fogplay завершил — перехожу к foghub'); runFh(names); }
      chrome.runtime.sendMessage({ t: 'sched' }, (r) => {
        if (chrome.runtime.lastError || !r) return;
        if (r.next) addLog('', 'ждем следующую смену: ' + r.next.name + ' → в ' + r.next.at + ' (через ' + r.next.inMin + ' мин)', 'ok');
        else addLog('', 'сменять нечего: в плане нет строк с тарифом', 'ok');
      });
    } else if (d.t === 'clock') {
      clockText = d.text; clockSource = d.source; noteServerClock(d.text); renderStatus();
    } else if (d.t === 'modalTariffs') {
      addLog('', 'что предлагает список «Тариф» в окне: ' + (d.tariffs || []).map((x) => x.label).join(', '));
    } else if (d.t === 'authLost') {
      const site = d.site === 'fh' ? 'foghub' : 'fogplay';
      addLog(d.at, '⨯ ' + site + ': нет входа в кабинет — переключение не выполнено' + (d.total ? (' (остановлено на компе ' + (d.index + 1) + ' из ' + d.total + ')') : ''), 'err');
      if (d.site === 'fh') fhConnected = true, fhLastSeen = Date.now(); else { connected = true; lastSeenAt = Date.now(); }
      /* прогон не «выполняется» — он остановлен на входе: иначе прогресс-бар замирает,
         а через 90 с приходит ложное «вкладка перестала отвечать» */
      running = false; stalledNotified = false;
      renderState(); renderProgress(); renderStatus();
    } else if (d.t === 'authRestored') {
      addLog(d.at, (d.site === 'fh' ? 'foghub' : 'fogplay') + ': вход восстановлен — догоняю прерванную смену', 'ok');
    } else if (d.t === 'cfgAck') {
      addLog('', 'fogplay: пауза принята ' + Math.round(((d.cfg || {}).minGapMs || 0) / 1000) + '–' + Math.round(((d.cfg || {}).maxGapMs || 0) / 1000) + ' с');
    } else if (d.t === 'fhCfgAck') {
      addLog('', 'foghub: пауза принята ' + Math.round(((d.cfg || {}).minGapMs || 0) / 1000) + '–' + Math.round(((d.cfg || {}).maxGapMs || 0) / 1000) + ' с');
    } else if (d.t === 'hb') {
      /* тихий сигнал жизни из вкладки кабинета: список не перечитываем, в журнал не пишем */
      connected = true; lastSeenAt = Date.now();
    } else if (d.t === 'fhList') {
      fhConnected = true; fhLastSeen = Date.now();
      fhComputers = (d.computers || []).filter((c) => c && c.name);
      clockText = d.msk || clockText;
      renderState(); renderList();
    } else if (d.t === 'fhPcStatus') {
      addLog(d.at, 'foghub: ' + d.name + ' — ' + (d.ok ? 'цена обновлена' : 'пропуск/ошибка') + (d.last ? (' (' + d.last + ')') : ''), d.ok ? 'ok' : 'warn');
    } else if (d.t === 'fhAlive') {
      fhConnected = true; fhLastSeen = Date.now();
      renderState();
    } else if (d.t === 'fhDone') {
      fhConnected = true; fhLastSeen = Date.now();
      addLog('', 'foghub: прогон цен завершён', 'ok');
      cmdFh({ cmd: 'collect' });
      renderState();
    } else if (d.t === 'fhBridge') {
      fhConnected = true; fhLastSeen = Date.now(); renderStatus(); renderState();
    } else if (d.t === 'bridge') {
      const wasDown = !connected || (Date.now() - lastSeenAt > ALIVE_MS);
      connected = true; lastSeenAt = Date.now();
      /* обычный сигнал жизни кабинета в журнал не пишется: он раз в минуту только шумел */
      if (wasDown) addLog('', 'связь с кабинетом fogplay восстановлена: ' + (d.href || ''));
      renderStatus();
    } else {
      addLog('', 'событие: ' + d.t);
    }
    } catch (e) {
      /* одно плохое событие не должно глушить остальные; если сам addLog сломан —
         показываем ошибку в строке счётчиков, а не молчим */
      evtErrCount++;
      try {
        const c = $('#counters');
        if (c) c.textContent += ' · ошибок обработки: ' + evtErrCount + ' (' + (e && e.message || e) + ')';
      } catch (e2) {}
    }
  });

  function setStatus(on) { connected = on; if (!on) lastSeenAt = 0; renderStatus(); }

  function renderStatus(extra) {
    const s = $('#status');
    const now = Date.now();
    const alive = connected && (now - lastSeenAt < ALIVE_MS);
    let txt, cls;
    if (!bgAlive) {
      txt = 'ПЛАГИН НЕ РАБОТАЕТ: фоновый скрипт не отвечает — перезагрузи страницу расширения';
      cls = 'st-err';
    } else if (running && heartbeatAt && now - heartbeatAt > 9000) {
      txt = 'ПРОГОН ОСТАНОВИЛСЯ: вкладка кабинета перестала отвечать во время выполнения';
      cls = 'st-err';
    } else if (authLostAt > 0) {
      txt = (authSite === 'fh' ? 'НЕТ ВХОДА В FOGHUB' : 'НЕТ ВХОДА В FOGPLAY') + ' — смена не выполнена, войди заново в кабинет';
      cls = 'st-err';
    } else if (running) {
      txt = 'ВЫПОЛНЯЕТСЯ: комп ' + (runIndex || 0) + ' из ' + (runTotal || 0) +
        (runName ? ' · ' + runName : '') + (runDone ? ' · изменено ' + runDone : '') + ' · вкладка активна';
      cls = 'st-ok';
    } else if (alive) {
      txt = 'ОЖИДАНИЕ ПО РАСПИСАНИЮ: плагин активен, работа не требуется' + (nextLine ? ' · ' + nextLine : '');
      cls = 'st-wait';
    } else {
      txt = 'КАБИНЕТ НЕ ПОДКЛЮЧЁН: вкладка «Компьютеры» закрыта или не отвечает — плагин не выполняет работу';
      cls = 'st-err';
    }
    if (extra) txt += ' · ' + extra;
    s.textContent = txt;
    s.className = 'status ' + cls;
    $('#clock').innerHTML = 'Москва: <b>' + esc(clockText) + '</b> · ' + esc(clockSource || '—');
    renderState();
  }

  function dedupeTariffs(list) {
    const m = new Map();
    list.forEach((t) => { if (!t || typeof t.price !== 'number') return; const k = String(t.name == null ? t.price : t.name) + '|' + t.price; if (!m.has(k)) m.set(k, t); });
    return Array.from(m.values()).sort((a, b) => (a.price - b.price) || String(a.name).localeCompare(String(b.name), 'ru'));
  }

  /* ── сводка и полоса выполнения ── */
  function planTotals() {
    let rows = 0, pcs = 0;
    Object.keys(plans).forEach((n) => { const k = (plans[n] || []).length; if (k) { pcs++; rows += k; } });
    return { rows: rows, pcs: pcs };
  }

  function renderPills() {
    const t = planTotals();
    const set = (id, v) => { const e = $(id); if (e) e.textContent = v; };
    set('#pillcomps', computers.length);
    set('#pilltariffs', tariffs.length);
    set('#pillplan', t.rows ? (t.rows + ' строк на ' + t.pcs) : '0');
  }

  let runTotal = 0, runDone = 0, runIndex = 0, runName = '';

  function renderProgress() {
    const box = $('#progress');
    if (!box) return;
    box.classList.toggle('hidden', !running);
    const st = $('#stop'); if (st) st.disabled = !running;
    const txt = $('#progtext'); if (txt) txt.textContent = running ? ('выполняется: ' + (runName || '—')) : 'выполнение завершено';
    const nums = $('#prognums'); if (nums) nums.textContent = running ? (runIndex + ' / ' + runTotal + ' · сохранено ' + runDone) : '';
    const fill = $('#progfill');
    if (fill) fill.style.width = runTotal ? Math.round((runIndex / runTotal) * 100) + '%' : '0%';
    const f = $('#progfailed'); if (f) f.textContent = failedNames.length ? ('пропущены: ' + failedNames.join(', ')) : '';
  }

  /* ── панель текущего состояния ── */
  let clockOffsetMs = 0;   /* поправка: часы кабинета сверены с сервером fogplay.mts.ru */

  function mskParts(d) {
    const p = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Moscow', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false, hourCycle: 'h23' }).formatToParts(d);
    const get = (t) => { const x = p.find((q) => q.type === t); return x ? x.value : '00'; };
    const day = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Moscow', weekday: 'short', day: '2-digit', month: '2-digit' }).formatToParts(d);
    const dv = day.find((q) => q.type === 'day'); const mv = day.find((q) => q.type === 'month'); const wv = day.find((q) => q.type === 'weekday');
    const h = Number(get('hour')) % 24, mi = Number(get('minute')), se = Number(get('second'));
    return { h: h, mi: mi, se: se, mins: h * 60 + mi, sec: pad(h) + ':' + pad(mi) + ':' + pad(se), clock: pad(h) + ':' + pad(mi), date: (dv ? dv.value : '') + '.' + (mv ? mv.value : ''), day: wv ? wv.value : '' };
  }

  /* серверное время из событий кабинета (HH:MM или HH:MM:SS) → поправка к часам компьютера */
  function noteServerClock(mskText) {
    const m = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(String(mskText || '').trim());
    if (!m) return;
    const server = Number(m[1]) * 3600 + Number(m[2]) * 60 + (m[3] === undefined ? 0 : Number(m[3]));
    const sys = mskParts(new Date());
    const sysSec = sys.h * 3600 + sys.mi * 60 + sys.se;
    let diff = server - sysSec;
    if (diff > 43200) diff -= 86400;
    if (diff < -43200) diff += 86400;
    clockOffsetMs = diff * 1000;
  }

  function mskNow() {
    const p = mskParts(new Date(Date.now() + clockOffsetMs));
    p.mins = p.mins % 1440;
    return p;
  }

  function hm(v) {
    const m = /^(\d{1,2}):(\d{2})/.exec(String(v == null ? '' : v));
    if (!m) return null;
    const h = Number(m[1]), mi = Number(m[2]);
    if (h > 23 || mi > 59) return null;
    return { mins: h * 60 + mi, label: (h < 10 ? '0' : '') + h + ':' + (mi < 10 ? '0' : '') + mi };
  }

  /* строка плана, которая должна действовать сейчас */
  function activeRow(ivs, mins) {
    let best = null;
    (ivs || []).forEach((iv) => {
      const a = hm(iv.start);
      if (!a) return;
      let back = mins - a.mins;
      if (back < 0) back += 1440;
      if (!best || back < best.back) best = { iv: iv, back: back, at: a };
    });
    return best;
  }

  function stateSnapshot() {
    const now = mskNow();
    const byName = new Map(computers.map((c) => [String(c.name).toUpperCase(), c]));
    const want = new Map();
    const diff = [];
    let planned = 0;
    Object.keys(plans).forEach((name) => {
      const rows = (plans[name] || []).filter((i) => (i.name && String(i.name) !== '') || (i.price && !isNaN(Number(i.price))));
      if (!rows.length) return;
      planned++;
      const a = activeRow(rows, now.mins);
      if (!a) return;
      const price = Number(a.iv.price) || 0;
      if (!want.has(price)) want.set(price, []);
      want.get(price).push(name);
      const c = byName.get(String(name).toUpperCase());
      const site = c && c.tariff ? Number(String(c.tariff).replace(/[^\d]/g, '')) : null;
      if (site !== null && site !== price) diff.push({ name: name, site: site, want: price, from: a.at.label });
    });
    let next = null;
    Object.keys(plans).forEach((name) => {
      (plans[name] || []).forEach((iv) => {
        const a = hm(iv.start);
        if (!a) return;
        let d = a.mins - now.mins;
        if (d <= 0) d += 1440;
        if (!next || d < next.inMin) next = { name: name, at: a.label, inMin: d, price: Number(iv.price) || 0 };
      });
    });
    return { now: now, want: want, diff: diff, planned: planned, next: next };
  }

  /* цена, которая должна быть на foghub для этого компьютера сейчас */
  function expectedFh(name, mins) {
    const rows = (plans[name] || []).filter((i) => (i.name && String(i.name) !== '') || (i.price && !isNaN(Number(i.price))));
    const a = activeRow(rows, mins == null ? mskNow().mins : mins);
    if (!a) return 0;
    return fhPrice(Number(a.iv.price) || 0);
  }

  function fhTail(name) { const m = /(\d{1,4})\s*$/.exec(String(name || '')); return m ? m[1] : ''; }

  /* имя из плана -> строка списка foghub: точное имя, затем номер (b2z6 -> b2X6) */
  function fhRow(name) {
    const w = String(name).toLowerCase();
    const exact = fhComputers.filter((c) => String(c.name).toLowerCase() === w)[0];
    if (exact) return exact;
    const t = fhTail(name);
    if (!t) return null;
    const byTail = fhComputers.filter((c) => fhTail(c.name) === t);
    return byTail.length === 1 ? byTail[0] : null;
  }

  function fhSnapshot() {
    const now = mskNow();
    const diff = [];
    const skip = [];
    let total = 0;
    Object.keys(plans).forEach((name) => {
      if (!(plans[name] || []).length) return;
      const want = expectedFh(name, now.mins);
      if (!want) return;
      const c = fhRow(name);
      if (!c) { skip.push({ name: name, reason: 'нет в списке foghub' }); return; }
      total++;
      if (c.status === 'FH не доступен' || c.status === 'Требуется обновление') { skip.push({ name: name, reason: 'статус «' + c.status + '»' }); return; }
      if (c.fh === null || c.fh === undefined) { skip.push({ name: name, reason: 'цена FH на foghub не читается' }); return; }
      if (c.fh !== want) diff.push({ name: name, site: c.fh, want: want });
    });
    return { total: total, diff: diff, bad: diff.length, skip: skip };
  }

  function seenAgo(sec) {
    if (sec < 45) return 'только что';
    const m = Math.round(sec / 60);
    if (m < 60) return m + ' мин назад';
    const h = Math.floor(m / 60);
    return h + ' ч ' + (m % 60) + ' мин назад';
  }

  function renderState() {
    const s = stateSnapshot();
    const alive = connected && (Date.now() - lastSeenAt < ALIVE_MS);
    const set = (id, b, v, cls) => {
      const e = $(id); if (!e) return;
      const wantCls = 'stat' + (cls ? ' ' + cls : '');
      const bb = e.querySelector('b'), vv = e.querySelector('.v');
      /* пишем в DOM только когда текст действительно изменился: страница не «мерцает» */
      if (bb.textContent !== String(b)) bb.textContent = b;
      const vs = String(v || '');
      if (vv.textContent !== vs) vv.textContent = vs;
      if (e.className !== wantCls) e.className = wantCls;
    };

    const offMin = Math.round(Math.abs(clockOffsetMs) / 60000);
    set('#st_clock', s.now.sec, s.now.day + ', ' + s.now.date + ' · ' + (clockSource || 'часы компьютера') + (offMin >= 1 ? (' (поправка ' + (clockOffsetMs > 0 ? '+' : '−') + offMin + ' мин к часам ПК)') : ''), 'good');

    const seen = Math.max(0, Math.round((Date.now() - (lastSeenAt || 0)) / 1000));
    set('#st_link', alive ? 'есть' : 'нет',
      alive ? ('вкладка ' + (tabId || '—') + ', список обновлён ' + seenAgo(seen)) : 'откройте вкладку «Компьютеры» в кабинете',
      alive ? 'good' : 'bad');

    set('#st_sched', s.next ? s.next.at : '—',
      s.next ? ('следом: ' + s.next.name + ' → ' + (s.next.price || '?') + ' (через ' + s.next.inMin + ' мин)') : 'в плане нет строк с тарифом',
      s.next ? 'good' : 'warn');

    set('#st_now', s.planned ? (s.planned + ' компов') : 'план пуст',
      s.planned ? ('должен стоять тариф ' + Array.from(s.want.entries()).map((p) => p[0] + ' у ' + p[1].length).join(', ')) : 'нет строк с тарифом',
      s.planned ? 'good' : 'warn');

    set('#st_match', s.diff.length ? ('расхождений ' + s.diff.length) : (computers.length ? 'совпадает всё' : 'нет данных'),
      s.diff.length ? s.diff.map((d) => d.name + ' (' + d.site + ' → ' + d.want + ')').join(', ') : (computers.length ? 'по списку кабинета' : 'нажмите «Обновить список»'),
      s.diff.length ? 'bad' : (computers.length ? 'good' : 'warn'));

    const fh = fhSnapshot();
    set('#st_fh', fh.total ? (fh.bad ? 'расхождений ' + fh.bad : 'совпадает всё') : 'нет данных',
      fh.total
        ? (fh.bad ? fh.diff.slice(0, 6).map((d) => d.name + ' (' + d.site + ' → ' + d.want + ')').join(', ') : (fh.total + ' компов, цены по формуле тариф × 1,25'))
        : 'откройте вкладку foghub.ru/pc/index',
      fh.total ? (fh.bad ? 'bad' : 'good') : 'warn');
    if (fh.skip.length) set('#st_fh', 'пропусков ' + fh.skip.length, fh.skip.slice(0, 6).map((s) => s.name + ' — ' + s.reason).join(', '), 'warn');

    set('#st_run', running ? (runIndex + ' / ' + runTotal) : 'не выполняется',
      running ? ('сейчас ' + (runName || '—') + ' · сохранено ' + runDone) : (failedNames.length ? ('пропущены: ' + failedNames.join(', ')) : 'СТАРТ — прогнать план по расписанию'),
      running ? 'good' : (failedNames.length ? 'warn' : ''));

    const more = $('#statemore');
    if (more) {
      more.innerHTML = '';
      s.diff.slice(0, 20).forEach((d) => {
        const chip = el('span', 'chip bad', d.name + ': на сайте ' + d.site + ', по плану ' + d.want + ' (с ' + d.from + ')');
        more.appendChild(chip);
      });
      if (!s.diff.length && computers.length) more.appendChild(el('span', 'chip good', 'весь список кабинета соответствует плану'));
    }
  }

  /* ── список компьютеров ── */
  function visibleComputers() {
    const q = (($('#search') && $('#search').value) || '').trim().toLowerCase();
    const only = $('#onlyplans') && $('#onlyplans').checked;
    return computers.filter((c) => {
      if (q && String(c.name).toLowerCase().indexOf(q) < 0) return false;
      if (only && !(plans[c.name] || []).length) return false;
      return true;
    });
  }

  function renderList() {
    const box = $('#list');
    box.innerHTML = '';
    const shown = visibleComputers();
    $('#empty').classList.toggle('hidden', computers.length > 0);
    shown.forEach((c) => box.appendChild(pcBlock(c)));
    const note = $('#listnote');
    if (note) note.textContent = shown.length === computers.length ? (computers.length + ' компов') : ('показано ' + shown.length + ' из ' + computers.length);
    renderPills();
  }

  function editingNow() { const a = document.activeElement; return !!(a && $('#list').contains(a)); }

  function updatePcHeaders() {
    computers.forEach((c) => {
      const wrap = $('#list').querySelector('.pc[data-name="' + cssEsc(c.name) + '"]');
      if (!wrap) { renderList(); return; }
      const t = wrap.querySelector('.pc-tariff'); if (t) t.textContent = c.tariff ? String(c.tariff) : '—';
      const i = wrap.querySelector('.pc-id'); if (i) i.textContent = c.id ? ('#' + c.id) : '';
      wrap.title = [c.name, c.id ? ('#' + c.id) : '', c.tariff ? ('тариф ' + c.tariff) : 'тариф не указан', c.status || ''].filter(Boolean).join(' · ');
      const pl = wrap.querySelector('.pc-plan');
      if (pl) {
        const a = activeRow(plans[c.name] || [], mskNow().mins);
        const siteN = c.tariff ? Number(String(c.tariff).replace(/[^\d]/g, '')) : null;
        if (!a) { pl.textContent = ''; pl.className = 'pc-plan'; }
        else {
          const want = Number(a.iv.price) || 0;
          const okPlan = (siteN === want);
          pl.textContent = 'по плану ' + want + ' (с ' + a.at.label + ')' + (okPlan ? '' : (' · на сайте ' + (siteN === null ? '?' : siteN)));
          pl.className = 'pc-plan ' + (okPlan ? 'good' : 'bad');
        }
      }
    });
  }

  function markDot(name, kind) {
    const wrap = $('#list').querySelector('.pc[data-name="' + cssEsc(name) + '"]');
    if (!wrap) return;
    const dot = wrap.querySelector('.pc-dot');
    if (dot) dot.className = 'pc-dot ' + (kind === 'ok' ? 'ok' : kind === 'err' ? 'err' : 'run');
  }

  function pcBlock(c) {
    const wrap = el('div', 'pc' + (openName === c.name ? ' open' : ''));
    wrap.dataset.name = c.name;
    if (!plans[c.name]) plans[c.name] = [];
    const plan = plans[c.name];

    const head = el('div', 'pc-head');
    head.title = [c.name, c.id ? ('#' + c.id) : '', c.tariff ? ('тариф ' + c.tariff) : 'тариф не указан', c.status || ''].filter(Boolean).join(' · ');
    head.appendChild(el('span', 'pc-dot' + (plan.length ? ' ok' : '')));
    head.appendChild(el('span', 'pc-name', esc(c.name)));
    head.appendChild(el('span', 'pc-tariff', c.tariff ? esc(c.tariff) : '—'));
    const a = activeRow(plan, mskNow().mins);
    const siteN = c.tariff ? Number(String(c.tariff).replace(/[^\d]/g, '')) : null;
    if (a) {
      const want = Number(a.iv.price) || 0;
      const okPlan = (siteN === want);
      head.appendChild(el('span', 'pc-plan ' + (okPlan ? 'good' : 'bad'), okPlan ? ('план ' + want) : ('надо ' + want + ' / сайт ' + (siteN === null ? '?' : siteN))));
    }
    head.appendChild(el('span', 'pc-id', c.id ? ('#' + esc(c.id)) : ''));
    head.appendChild(el('span', 'pc-badge' + (plan.length ? ' has' : ''), plan.length ? (plan.length + ' стр.') : '0 стр.'));
    head.addEventListener('click', () => { openName = (openName === c.name) ? null : c.name; renderList(); });
    wrap.appendChild(head);

    const body = el('div', 'pc-body');
    const rows = el('div', 'rows');
    plan.forEach((iv, i) => rows.appendChild(rowBlock(c.name, iv, i)));
    if (!plan.length) rows.appendChild(el('div', 'hint', 'Строк нет: добавьте тариф из вкладки «Тарифы» и промежуток времени.'));
    body.appendChild(rows);

    const actions = el('div', 'pc-actions');
    const addBtn = el('button', 'btn small', '+ строка');
    addBtn.addEventListener('click', () => {
      if (!tariffs.length) { addLog('', 'нет списка тарифов — сначала «Обновить тарифы»', 'err'); return; }
      const last = plan[plan.length - 1];
      plan.push({ price: last ? last.price : tariffs[0].price, start: last ? last.start : '16:00', end: last ? last.end : '03:00', id: c.id || '' });
      savePlans(); renderList();
    });
    const runBtn = el('button', 'btn primary', 'Применить к «' + c.name + '»');
    runBtn.addEventListener('click', () => confirmAndRun([{ name: c.name, id: c.id, intervals: plans[c.name] || [] }]));
    const clearBtn = el('button', 'btn small', 'убрать строки');
    clearBtn.addEventListener('click', () => { plans[c.name] = []; savePlans(); renderList(); });
    const copyBtn = el('button', 'btn small', 'копировать набор на…');
    copyBtn.addEventListener('click', () => openCopyPanel(wrap, c));
    actions.appendChild(addBtn); actions.appendChild(runBtn); actions.appendChild(clearBtn); actions.appendChild(copyBtn);
    body.appendChild(actions);

    wrap.appendChild(body);
    return wrap;
  }

  /* копирование набора строк одного компьютера на выбранные другие */
  function openCopyPanel(wrap, source) {
    commitAll();
    const src = (plans[source.name] || []).map((iv) => ({ name: iv.name, price: iv.price, start: iv.start, end: iv.end }));
    if (!src.length) { addLog('', 'у ' + source.name + ' нет строк для копирования', 'err'); return; }
    const others = computers.filter((c) => c.name !== source.name);
    if (!others.length) { addLog('', 'нет других компьютеров для копирования', 'err'); return; }

    const old = wrap.querySelector('.copypanel');
    if (old) { old.remove(); return; }

    const panel = el('div', 'copypanel');
    panel.appendChild(el('div', 'copytitle', 'Скопировать ' + src.length + ' стр(ок) «' + source.name + '» на компьютеры:'));
    const list = el('div', 'copylist');
    const boxes = [];
    others.forEach((c) => {
      const lab = el('label', 'copyitem');
      const cb = el('input'); cb.type = 'checkbox'; cb.value = c.name;
      const has = (plans[c.name] || []).length;
      lab.appendChild(cb);
      lab.appendChild(el('span', 'copyname', esc(c.name) + (has ? (' (уже есть ' + has + ' стр.)') : '')));
      list.appendChild(lab); boxes.push({ cb: cb, name: c.name });
    });
    panel.appendChild(list);

    const bar = el('div', 'copybar');
    const allBtn = el('button', 'btn small', 'выбрать все');
    allBtn.addEventListener('click', () => boxes.forEach((b) => { b.cb.checked = true; }));
    const noneBtn = el('button', 'btn small', 'снять');
    noneBtn.addEventListener('click', () => boxes.forEach((b) => { b.cb.checked = false; }));
    const goBtn = el('button', 'btn primary', 'скопировать');
    const cancelBtn = el('button', 'btn small', 'отмена');
    cancelBtn.addEventListener('click', () => panel.remove());
    goBtn.addEventListener('click', () => {
      const targets = boxes.filter((b) => b.cb.checked).map((b) => b.name);
      if (!targets.length) { addLog('', 'не выбран ни один компьютер для копирования', 'err'); return; }
      targets.forEach((n) => {
        const c = computers.find((x) => x.name === n) || { name: n, id: '' };
        plans[n] = src.map((iv) => ({ name: iv.name, price: iv.price, start: iv.start, end: iv.end, id: c.id || '' }));
      });
      savePlans();
      addLog('', 'скопировано ' + src.length + ' стр(ок) с ' + source.name + ' на ' + targets.length + ': ' + targets.join(', '));
      renderList();
    });
    bar.appendChild(allBtn); bar.appendChild(noneBtn); bar.appendChild(goBtn); bar.appendChild(cancelBtn);
    panel.appendChild(bar);
    wrap.appendChild(panel);
  }

  function rowBlock(name, iv, index) {
    const row = el('div', 'row');
    const read = () => {
      const sel = String(price.value || '');
      const parts = sel.split('|');
      return { name: parts[0] || '', price: parseInt(parts[1], 10) || 0, start: time1.read(), end: time2.read(), id: iv.id || '' };
    };
    const save = () => {
      const r = read();
      plans[name][index] = r;
      if (r.price && r.price < TARIFF_MIN) addLog(name, '⚠ тариф ' + r.price + ' ниже минимума платформы ' + TARIFF_MIN + ' — строку надо исправить, на foghub цена не будет выставлена', 'warn');
      savePlans();
    };
    const deb = debounce(save, 250);

    const price = el('select', 'price');
    const fhChip = el('span', 'fhchip', '');
    const syncFh = () => {
      const t = parseInt(String(price.value || '').split('|')[1], 10) || 0;
      if (!t) { fhChip.textContent = ''; return; }
      const fh = fhPrice(t);
      fhChip.textContent = '→ FH ' + fh;
      fhChip.className = 'fhchip' + (t < TARIFF_MIN ? ' low' : '');
      fhChip.title = t < TARIFF_MIN
        ? ('тариф ' + t + ' ниже минимума платформы ' + TARIFF_MIN + ' — исправьте')
        : ('цена foghub = ' + t + ' × ' + FH_FACTOR + ' = ' + fh);
    };
    const keyOf = (t) => String(t.name == null ? t.price : t.name) + '|' + String(t.price);
    if (!tariffs.length) {
      const o = el('option', null, 'нет тарифов'); o.value = ''; price.appendChild(o);
    } else {
      tariffs.forEach((t) => {
        const label = (t.name && String(t.name) !== String(t.price)) ? (t.name + ' — ' + t.price + ' ₽/час') : (t.price + ' ₽/час');
        const o = el('option', null, esc(label)); o.value = keyOf(t); price.appendChild(o);
      });
    }
    let wantKey = (iv.name != null && iv.name !== '') ? keyOf({ name: iv.name, price: iv.price }) : String(iv.price == null ? '' : iv.price);
    if (iv.name == null || iv.name === '') {
      const byPrice = tariffs.find((t) => String(t.price) === String(iv.price));
      if (byPrice) wantKey = keyOf(byPrice);
    }
    price.value = wantKey;
    if (!Array.prototype.some.call(price.options, (o) => o.value === wantKey)) {
      if (tariffs.length) {
        const o = el('option', null, '— tariff сохранён, но его нет в списке: ' + (iv.name || iv.price) + ' — выберите заново');
        o.value = '';
        price.insertBefore(o, price.firstChild);
        price.value = '';
        addLog(name, '⚠ сохранённый тариф ' + (iv.name || iv.price) + ' не найден среди тарифов страницы «Тарифы»: ' + tariffs.map((x) => x.label).join(', ') + ' — строка не будет выполнена, пока не выберете тариф', 'warn');
      }
    }
    price.addEventListener('change', () => { syncFh(); save(); });
    syncFh();

    const time1 = timeCell(iv.start, deb, save);
    const time2 = timeCell(iv.end, deb, save);

    const del = el('button', 'del', '×');
    del.title = 'удалить строку';
    del.addEventListener('click', () => { plans[name].splice(index, 1); savePlans(); renderList(); });

    row.appendChild(el('span', 'lbl', 'тариф'));
    row.appendChild(price);
    row.appendChild(fhChip);
    row.appendChild(el('span', 'lbl', 'начало'));
    row.appendChild(time1.node);
    row.appendChild(el('span', 'arrow', '→'));
    row.appendChild(el('span', 'lbl', 'конец'));
    row.appendChild(time2.node);
    row.appendChild(del);
    return row;
  }

  function timeCell(value, onChange, onSave) {
    const v = normHM(value) || '00:00';
    const node = el('span', 'tc');
    const hh = el('input', 'hh'); hh.type = 'text'; hh.inputMode = 'numeric'; hh.maxLength = 2; hh.value = v.slice(0, 2); hh.title = 'часы';
    const mm = el('input', 'mm'); mm.type = 'text'; mm.inputMode = 'numeric'; mm.maxLength = 2; mm.value = v.slice(3, 5); mm.title = 'минуты';
    const colon = el('span', 'colon', ':');
    const clockBtn = el('button', 'btn small', '◷'); clockBtn.title = 'выбрать время мышкой';
    node.appendChild(hh); node.appendChild(colon); node.appendChild(mm); node.appendChild(clockBtn);

    [hh, mm].forEach((inp) => {
      inp.addEventListener('input', () => { inp.value = inp.value.replace(/\D/g, '').slice(0, 2); onChange(); });
      inp.addEventListener('blur', () => { inp.value = inp.value.replace(/\D/g, '').slice(0, 2); onSave(); });
      inp.addEventListener('wheel', (e) => e.preventDefault(), { passive: false });
      inp.addEventListener('keydown', (e) => { if (e.key === 'ArrowUp' || e.key === 'ArrowDown') e.preventDefault(); });
    });

    const read = () => pad(clamp(parseInt(hh.value, 10), 0, 23)) + ':' + pad(clamp(parseInt(mm.value, 10), 0, 59));
    clockBtn.addEventListener('click', (e) => {
      e.preventDefault();
      openPicker(clockBtn, read(), (h, m) => { hh.value = pad(h); mm.value = pad(m); onSave(); });
    });
    return { node: node, read: read };
  }

  function commitAll() {
    $$('#list .pc.open').forEach((wrap) => {
      const name = wrap.dataset.name;
      $$('.row', wrap).forEach((row, i) => {
        const price = row.querySelector('.price');
        const cells = $$('.tc', row);
        if (!price || cells.length < 2) return;
        if (!plans[name]) plans[name] = [];
        const mk = (cell) => pad(clamp(parseInt(cell.querySelector('.hh').value, 10), 0, 23)) + ':' + pad(clamp(parseInt(cell.querySelector('.mm').value, 10), 0, 59));
        const sel = String(price.value || '').split('|');
        plans[name][i] = { name: sel[0] || '', price: parseInt(sel[1], 10) || 0, start: mk(cells[0]), end: mk(cells[1]), id: (plans[name][i] && plans[name][i].id) || '' };
      });
    });
    savePlans();
  }

  function debounce(fn, ms) { let t = null; return () => { clearTimeout(t); t = setTimeout(fn, ms); }; }
  function normHM(v) { const m = /(\d{1,2})[:.](\d{1,2})/.exec(String(v || '')); return m ? (pad(clamp(parseInt(m[1], 10), 0, 23)) + ':' + pad(clamp(parseInt(m[2], 10), 0, 59))) : null; }

  /* ── сиротские планы: план есть, компьютера на странице нет ── */
  function renderOrphans() {
    const box = $('#orphans');
    const known = computers.map((c) => c.name.toUpperCase());
    const orphans = Object.keys(plans).filter((n) => (plans[n] || []).length && known.indexOf(n.toUpperCase()) < 0);
    if (!orphans.length) { box.classList.add('hidden'); box.innerHTML = ''; return; }
    box.classList.remove('hidden');
    box.innerHTML = '<div class="orphans-title">Планы есть, а самих компьютеров на странице нет: ' + orphans.map(esc).join(', ') + '</div>' +
      '<div class="hint">Это компьютер с другой страницы списка или с другим именем. Удалить: <button id="orphandel" class="small">удалить эти планы</button></div>';
    $('#orphandel').addEventListener('click', () => { orphans.forEach((n) => { plans[n] = []; }); savePlans(); renderOrphans(); });
  }

  /* ── выбор времени мышкой ── */
  function openPicker(anchor, current, apply) {
    const box = $('#picker');
    if (!box.classList.contains('hidden') && box.dataset.for === current()) { closePicker(); return; }
    box.innerHTML = '';
    box.dataset.for = current();
    const parts = (current() || '00:00').split(':');
    let selH = clamp(parseInt(parts[0], 10), 0, 23);
    let selM = clamp(parseInt(parts[1], 10), 0, 59);
    const build = (title, values, chosen, onpick) => {
      box.appendChild(el('h4', null, esc(title)));
      const g = el('div', 'grid');
      values.forEach((v) => { const b = el('button', v === chosen ? 'on' : '', pad(v)); b.addEventListener('click', () => { onpick(v); closePicker(); }); g.appendChild(b); });
      box.appendChild(g);
    };
    const hours = []; for (let h = 0; h < 24; h++) hours.push(h);
    const minutes = []; for (let m = 0; m < 60; m += 5) minutes.push(m);
    build('часы (по Москве)', hours, selH, (v) => { selH = v; apply(selH, selM); });
    build('минуты', minutes, selM, (v) => { selM = v; apply(selH, selM); });
    const foot = el('div', 'foot');
    const nowBtn = el('button', 'btn small', 'сейчас по Москве');
    nowBtn.addEventListener('click', () => { const p = String(clockText || '').split(':'); apply(clamp(parseInt(p[0], 10), 0, 23), clamp(parseInt(p[1], 10), 0, 59)); closePicker(); });
    const closeBtn = el('button', 'btn small', 'закрыть');
    closeBtn.addEventListener('click', closePicker);
    foot.appendChild(nowBtn); foot.appendChild(closeBtn); box.appendChild(foot);
    const r = anchor.getBoundingClientRect();
    box.style.left = Math.min(window.innerWidth - 360, Math.max(10, r.left - 150)) + 'px';
    box.style.top = (r.bottom + 6) + 'px';
    box.classList.remove('hidden');
  }
  function closePicker() { const b = $('#picker'); b.classList.add('hidden'); b.dataset.for = ''; }
  document.addEventListener('mousedown', (e) => {
    const b = $('#picker');
    if (b.classList.contains('hidden') || b.contains(e.target)) return;
    if (e.target.classList && e.target.textContent === '◷') return;
    closePicker();
  }, true);

  /* ── журнал: хранится в хранилище расширения, перезагрузка страницы его не теряет ── */
  const LOG_KEY = 'fogplay_log';
  const LOG_MAX = 800;
  let logLines = 0;
  let logStore = [];
  let logSaveTimer = null;
  function renderLogCount() { const c = $('#logcount'); if (c) c.textContent = logLines ? ('строк: ' + logLines) : ''; }
  function renderCounters() { const c = $('#counters'); if (c) c.textContent = ' · событий от кабинета: ' + eventCount + (events ? (' (последнее: ' + events + ')') : ''); }

  function logSaveSoon() {
    if (logSaveTimer) return;
    logSaveTimer = setTimeout(() => {
      logSaveTimer = null;
      try { chrome.storage.local.set({ [LOG_KEY]: logStore.slice(-LOG_MAX) }); } catch (e) {}
    }, 700);
  }

  function logAppend(at, text, cls) {
    logStore.push({ at: at, text: text, cls: cls || '' });
    if (logStore.length > LOG_MAX) logStore = logStore.slice(-LOG_MAX);
    logSaveSoon();
  }

  function logPaint(entry) {
    const box = $('#log');
    const line = el('div', '', '<span class="t">' + esc(entry.at || '') + '</span> ' + esc(entry.text) + '<span class="rep"></span>');
    if (entry.cls) line.className = entry.cls;
    if (entry.count > 1) line.querySelector('.rep').textContent = ' ×' + entry.count;
    box.appendChild(line);
    logLines++;
    while (box.children.length > LOG_MAX) { box.removeChild(box.firstChild); logLines--; }
    return line;
  }

  function mskStamp(d) {
    try {
      return new Intl.DateTimeFormat('ru-RU', { timeZone: 'Europe/Moscow', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false, hourCycle: 'h23' }).format(d || new Date());
    } catch (e) {
      return (d || new Date()).toLocaleTimeString('ru-RU', { hour12: false, hourCycle: 'h23' });
    }
  }

  /* одинаковые строки не плодят журнал: они складываются в одну с счётчиком (15 мин окно) */
  const DEDUPE_MS = 15 * 60000;
  const logSeen = new Map();

  function addLog(at, text, cls) {
    const stamp = at || mskStamp();
    let kind = cls || '';
    if (!kind) {
      if (/✓|готово|сохранено|команда:|получен/.test(text)) kind = 'ok';
      else if (/✗|⚠|останов|таймаут|не найден|нет ответов|ошибка|не удалось|не удалась/.test(text)) kind = 'err';
      else if (/пауза|шаг /.test(text)) kind = 'warn';
    }
    const key = text.replace(/\d+/g, '#').replace(/\s+/g, ' ').trim().slice(0, 140);
    const now = Date.now();
    const hit = logSeen.get(key);
    if (hit && hit.entry && now - hit.lastAt < DEDUPE_MS) {
      hit.lastAt = now;
      hit.count = (hit.count || 1) + 1;
      hit.entry.count = hit.count;
      hit.entry.at = stamp;
      if (hit.node && hit.node.querySelector('.rep')) hit.node.querySelector('.rep').textContent = ' ×' + hit.count;
      logSaveSoon();
      renderLogCount();
      return;
    }
    logAppend(stamp, text, kind);
    const entry = logStore[logStore.length - 1];
    logSeen.set(key, { lastAt: now, count: 1, entry: entry, node: null });
    try {
      const node = logPaint(entry);
      const rec = logSeen.get(key);
      if (rec) rec.node = node;
      const box = $('#log');
      if (box) box.scrollTop = box.scrollHeight;
    } catch (e) {
      /* отрисовка строки не удалась (например, нет элемента журнала):
         перестраиваем журнал из хранилища целиком — он снова живой */
      try { logRebuild(); } catch (e2) {}
    }
    renderLogCount();
  }

  /* полная перестройка журнала из хранилища: страховка от «счётчик растёт, журнал молчит» */
  function logRebuild() {
    const box = $('#log');
    if (!box) return;
    box.innerHTML = '';
    logLines = 0;
    const tail = logStore.slice(-300);
    tail.forEach((entry) => {
      let node = null;
      try { node = logPaint(entry); } catch (e) {}
      if (node) logSeen.forEach((v) => { if (v.entry === entry) v.node = node; });
    });
    box.scrollTop = box.scrollHeight;
    renderLogCount();
  }

  function logRestore(cb) {
    chrome.storage.local.get([LOG_KEY], (o) => {
      const saved = o[LOG_KEY];
      if (Array.isArray(saved) && saved.length) {
        logStore = saved.slice(-LOG_MAX);
        const box = $('#log');
        box.innerHTML = '';
        logLines = 0;
        logSeen.clear();
        logStore.forEach((entry) => {
          const node = logPaint(entry);
          const key = String(entry.text || '').replace(/\d+/g, '#').replace(/\s+/g, ' ').trim().slice(0, 140);
          logSeen.set(key, { lastAt: Date.now(), count: entry.count || 1, entry: entry, node: node });
        });
        box.scrollTop = box.scrollHeight;
        renderLogCount();
        addLog('', 'журнал восстановлен из хранилища (' + logLines + ' строк)');
      }
      if (cb) cb();
    });
  }

  function logClear() {
    logStore = [];
    logLines = 0;
    logSeen.clear();
    $('#log').innerHTML = '';
    try { chrome.storage.local.set({ [LOG_KEY]: [] }); } catch (e) {}
    renderLogCount();
  }

  /* ── пуск с подтверждением ── */
  function describeInterval(i) {
    const t = (i.name && String(i.name) !== String(i.price)) ? (i.name + ' (' + i.price + ')') : String(i.price);
    return t + ' ' + i.start + '–' + i.end;
  }

  function confirmAndRun(plan) {
    commitAll();
    let skipped = 0;
    const clean = (plan || []).map((p) => {
      const okIntervals = (p.intervals || []).filter((i) => (i.name && String(i.name) !== '') || (i.price && !isNaN(Number(i.price))));
      skipped += (p.intervals || []).length - okIntervals.length;
      return { name: p.name, id: p.id, intervals: okIntervals };
    }).filter((p) => p.intervals.length);
    if (skipped) addLog('', '⚠ пропущено строк без выбранного тарифа: ' + skipped + ' — тариф обязателен', 'warn');
    if (!clean.length) { addLog('', 'нет ни одной строки: добавьте тариф и время у компьютера', 'err'); return; }
    const changes = clean.reduce((s, p) => s + p.intervals.length, 0);
    addLog('', 'старт: ' + clean.map((p) => p.name).join(', ') + ' · изменений ' + changes);
    failedNames = [];
    running = true; runTotal = clean.length; runIndex = 0; runDone = 0; runName = clean[0].name;
    renderProgress();
    sendSettings();
    cmd({ cmd: 'run', plan: clean }, (ok) => { if (!ok) addLog('', 'команда запуска не дошла до вкладки кабинета', 'err'); });
    lastRunNames = clean.map((p) => p.name);
    /* foghub стартует ПОСЛЕ того, как fogplay закончит (см. обработчик 'done'):
       одновременно две площадки ломают логику пауз и проверок */
    if (lastRunNames.length) addLog('', 'foghub: будет запущен после завершения fogplay');
  }

  /* foghub: по той же строке плана, но цена = тариф × 1,25 */
  function runFh(names) {
    if (!names || !names.length) return;
    refreshFhTabs(() => {
      if (!fhTabId) { addLog('', 'foghub: вкладка cabinets не найдена — откройте https://foghub.ru/pc/index', 'err'); return; }
      const now = mskNow().mins;
      const withPrice = names.map((n) => ({ name: n, price: expectedFh(n, now) })).filter((p) => p.price > 0);
      /* компы с тарифом ниже минимума платформы ИСКЛЮЧАЕМ из плана (как и в фоновом скрипте):
         раньше здесь только логировали, а цена всё равно уходила на foghub */
      const low = withPrice.filter((p) => (p.price / FH_FACTOR) < TARIFF_MIN);
      const plan = withPrice.filter((p) => (p.price / FH_FACTOR) >= TARIFF_MIN);
      if (low.length) addLog('', 'foghub: пропущено из-за минимума платформы ' + TARIFF_MIN + ': ' + low.map((p) => p.name).join(', '), 'warn');
      if (!plan.length) { addLog('', 'foghub: менять нечего — ни у одного компьютера нет активной строки с тарифом'); return; }
      addLog('', 'foghub: запускаю установку цен (' + plan.length + ' компов) — ' + plan.map((p) => p.name + '→' + p.price).join(', '));
      cmdFh({ cmd: 'cfg', cfg: settings });
      const sendFhRun = (attempt) => {
        cmdFh({ cmd: 'run', plan: plan }, (ok) => {
          if (ok) return;
          if (attempt < 2) {
            addLog('', 'foghub: вкладка не отвечает — повторяю команду через 5 с (попытка ' + (attempt + 1) + ' из 2)', 'warn');
            setTimeout(() => sendFhRun(attempt + 1), 5000);
          } else addLog('', 'foghub: команда запуска не дошла до вкладки (2 попытки) — откройте https://foghub.ru/pc/index', 'err');
        });
      };
      sendFhRun(1);
    });
  }

  function runAll() {
    const plan = computers.filter((c) => (plans[c.name] || []).length).map((c) => ({ name: c.name, id: c.id, intervals: plans[c.name] }));
    if (!plan.length) { addLog('', 'ни у одного компьютера на странице нет строк', 'err'); return; }
    confirmAndRun(plan);
  }

  function retryFailed() {
    const plan = failedNames.map((n) => ({ name: n, id: (computers.find((c) => c.name === n) || {}).id || '', intervals: plans[n] || [] }))
      .filter((p) => p.intervals.length);
    if (!plan.length) { addLog('', 'повторять нечего: пропущенных нет'); return; }
    confirmAndRun(plan);
  }

  function renderRetry() { const b = $('#retry'); if (b) { b.disabled = !failedNames.length; b.textContent = failedNames.length ? ('Повторить пропущенных (' + failedNames.length + ')') : 'Повторить пропущенных'; } }

  function sendSettings() { cmd({ cmd: 'cfg', cfg: settings }); cmdFh({ cmd: 'cfg', cfg: settings }); }

  /* ── уведомления ntfy: имя топика хранится зашифрованным (AES-GCM), в код и git не попадает ── */
  const NT_KEY = 'fogplay_nt_key';
  const NT_DATA_KEY = 'fogplay_nt_data';
  const NT_IV_KEY = 'fogplay_nt_iv';

  function bufToB64(buf) { const u = new Uint8Array(buf); let s = ''; for (let i = 0; i < u.length; i++) s += String.fromCharCode(u[i]); return btoa(s); }
  function b64ToBuf(b64) { const s = atob(b64); const u = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i); return u; }

  function ntCryptoKey(cb) {
    chrome.storage.local.get([NT_KEY], (o) => {
      if (o[NT_KEY]) {
        crypto.subtle.importKey('raw', b64ToBuf(o[NT_KEY]), 'AES-GCM', false, ['encrypt', 'decrypt']).then((k) => cb(k)).catch(() => cb(null));
        return;
      }
      const secret = new Uint8Array(32);
      crypto.getRandomValues(secret);
      chrome.storage.local.set({ [NT_KEY]: bufToB64(secret) }, () => {
        crypto.subtle.importKey('raw', secret, 'AES-GCM', false, ['encrypt', 'decrypt']).then((k) => cb(k)).catch(() => cb(null));
      });
    });
  }

  function ntLoad(cb) {
    chrome.storage.local.get([NT_DATA_KEY, NT_IV_KEY], (o) => {
      if (!o[NT_DATA_KEY] || !o[NT_IV_KEY]) { cb(null); return; }
      ntCryptoKey((key) => {
        if (!key) { cb(null); return; }
        crypto.subtle.decrypt({ name: 'AES-GCM', iv: b64ToBuf(o[NT_IV_KEY]) }, key, b64ToBuf(o[NT_DATA_KEY]))
          .then((plain) => { let s = null; try { s = JSON.parse(new TextDecoder().decode(plain)); } catch (e) { s = null; } cb(s && s.topic ? s : null); })
          .catch(() => cb(null));
      });
    });
  }

  function ntTopicOk(t) { return /^[a-z0-9_-]{4,40}$/.test(String(t || '')); }

  function ntSave(topic, cb) {
    const t = norm2(topic).toLowerCase();
    if (!ntTopicOk(t)) { addLog('', 'ntfy: имя топика нужно 4–40 символов: латиница, цифры, дефис или подчёркивание', 'err'); if (cb) cb(false); return; }
    ntCryptoKey((key) => {
      if (!key) { addLog('', 'ntfy: не удалось подготовить шифрование', 'err'); if (cb) cb(false); return; }
      const iv = new Uint8Array(12);
      crypto.getRandomValues(iv);
      crypto.subtle.encrypt({ name: 'AES-GCM', iv: iv }, key, new TextEncoder().encode(JSON.stringify({ topic: t }))).then((cipher) => {
        chrome.storage.local.set({ [NT_DATA_KEY]: bufToB64(cipher), [NT_IV_KEY]: bufToB64(iv) }, () => {
          addLog('', 'ntfy: сохранено (топик ' + t + '), уведомление — только об отсутствии входа', 'ok');
          $('#ntopic').value = t;
          renderTgState({ topic: t });
          if (cb) cb(true);
        });
      }).catch((e) => { addLog('', 'ntfy: шифрование не удалось: ' + (e && e.message || e), 'err'); if (cb) cb(false); });
    });
  }

  function ntDelete() {
    chrome.storage.local.remove([NT_DATA_KEY, NT_IV_KEY], () => {
      addLog('', 'ntfy: настройки удалены из хранилища расширения');
      renderTgState(null);
    });
  }

  function ntSend(title, text, cb) {
    ntLoad((s) => {
      if (!s || !s.topic) { addLog('', 'ntfy: топик не настроен — впишите имя и нажмите «сохранить»', 'err'); if (cb) cb(false); return; }
      fetch('https://ntfy.sh/' + encodeURIComponent(s.topic), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        /* текст можно кириллицей: он едет в теле JSON, а не в заголовках */
        body: JSON.stringify({ title: title, message: text, priority: 4, tags: ['warning'] }),
      }).then((r) => {
        if (r.ok) { addLog('', 'ntfy: уведомление отправлено', 'ok'); if (cb) cb(true); return; }
        addLog('', 'ntfy: не отправлено — ответ ' + r.status + '. Проверьте, что этот топик подписан в приложении', 'err');
        if (cb) cb(false);
      }).catch((e) => { addLog('', 'ntfy: отправка не удалась: ' + (e && e.message || e), 'err'); if (cb) cb(false); });
    });
  }

  function ntGenerate() {
    const rnd = new Uint8Array(4);
    crypto.getRandomValues(rnd);
    return 'vp-' + Array.from(rnd).map((b) => (b % 36).toString(36)).join('') + '-' + Math.random().toString(36).slice(2, 6);
  }

  function renderTgState(s) {
    const box = $('#tgstate');
    if (!box) return;
    box.textContent = s ? ('настроено: топик ' + s.topic) : 'не настроено';
  }

  /* ── хранилище ── */
  function savePlans() { chrome.storage.local.set({ [PLANS_KEY]: plans }); renderSched(); renderState(); }
  function saveSettings() { chrome.storage.local.set({ [SETTINGS_KEY]: settings }); }

  function boot() {
    chrome.storage.local.get([PLANS_KEY, SETTINGS_KEY, TARIFFS_KEY, STATE_KEY, FH_STATE_KEY], (o) => {
      plans = o[PLANS_KEY] || {};
      settings = Object.assign(settings, o[SETTINGS_KEY] || {});
      delete settings.autoRun; /* старый флаг больше не используется: расписание работает всегда */
      tariffs = dedupeTariffs(o[TARIFFS_KEY] || []);
      const st = o[STATE_KEY];
      if (st && st.computers) { computers = st.computers; clockText = st.msk || clockText; clockSource = st.clockSource || ''; lastSeenAt = st.at || 0; connected = true; }
      const fst = o[FH_STATE_KEY];
      if (fst && fst.computers) { fhComputers = fst.computers; fhLastSeen = fst.at || 0; fhConnected = true; }
      $('#gapmin').value = settings.minGapMs;
      $('#gapmax').value = settings.maxGapMs;
      $('#attempts').value = settings.attempts;
      renderStatus(); renderList(); renderOrphans(); renderRetry(); renderPills(); renderProgress(); renderSched();
      const v = $('#ver'); if (v) v.textContent = VERSION;
      ntLoad((s) => renderTgState(s));
        refreshTabs(() => {
          addLog('', 'загрузка (из сохранённого): расширение ' + VERSION + ' · планов ' + Object.keys(plans).filter((n) => (plans[n] || []).length).length + ', компов ' + computers.length + ', тарифов ' + tariffs.length + ', вкладка ' + (tabId || '—') + ' · пауза ' + Math.round(settings.minGapMs / 1000) + '–' + Math.round(settings.maxGapMs / 1000) + ' с');
          if (tabId) { cmd({ cmd: 'cfg', cfg: settings }); cmd({ cmd: 'ping' }); }
        });
        refreshFhTabs(() => {
          addLog('', 'foghub: компов из сохранённого списка ' + fhComputers.length + ', вкладка ' + (fhTabId || '—'));
          if (fhTabId) { cmdFh({ cmd: 'cfg', cfg: settings }); cmdFh({ cmd: 'ping' }); }
      });
    });
  }

  function buildPlan() {
    commitAll();
    return computers.filter((c) => (plans[c.name] || []).length)
      .map((c) => ({ name: c.name, id: c.id, intervals: (plans[c.name] || []).filter((i) => (i.name && String(i.name) !== '') || (i.price && !isNaN(Number(i.price)))) }))
      .filter((p) => p.intervals.length);
  }

  function surveyNow() {
    const clean = buildPlan();
    if (!clean.length) { addLog('', 'сбор состояния: ни у одного компьютера нет строк с тарифом', 'err'); return; }
    addLog('', 'запрос: собрать состояние (' + clean.length + ' компов в плане, без изменений на сайте)');
    cmd({ cmd: 'survey', plan: clean });
  }

  $('#refresh').addEventListener('click', () => { addLog('', 'запрос: обновить список'); refreshTabs(() => cmd({ cmd: 'collect' })); });
  $('#survey').addEventListener('click', surveyNow);
  $('#tariffs').addEventListener('click', () => { addLog('', 'запрос: сходить во вкладку «Тарифы»'); cmd({ cmd: 'tariffs' }); });
  $('#start').addEventListener('click', runAll);
  $('#retry').addEventListener('click', retryFailed);
  $('#check').addEventListener('click', () => {
    addLog('', 'проверка связи');
    const before = lastEventAt;
    refreshTabs(() => {
      if (!tabId) { addLog('', 'вкладки fogplay.mts.ru не найдены', 'err'); return; }
      cmd({ cmd: 'ping' }, (ok) => {
        if (!ok) { addLog('', 'скрипт во вкладке не отвечает: chrome://extensions → «Подробно» → «Доступ к сайтам» → «На всех сайтах», затем Ctrl+Shift+R на вкладке кабинета', 'err'); return; }
        addLog('', 'команда доставлена во вкладку ' + tabId);
      });
      setTimeout(() => { addLog(lastEventAt === before ? 'ответа от вкладки кабинета нет' : 'ответ от вкладки кабинета получен', lastEventAt === before ? '' : '', lastEventAt === before ? 'err' : 'ok'); }, 6000);
    });
  });
  $('#stop').addEventListener('click', () => {
    addLog('', 'запрос: стоп (обе площадки)');
    cmd({ cmd: 'stop' });
    cmdFh({ cmd: 'stop' }, (ok) => { if (!ok) addLog('', 'foghub: команда стоп не доставлена (вкладка не выбрана или не отвечает)', 'warn'); });
    running = false; failedNames = failedNames.slice(); renderProgress(); renderStatus();
  });
  $('#clearlog').addEventListener('click', () => { logClear(); addLog('', 'журнал очищен (и в хранилище тоже)'); });
  const copyBtn = $('#copylog');
  if (copyBtn) copyBtn.addEventListener('click', () => {
    const all = logStore.map((l) => (l.at || '') + ' ' + l.text + (l.count > 1 ? (' (повторено ' + l.count + ' раз)') : '')).join('\n');
    if (!all) { addLog('', 'журнал пустой — копировать нечего'); return; }
    copyText(all, (ok) => addLog('', ok ? ('журнал скопирован в буфер обмена (' + logStore.length + ' строк)') : 'не удалось скопировать: браузер не дал доступ к буферу обмена', ok ? 'ok' : 'err'));
  });

  function copyText(text, cb) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(() => cb && cb(true)).catch(() => fallbackCopy(text, cb));
      return;
    }
    fallbackCopy(text, cb);
  }
  function fallbackCopy(text, cb) {
    try {
      const ta = document.createElement('textarea');
      ta.value = text; ta.style.position = 'fixed'; ta.style.left = '-9999px';
      document.body.appendChild(ta); ta.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(ta);
      if (cb) cb(ok);
    } catch (e) { if (cb) cb(false); }
  }
  $('#tab').addEventListener('change', (e) => { tabId = parseInt(e.target.value, 10) || null; addLog('', 'выбрана вкладка ' + tabId); cmd({ cmd: 'ping' }); });
  const fhSel = $('#fhtab');
  if (fhSel) fhSel.addEventListener('change', (e) => { fhTabId = parseInt(e.target.value, 10) || null; addLog('', 'foghub: выбрана вкладка ' + fhTabId); cmdFh({ cmd: 'ping' }); });
  const fhBtn = $('#fhlist');
  if (fhBtn) fhBtn.addEventListener('click', () => {
    refreshFhTabs(() => {
      if (!fhTabId) { addLog('', 'foghub: вкладка cabinets не найдена — откройте https://foghub.ru/pc/index', 'err'); return; }
      addLog('', 'foghub: запрашиваю список компьютеров и цены');
      cmdFh({ cmd: 'collect' }, (ok) => { if (!ok) addLog('', 'foghub: вкладка не отвечает', 'err'); });
    });
  });

  const nSaveBtn = $('#nsave');
  if (nSaveBtn) nSaveBtn.addEventListener('click', () => ntSave($('#ntopic').value));
  const nGenBtn = $('#ngen');
  if (nGenBtn) nGenBtn.addEventListener('click', () => { const t = ntGenerate(); $('#ntopic').value = t; addLog('', 'ntfy: предложен топик ' + t + ' — в приложении ntfy подпишитесь на него, затем сохраните здесь'); });
  const nTestBtn = $('#ntest');
  if (nTestBtn) nTestBtn.addEventListener('click', () => ntSend('FogPlay: пробное уведомление', 'Дальше я пишу только когда нет входа в кабинет fogplay или foghub.'));
  const nDelBtn = $('#ndel');
  if (nDelBtn) nDelBtn.addEventListener('click', ntDelete);

  /* перенос настроек между установками (распакованная версия → CRX):
     экспорт всех ключей хранилища в файл и импорт из файла */
  const MIG_KEYS = ['fogplay_plans', 'fogplay_settings', 'fogplay_nt_key', 'fogplay_nt_data', 'fogplay_nt_iv'];
  const mExp = $('#mexp');
  if (mExp) mExp.addEventListener('click', () => {
    chrome.storage.local.get(MIG_KEYS, (o) => {
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([JSON.stringify(o, null, 1)], { type: 'application/json' }));
      a.download = 'fogplay-settings.json';
      a.click();
      addLog('', 'Экспорт: файл fogplay-settings.json сохранён', 'ok');
    });
  });
  const mImp = $('#mimp');
  const mFile = $('#mfile');
  if (mImp && mFile) {
    mImp.addEventListener('click', () => mFile.click());
    mFile.addEventListener('change', () => {
      const f = mFile.files && mFile.files[0];
      if (!f) return;
      const r = new FileReader();
      r.onload = () => {
        let o; try { o = JSON.parse(r.result); } catch (e) { addLog('', 'Импорт: файл не разобран', 'err'); return; }
        const clean = {};
        for (const k of MIG_KEYS) if (o[k] !== undefined) clean[k] = o[k];
        if (!Object.keys(clean).length) { addLog('', 'Импорт: в файле нет данных плагина', 'err'); return; }
        chrome.storage.local.set(clean, () => {
          if (chrome.runtime.lastError) { addLog('', 'Импорт: ' + chrome.runtime.lastError.message, 'err'); return; }
          boot(); ntLoad(() => {});
          addLog('', 'Импорт: настройки загружены — перезагрузи вкладки кабинетов', 'ok');
        });
      };
      r.readAsText(f);
    });
  }

  /* ── обновление с GitHub по кнопке: архив репозитория скачивается, распаковывается
     в памяти и перезаписывает папку расширения (File System Access API). Папка
     выбирается один раз при первом нажатии, её держатель живёт в IndexedDB ── */
  function idbOpen() {
    return new Promise((res, rej) => {
      const rq = indexedDB.open('fpt_dir', 1);
      rq.onupgradeneeded = () => rq.result.createObjectStore('dir');
      rq.onsuccess = () => res(rq.result);
      rq.onerror = () => rej(rq.error);
    });
  }
  function idbGet(key) {
    return idbOpen().then((db) => new Promise((res) => {
      const rq = db.transaction('dir', 'readonly').objectStore('dir').get(key);
      rq.onsuccess = () => res(rq.result || null);
      rq.onerror = () => res(null);
    }));
  }
  function idbSet(key, val) {
    return idbOpen().then((db) => new Promise((res) => {
      const tx = db.transaction('dir', 'readwrite');
      tx.objectStore('dir').put(val, key);
      tx.oncomplete = () => res();
      tx.onerror = () => res();
    }));
  }
  async function inflateRaw(comp) {
    const ds = new DecompressionStream('deflate-raw');
    const w = ds.writable.getWriter();
    await w.write(comp);
    await w.close();
    return new Uint8Array(await new Response(ds.readable).arrayBuffer());
  }
  /* минимальный разбор zip: центральная директория + локальные заголовки */
  function readZip(buf) {
    const dv = new DataView(buf);
    let eocd = -1;
    const from = Math.max(0, buf.byteLength - 22 - 65535);
    for (let i = buf.byteLength - 22; i >= from; i--) {
      if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error('архив: не найден конец zip');
    const count = dv.getUint16(eocd + 8, true);
    let off = dv.getUint32(eocd + 16, true);
    const out = [];
    for (let n = 0; n < count; n++) {
      if (off + 46 > buf.byteLength || dv.getUint32(off, true) !== 0x02014b50) break;
      const method = dv.getUint16(off + 10, true);
      const csize = dv.getUint32(off + 20, true);
      const nameLen = dv.getUint16(off + 28, true);
      const extraLen = dv.getUint16(off + 30, true);
      const commentLen = dv.getUint16(off + 32, true);
      const lho = dv.getUint32(off + 42, true);
      const name = new TextDecoder().decode(new Uint8Array(buf, off + 46, nameLen));
      off += 46 + nameLen + extraLen + commentLen;
      if (method !== 0 && method !== 8) continue;
      if (lho + 30 > buf.byteLength || dv.getUint32(lho, true) !== 0x04034b50) continue;
      const lnLen = dv.getUint16(lho + 26, true);
      const leLen = dv.getUint16(lho + 28, true);
      const start = lho + 30 + lnLen + leLen;
      out.push({ name: name, method: method, comp: new Uint8Array(buf, start, csize) });
    }
    return out;
  }
  const mUpd = $('#mupd');
  if (mUpd) mUpd.addEventListener('click', async () => {
    mUpd.disabled = true;
    try {
      addLog('', 'Обновление с GitHub: скачиваю архив репозитория…', '');
      let dir = await idbGet('ext');
      if (!dir) {
        dir = await window.showDirectoryPicker({ mode: 'readwrite' });
        await idbSet('ext', dir);
      }
      if ((await dir.queryPermission({ mode: 'readwrite' })) !== 'granted') {
        if ((await dir.requestPermission({ mode: 'readwrite' })) !== 'granted') throw new Error('нет доступа к папке расширения');
      }
      const resp = await fetch('https://github.com/Vladeg/fogplay-tariff/archive/refs/heads/main.zip');
      if (!resp.ok) throw new Error('архив не скачан: ' + resp.status);
      const entries = readZip(await resp.arrayBuffer());
      const pre = 'fogplay-tariff-main/extension/';
      let n = 0;
      for (const e of entries) {
        if (!e.name.startsWith(pre)) continue;
        const rel = e.name.slice(pre.length);
        if (!rel) continue;
        const parts = rel.split('/');
        let d = dir;
        for (const p of parts.slice(0, -1)) d = await d.getDirectoryHandle(p, { create: true });
        const fh = await d.getFileHandle(parts[parts.length - 1], { create: true });
        const w = await fh.createWritable();
        await w.write(e.method === 8 ? await inflateRaw(e.comp) : e.comp);
        await w.close();
        n++;
      }
      if (!n) throw new Error('в архиве нет папки extension');
      addLog('', 'Обновление записано: ' + n + ' файлов — перезагружаю расширение', 'ok');
      chrome.runtime.reload();
    } catch (e) {
      addLog('', 'Обновление: ' + (e && e.message || e), 'err');
      mUpd.disabled = false;
    }
  });
  $('#gapmin').addEventListener('change', (e) => { settings.minGapMs = clamp(parseInt(e.target.value, 10), 0, 60000); saveSettings(); sendSettings(); });
  $('#gapmax').addEventListener('change', (e) => { settings.maxGapMs = clamp(parseInt(e.target.value, 10), 0, 120000); saveSettings(); sendSettings(); });
  $('#attempts').addEventListener('change', (e) => { settings.attempts = clamp(parseInt(e.target.value, 10), 1, 5); saveSettings(); sendSettings(); renderPills(); });

  function renderSched() {
    const line = $('#schedline');
    if (!line) return;
    chrome.runtime.sendMessage({ t: 'sched' }, (r) => {
      if (chrome.runtime.lastError || !r) {
        bgAlive = false; nextLine = '';
        line.textContent = 'расписание: фон не ответил';
        renderStatus();
        return;
      }
      bgAlive = true;
      nextLine = r.next ? ('следующая смена ' + r.next.name + ' → в ' + r.next.at + ' (через ' + r.next.inMin + ' мин)') : '';
      line.textContent = r.next
        ? ('ближайшее переключение: ' + r.next.name + ' в ' + r.next.at + ' (через ' + r.next.inMin + ' мин)')
        : 'переключать нечего: ни у одной строки нет тарифа';
      renderStatus();
    });
  }
  /* проверка живости фонового скрипта: мёртвый плагин виден в статусе */
  setInterval(() => {
    chrome.runtime.sendMessage({ t: 'sched' }, (r) => {
      const ok = !chrome.runtime.lastError && !!r;
      if (ok !== bgAlive) { bgAlive = ok; renderStatus(); }
    });
  }, 300000);

  $('#search').addEventListener('input', () => renderList());
  $('#onlyplans').addEventListener('change', () => renderList());
  $('#logtoggle').addEventListener('click', () => { const l = $('#log'); l.classList.toggle('hidden'); $('#logtoggle').textContent = l.classList.contains('hidden') ? 'Журнал' : 'Журнал (свернуть)'; });

  /* режим ожидания: страница расширения никого не опрашивает. Обновление статусов — по событиям
     и по кнопкам; перед сменой доступность кабинетов проверяет фоновый скрипт */
  let stalledNotified = false;
  setInterval(() => {
    if (!running) { stalledNotified = false; return; }
    renderStatus();
    /* прогон идёт, но вкладка молчит больше 90 с: сообщаем один раз (иначе уведомлений не будет вовсе) */
    if (!stalledNotified && heartbeatAt && Date.now() - heartbeatAt > 90000) {
      stalledNotified = true;
      addLog('', '⨯ fogplay: вкладка перестала отвечать во время прогона (нет сигнала жизни больше 90 с)', 'err');
      chrome.runtime.sendMessage({ t: 'evt', detail: { t: 'stalled', site: 'mts', at: mskStamp() } });
    }
  }, 5000);
  /* после обновления расширения уже открытая страница становится «сиротой»:
     её runtime перестаёт получать сообщения, и журнал замирает, хотя кнопка
     копирования (чистый DOM) продолжает работать. Ловим признак и перезагружаем
     страницу сами — журнал при этом восстановится из хранилища */
  function ctxReload() {
    try {
      const last = parseInt(sessionStorage.getItem('fpt_ctx_reload') || '0', 10);
      if (Date.now() - last < 60000) return;   /* не чаще одного раза в минуту */
      sessionStorage.setItem('fpt_ctx_reload', String(Date.now()));
    } catch (e) {}
    location.reload();
  }
  function ctxProbe() {
    try {
      chrome.storage.local.get(['fogplay_settings'], () => {
        const e = chrome.runtime.lastError;
        if (e && /invalidat|disconnect/i.test(String(e.message || e))) ctxReload();
      });
    } catch (e) { ctxReload(); }
  }
  setInterval(ctxProbe, 5000);

  window.addEventListener('beforeunload', commitAll);
  logRestore(() => boot());
})();
