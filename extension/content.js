/* FogPlay — исполнитель во вкладке кабинета (MAIN world).
   Панели на странице нет. Команды приходят от страницы расширения через bridge.js. */
(function () {
  'use strict';
  let VERSION = '4.9.0';
  try { if (chrome.runtime && chrome.runtime.getManifest) VERSION = chrome.runtime.getManifest().version || VERSION; } catch (e) {}
  if (window.__fptReady) { return; }
  window.__fptReady = VERSION;   /* сразу: иначе второй экземпляр пройдёт проверку до конца файла */

  const MSK_TZ = 'Europe/Moscow';
  const CMD_ATTR = 'data-fpt-cmd';
  const EVT_ATTR = 'data-fpt-evt';

  const DEFAULTS = { minGapMs: 5000, maxGapMs: 7000, attempts: 2, retryPauseMs: 12000, debug: false };
  let cfg = Object.assign({}, DEFAULTS);
  const CFG_KEY = 'fpt_cfg';
  function saveCfg() { try { sessionStorage.setItem(CFG_KEY, JSON.stringify(cfg)); } catch (e) {} }
  function loadCfg() {
    try { const raw = sessionStorage.getItem(CFG_KEY); if (raw) cfg = Object.assign({}, DEFAULTS, JSON.parse(raw) || {}); } catch (e) {}
    return cfg;
  }
  let lastSeq = '';
  let runKey = '';

  /* задача переживает перезагрузку страницы (переход между вкладками кабинета) */
  const TASK_KEY = 'fpt_task';
  function saveTask(task) { try { sessionStorage.setItem(TASK_KEY, JSON.stringify(Object.assign({ at: Date.now() }, task))); } catch (e) {} }
  function loadTask() {
    let t = null;
    try { const raw = sessionStorage.getItem(TASK_KEY); t = raw ? JSON.parse(raw) : null; } catch (e) { t = null; }
    /* срок жизни считаем от НАЧАЛА прогона (startedAt), а не от последнего сохранения:
       иначе бесконечные перезагрузки «не открылся список» продлевают задачу вечно */
    if (t && Date.now() - (t.startedAt || t.at || 0) > (t.action === 'run' ? 600000 : 240000)) { clearTask(); return null; }
    return t;
  }
  function clearTask() { try { sessionStorage.removeItem(TASK_KEY); } catch (e) {} }

  /* защита от повторной доставки той же команды */
  const recentCmds = new Map();
  function isDuplicate(msgKey) {
    const now = Date.now();
    recentCmds.forEach((v, k) => { if (now - v > 4000) recentCmds.delete(k); });
    if (recentCmds.has(msgKey)) return true;
    recentCmds.set(msgKey, now);
    return false;
  }

  /* ── утилиты ── */
  const norm = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  const lower = (s) => norm(s).toLowerCase();
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const randInt = (a, b) => a + Math.floor(Math.random() * Math.max(0, b - a + 1));
  const $$ = (sel, root) => Array.prototype.slice.call((root || document).querySelectorAll(sel));

  function isVisible(el) {
    if (!el || el.nodeType !== 1) return false;
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return false;
    let n = el;
    while (n && n !== document.documentElement) {
      const st = window.getComputedStyle(n);
      if (st.display === 'none' || st.visibility === 'hidden') return false;
      n = n.parentElement;
    }
    return true;
  }

  function depth(el) { let d = 0, p = el; while (p) { d++; p = p.parentElement; } return d; }

  function waitFor(pred, opts) {
    const o = opts || {}, timeout = o.timeout || 10000, iv = o.interval || 120;
    return new Promise((resolve, reject) => {
      const t0 = Date.now();
      let done = false;
      const mo = new MutationObserver(tick);
      const timer = setInterval(tick, iv);
      function cleanup() { done = true; try { mo.disconnect(); } catch (e) {} clearInterval(timer); }
      function tick() {
        if (done) return;
        let res;
        try { res = (typeof pred === 'function') ? pred() : document.querySelector(pred); } catch (e) { res = null; }
        if (res) { cleanup(); resolve(res === true ? {} : res); }
        else if (Date.now() - t0 > timeout) { cleanup(); reject(new Error('таймаут: ' + (o.label || 'ожидание'))); }
      }
      tick();
      try { mo.observe(document.documentElement, { childList: true, subtree: true, attributes: true, characterData: true }); } catch (e) {}
    });
  }

  function clickEl(el) {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    const base = { bubbles: true, cancelable: true, view: window, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, button: 0 };
    ['pointerover', 'pointerdown', 'pointerup'].forEach((t) => { try { el.dispatchEvent(new PointerEvent(t, Object.assign({}, base, { pointerType: 'mouse' }))); } catch (e) {} });
    ['mousedown', 'mouseup', 'click'].forEach((t) => { try { el.dispatchEvent(new MouseEvent(t, base)); } catch (e) {} });
    try { el.focus && el.focus(); } catch (e) {}
    try { el.click && el.click(); } catch (e) {}
    return true;
  }

  function pressEscape() {
    ['keydown', 'keyup'].forEach((t) => { try { document.dispatchEvent(new KeyboardEvent(t, { key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true, cancelable: true })); } catch (e) {} });
  }

  function setInputValue(input, value) {
    if (!input) return false;
    try { if (input._valueTracker) input._valueTracker.setValue(''); } catch (e) {}
    const proto = input.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    let set = null;
    try { const d = Object.getOwnPropertyDescriptor(proto, 'value'); set = d && d.set; } catch (e) {}
    try { if (set) set.call(input, value); else input.value = value; } catch (e) { try { input.value = value; } catch (e2) { return false; } }
    ['input', 'change'].forEach((t) => { try { input.dispatchEvent(new Event(t, { bubbles: true })); } catch (e) {} });
    return true;
  }

  async function typeInto(input, text) {
    if (!input) return false;
    try { input.focus(); } catch (e) {}
    try { input.select && input.select(); } catch (e) {}
    try { input.setSelectionRange && input.setSelectionRange(0, String(input.value || '').length); } catch (e) {}
    let acc = '';
    for (const ch of String(text)) {
      acc += ch;
      const kc = /[:.]/.test(ch) ? 'Semicolon' : (/\d/.test(ch) ? 'Digit' + ch : ch.toUpperCase());
      ['keydown', 'keypress'].forEach((t) => { try { input.dispatchEvent(new KeyboardEvent(t, { key: ch, code: kc, bubbles: true, cancelable: true })); } catch (e) {} });
      try { input.dispatchEvent(new InputEvent('beforeinput', { inputType: 'insertText', data: ch, bubbles: true, cancelable: true })); } catch (e) {}
      try { if (String(input.value) !== acc) setInputValue(input, acc); } catch (e) {}
      try { input.dispatchEvent(new KeyboardEvent('keyup', { key: ch, code: kc, bubbles: true })); } catch (e) {}
      await sleep(randInt(70, 160));
    }
    try { input.dispatchEvent(new Event('blur', { bubbles: true })); } catch (e) {}
    try { input.blur && input.blur(); } catch (e) {}
    return true;
  }

  async function writeField(input, value) {
    setInputValue(input, value);
    if (norm(input.value) === norm(value)) return true;
    await typeInto(input, value);
    if (norm(input.value) === norm(value)) return true;
    setInputValue(input, value);
    return norm(input.value) === norm(value);
  }

  function hhmm(v) {
    const m = /(\d{1,2})\s*[:.]\s*(\d{1,2})/.exec(String(v == null ? '' : v));
    if (!m) return null;
    const h = parseInt(m[1], 10), mi = parseInt(m[2], 10);
    if (h > 23 || mi > 59) return null;
    return (h < 10 ? '0' : '') + h + ':' + (mi < 10 ? '0' : '') + mi;
  }

  /* ── московское время ── */
  const clock = { offsetMs: 0, source: 'не синхронизировано', syncedAt: 0 };
  function nowMsk() { return new Date(Date.now() + clock.offsetMs); }
  function mskFmt(d, withSec) {
    try {
      return new Intl.DateTimeFormat('ru-RU', { timeZone: MSK_TZ, hour: '2-digit', minute: '2-digit', second: withSec ? '2-digit' : undefined, hour12: false, hourCycle: 'h23' }).format(d || nowMsk());
    } catch (e) {
      const p = nowMsk();
      const hh = (((p.getUTCHours() + 3) % 24) + 24) % 24;
      const pad = (x) => (x < 10 ? '0' : '') + x;
      return pad(hh) + ':' + pad(p.getUTCMinutes()) + (withSec ? ':' + pad(p.getUTCSeconds()) : '');
    }
  }

  /* сверка часов: раньше каждый заход на страницу тянул ВЕСЬ список компов
     (GET + no-store) ради заголовка Date. Теперь: HEAD вместо GET (тело не качается)
     и не чаще раза в 10 минут — смещение часов за это время на минутах не заметно,
     а сайт при частых заходах может заблокировать доступ */
  const CLOCK_KEY = 'fpt_clock';
  const CLOCK_TTL_MS = 3600000;
  async function fetchServerTime(path) {
    for (const method of ['HEAD', 'GET']) {
      try {
        const res = await fetch(siteOrigin() + path, { method: method, credentials: 'include', cache: 'no-store' });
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
        post({ t: 'clock', text: mskFmt(new Date(), true), source: clock.source, offsetMin: Math.round(clock.offsetMs / 60000) });
        return clock;
      }
    } catch (e) {}
    let real = null;
    log('запрос к сайту: сверка часов (HEAD ' + '/merchant/computers/, затем /)');
    for (const path of ['/merchant/computers/', '/']) {
      real = await fetchServerTime(path);
      if (real !== null) break;
    }
    if (real !== null) {
      clock.offsetMs = real - localNow;
      clock.source = 'сервер ' + location.hostname;
      clock.syncedAt = Date.now();
      try { sessionStorage.setItem(CLOCK_KEY, JSON.stringify({ offsetMs: clock.offsetMs, source: clock.source, syncedAt: clock.syncedAt })); } catch (e) {}
    } else {
      clock.offsetMs = 0;
      clock.source = 'локальные часы (сайт время не сообщил)';
    }
    post({ t: 'clock', text: mskFmt(new Date(), true), source: clock.source, offsetMin: Math.round(clock.offsetMs / 60000) });
    return clock;
  }

  /* ── обмен: атрибуты DOM (атрибут чистится после прочтения) ── */
  /* очередь сообщений: атрибут нельзя перезаписывать чаще, чем мост успевает
      прочитать, иначе события сливаются и теряются */
  const outbox = [];
  let outboxBusy = false;

  function pumpOutbox() {
    if (outboxBusy) return;
    outboxBusy = true;
    const step = () => {
      if (!outbox.length) { outboxBusy = false; return; }
      const payload = outbox.shift();
      /* атрибут НЕ снимаем: __seq уникален, каждое значение гарантированно новое,
         наблюдатель моста видит мутацию на каждой записи. Раньше атрибут снимали через
         70 мс, и если главный поток сайта был занят дольше — событие терялось молча */
      try { document.documentElement.setAttribute(EVT_ATTR, JSON.stringify(payload)); } catch (e) {}
      setTimeout(step, 70);
    };
    step();
  }

  function post(detail) {
    outbox.push(Object.assign({}, detail, { __seq: Date.now() + '-' + Math.floor(Math.random() * 1e6) + '-' + outbox.length }));
    if (outbox.length > 300) outbox.splice(0, outbox.length - 300);
    pumpOutbox();
    // CustomEvent не используем: мост читает атрибут, иначе каждое событие дублируется
  }

  // дождаться, пока очередь выписана (иначе сообщение потеряется при переходе на другую страницу)
  async function flushOutbox(maxMs) {
    const limit = maxMs || 4000;
    const t0 = Date.now();
    while ((outbox.length || outboxBusy) && Date.now() - t0 < limit) await sleep(80);
    await sleep(200);
  }
  function log(msg, cls) { post({ t: 'log', text: msg, at: mskFmt(new Date(), true), key: runKey, cls: cls || '' }); }

  /* ── карточки компьютеров: имя + id из ссылки ── */
  const NAME_RE = /^[A-ZА-ЯЁ0-9]{2,16}$/i;
  function looksLikePcName(t) {
    const s = norm(t);
    if (!NAME_RE.test(s)) return false;
    if (!/[0-9]/.test(s) || !/[A-ZА-ЯЁ]/i.test(s)) return false;
    return true;
  }

  function cardId(card, head) {
    const links = $$('a[href]', card).concat(head && head.closest('a') ? [head.closest('a')] : []);
    for (const a of links) {
      const href = a.getAttribute('href') || '';
      const m = /(?:computer|pc|id)[_=\/-]?(\d{1,8})/i.exec(href) || /\/(\d{3,8})(?:\/|$)/.exec(href);
      if (m) return m[1];
    }
    const attrs = ['data-id', 'data-computer-id', 'data-computerid', 'data-pc-id'];
    let node = card;
    for (let i = 0; i < 5 && node; i++, node = node.parentElement) {
      for (const a of attrs) { const v = node.getAttribute && node.getAttribute(a); if (v) return v; }
    }
    return '';
  }

  function findComputerCards() {
    const cards = [];
    const seen = new Set();

    const known = $$('div.merchant-computer, .merchant-computer');
    if (known.length) {
      known.forEach((card) => {
        if (!isVisible(card)) return;
        const nameEl = card.querySelector('.merchant-computer-name');
        const name = nameEl ? norm(nameEl.textContent) : '';
        if (!name || !looksLikePcName(name) || seen.has(name.toLowerCase())) return;
        seen.add(name.toLowerCase());
        const link = card.querySelector('a.stretched-link, a[href*="compId"], a[href]');
        const href = link ? (link.getAttribute('href') || '') : '';
        const m = /compId=(\d{1,8})/i.exec(href) || /(?:computer|pc|id)[_=\/-]?(\d{1,8})/i.exec(href);
        const priceEl = card.querySelector('[data-price]');
        const tariff = priceEl ? norm(String(priceEl.getAttribute('data-price') || '')).replace(/\.0+$/, '') : ((norm(card.textContent).match(/тариф\s*«?(\d{1,4})/i) || [])[1] || '');
        cards.push({ name: name, id: m ? m[1] : '', el: card, head: nameEl, link: link, tariff: tariff, status: norm(card.textContent).replace(/тариф\s*«?\d{1,4}»?/gi, ' ').slice(0, 90) });
      });
      if (cards.length) { cards.sort((a, b) => a.name.localeCompare(b.name, 'ru', { numeric: true })); return cards; }
    }

    $$('h1, h2, h3, h4, h5, a, div, span, p').forEach((h) => {
      if (!isVisible(h)) return;
      const t = norm(h.textContent);
      if (t.length > 24 || !looksLikePcName(t)) return;
      if (h.children.length > 1) return;
      if (seen.has(t.toLowerCase())) return;
      let node = h, card = h;
      for (let i = 0; i < 7 && node.parentElement; i++) {
        node = node.parentElement;
        const r = node.getBoundingClientRect();
        if (r.width > 120 && r.height > 70) card = node;
        if (node.tagName === 'A' || node.getAttribute('role') === 'button' || /card|tile|item|computer/i.test(node.className || '')) { card = node; break; }
      }
      const block = norm(card.textContent || '');
      // карточка компьютера: рядом должны быть признаки «Тариф»/«Пинг»
      if (!/тариф|пинг/i.test(block)) return;
      const tariff = (block.match(/тариф\s*<?\s*(\d{1,4})/i) || [])[1] || '';
      const status = block.replace(/тариф\s*<?\s*\d{1,4}/gi, ' ').slice(0, 90);
      seen.add(t.toLowerCase());
      cards.push({ name: t, id: cardId(card, h), el: card, head: h, tariff: tariff, status: status });
    });
    cards.sort((a, b) => a.name.localeCompare(b.name, 'ru', { numeric: true }));
    return cards;
  }

  function onComputersPage() { return /computers/i.test(location.pathname); }
  const isListPage = () => onComputersPage() && findComputerCards().length > 0;

  function findAddTimeButton(scope) {
    const list = $$('button, a, [role="button"]', scope || document.body).filter((el) => {
      if (!isVisible(el)) return false;
      const t = lower(el.textContent);
      return t === 'добавить время' || t.startsWith('добавить время');
    });
    list.sort((a, b) => depth(b) - depth(a));
    return list[0] || null;
  }

  function findByExactText(text, root) {
    const want = lower(text);
    const all = $$('*', root || document.body).filter((el) => {
      if (!isVisible(el) || el.shadowRoot) return false;
      if (lower(el.textContent) !== want) return false;
      if (el.getBoundingClientRect().height > 180) return false;
      return true;
    });
    all.sort((a, b) => depth(b) - depth(a));
    return all[0] || null;
  }

  function findTimeModal() {
    const anchor = findByExactText('Начало') || findByExactText('Конец') || findByExactText('Сохранить');
    if (!anchor) return null;
    let node = anchor;
    for (let i = 0; i < 12 && node; i++) {
      node = node.parentElement;
      if (!node) break;
      if (node.getAttribute('role') === 'dialog' || node.getAttribute('aria-modal') === 'true' || /modal|dialog|paper|popup|overlay|Drawer|Popover/i.test(String(node.className || ''))) {
        if ($$('input', node).filter(isVisible).length >= 2) return node;
      }
    }
    let n2 = anchor;
    for (let i = 0; i < 6 && n2; i++) { n2 = n2.parentElement; if (n2 && $$('input', n2).filter(isVisible).length >= 3) return n2; }
    return document.body;
  }

  function findControlByLabel(scope, labelText, preferSelect) {
    const want = lower(labelText);
    const labels = $$('label, div, span, p', scope || document.body).filter((el) => isVisible(el) && lower(el.textContent) === want).sort((a, b) => depth(a) - depth(b));
    for (const lab of labels) {
      let node = lab;
      for (let i = 0; i < 5 && node; i++) {
        node = node.parentElement;
        if (!node) break;
        const sel = preferSelect
          ? 'select, [role="combobox"], [class*="MuiSelect"], [class*="select"], [class*="Select"], [class*="dropdown"], [class*="picker"]'
          : 'input, textarea, [contenteditable="true"], [role="combobox"]';
        const found = $$(sel, node).filter((el) => isVisible(el) && el.type !== 'hidden');
        if (found.length) return found[0];
      }
    }
    return null;
  }

  /* ── сообщения об ошибках на странице ── */
  function collectPageErrors(scope) {
    const out = [];
    const sel = '[role="alert"], [class*="error"], [class*="Error"], [class*="danger"], [class*="invalid"], [class*="warning"], [class*="hint"], [class*="message"]';
    $$(sel, scope || document.body).forEach((el) => {
      if (!isVisible(el)) return;
      const t = norm(el.textContent);
      if (!t || t.length < 4 || t.length > 200) return;
      if (el.querySelector(sel)) return;
      out.push(t);
    });
    return Array.from(new Set(out)).slice(0, 5);
  }

  /* ── список тарифа: только внутри открытого списка/портала ── */
  function priceScopes(modal) {
    const scopes = [];
    if (modal) scopes.push(modal);
    $$('[role="listbox"], [role="menu"], [class*="Menu"], [class*="menu"], [class*="popover"], [class*="Popover"], [class*="dropdown"], [class*="Dropdown"]').forEach((el) => { if (isVisible(el)) scopes.push(el); });
    return scopes.length ? scopes : [document.body];
  }

  function collectPriceOptions(modal) {
    const out = new Map();
    const SEL = '[role="option"], [role="listitem"], option, li, [class*="option"], [class*="Option"], [class*="MenuItem"]';
    priceScopes(modal).forEach((scope) => {
      $$(SEL, scope).forEach((el) => {
        if (!isVisible(el) || el.shadowRoot) return;
        const t = norm(el.textContent);
        if (!t || t.length > 90) return;
        if (!/^(нет|\d{1,6}(\s|$|\D))|auto created for dynamic/i.test(t)) return;
        if (el.querySelector('[role="option"], li')) return;
        if (!out.has(t)) out.set(t, el);
      });
    });
    if (!out.size) {
      priceScopes(modal).forEach((scope) => {
        if (scope !== modal) return;
        $$('select option', scope).forEach((el) => {
          const t = norm(el.textContent);
          if (t && !out.has(t)) out.set(t, el);
        });
      });
    }
    return Array.prototype.slice.call(out.values()).map((el) => {
      const t = norm(el.textContent);
      const m = t.match(/\d{1,6}/);
      return { el: el, label: t, price: m ? parseInt(m[0], 10) : null };
    });
  }

  /* список тарифа на странице компьютера: form.tariffs > .merchant-list--tariff > .form-field__select > .dropdown__items li */
  function tariffBlock(scope) {
    const root = scope || document;
    return (root.querySelector ? root.querySelector('.merchant-list--tariff') : null) || document.querySelector('.merchant-list--tariff') || null;
  }

  function tariffOptions(block) {
    const out = [];
    $$('li', block).forEach((li) => {
      const input = li.querySelector('input[name^="tariff" i]') || li.querySelector('input');
      const title = li.querySelector('.form-field__label__title') || li.querySelector('span');
      const label = norm((title && title.textContent) || li.textContent);
      const rawValue = input ? String(input.value === undefined ? '' : input.value) : '';
      const price = parseInt((rawValue || label).replace(/[^\d]/g, ''), 10);
      out.push({ el: li, label: label || rawValue, price: isNaN(price) ? null : price, value: rawValue });
    });
    return out;
  }

  async function applyTariffOption(block, opt) {
    const label = opt.el.querySelector('label') || opt.el;
    const input = opt.el.querySelector('input');
    const title = opt.el.querySelector('.form-field__label__title') || opt.el.querySelector('span');
    const shown = () => norm((block.querySelector('.form-field__select-label') || {}).textContent || '');

    const tries = [title, label, opt.el, input].filter(Boolean);
    for (const t of tries) {
      clickEl(t);
      await sleep(500);
      if (input && input.checked) return true;
      const now = shown();
      if (now && opt.price && new RegExp('(^|\\D)' + opt.price + '(\\D|$)').test(now)) return true;
    }
    if (input) {
      try { input.checked = true; input.dispatchEvent(new Event('input', { bubbles: true })); input.dispatchEvent(new Event('change', { bubbles: true })); } catch (e) {}
      await sleep(500);
      if (input.checked) return true;
    }
    return false;
  }

  async function pickTariff(iv, scope) {
    const block = tariffBlock(scope);
    if (!block) throw new Error('не найден блок «Тариф» (.merchant-list--tariff)');
    const trigger = block.querySelector('.form-field__select') || block.querySelector('.form-field__select-label') || block.querySelector('.dropdown');
    if (!trigger) throw new Error('в блоке «Тариф» нет поля выбора');
    const current = norm((block.querySelector('.form-field__select-label') || {}).textContent || '');
    log('сейчас тариф: ' + (current || 'не указан'));

    const want0 = Number(iv.price);
    if (!isNaN(want0) && want0 > 0 && current && new RegExp('(^|\\D)' + want0 + '(\\D|$)').test(current)) {
      return { price: want0, label: current, skipped: true };
    }

    clickEl(trigger);
    await sleep(700);
    let opts = tariffOptions(block);
    if (opts.length < 2) { await sleep(900); opts = tariffOptions(block); }
    if (opts.length >= 2 && cfg.debug) post({ t: 'modalTariffs', tariffs: opts.map((o) => ({ label: o.label, price: o.price })) });

    const wantName = norm(iv.name || '').toLowerCase();
    const wantPrice = Number(iv.price);
    let pick = null;
    if (wantPrice && !isNaN(wantPrice)) pick = opts.find((o) => String(o.value) === String(wantPrice) || o.price === wantPrice);
    if (!pick && wantName) pick = opts.find((o) => lower(o.label) === wantName);
    if (!pick && wantName) pick = opts.find((o) => lower(o.label).includes(wantName));
    if (!pick && !isNaN(wantPrice)) pick = opts.find((o) => norm(o.label) === String(wantPrice));
    if (!pick) throw new Error('тарифа «' + (iv.name || iv.price) + '» в списке нет (доступно: ' + opts.map((o) => o.label).join(', ') + ')');

    const okApplied = await applyTariffOption(block, pick);
    await sleep(700);
    const after = norm((block.querySelector('.form-field__select-label') || {}).textContent || '');
    log('выбран тариф: ' + pick.label + ' (в поле теперь «' + after + '»)' + (okApplied ? '' : ' — применение не подтверждено'));
    if (after && wantPrice && !isNaN(wantPrice) && !new RegExp('(^|\\D)' + wantPrice + '(\\D|$)').test(after)) {
      log('⚠ поле тарифа показывает «' + after + '», ожидалось ' + wantPrice, 'err');
      /* без подтверждения и без нужного значения в поле — считаем смену несостоявшейся:
         иначе прогон идёт дальше с фактической ошибкой, а в отчёте «успех» */
      if (!okApplied) throw new Error('тариф не применился: в поле «' + after + '», ожидалось ' + wantPrice);
    }
    return { price: pick.price, label: pick.label, skipped: false };
  }

  /* ── поля времени ── */
  function timeInputs(scope, labelText) {
    const main = findControlByLabel(scope, labelText, false);
    if (!main) return null;
    let node = main;
    for (let i = 0; i < 5 && node; i++) {
      node = node.parentElement;
      if (!node) break;
      const inputs = $$('input', node).filter((el) => {
        if (!isVisible(el) || el.type === 'hidden') return false;
        const t = (el.type || '').toLowerCase(), im = (el.getAttribute('inputmode') || '').toLowerCase();
        return t === 'number' || t === 'time' || t === 'text' || t === '' || im === 'numeric';
      });
      if (inputs.length >= 2) return { multi: true, inputs: inputs.slice(0, 2), main: main };
    }
    return { multi: false, inputs: [main], main: main };
  }

  async function writeTime(scope, labelText, hm) {
    const box = timeInputs(scope, labelText);
    if (!box) {
      dumpEditPage();
      throw new Error('не нашёл поле «' + labelText + '» на странице/в окне');
    }
    const h = hm.slice(0, 2), m = hm.slice(3, 5);
    if (box.multi) {
      const okH = await writeField(box.inputs[0], h);
      await sleep(randInt(250, 600));
      const okM = await writeField(box.inputs[1], m);
      if (!okH || !okM) log('⚠ ' + labelText + ': поле не приняло значение (' + (okH ? '' : 'часы ') + (okM ? '' : 'минуты ') + ')');
      return okH && okM;
    }
    const ok = await writeField(box.inputs[0], hm);
    if (!ok) log('⚠ ' + labelText + ': поле не приняло значение');
    return ok;
  }

  /* ── сохранение и проверка ── */
  async function saveModal(scope) {
    let btn = null;
    for (const t of ['Сохранить', 'Сохранить изменения', 'Применить', 'ОК']) { const e = findByExactText(t, scope); if (e) { btn = e; break; } }
    if (!btn) {
      const form = (scope && scope.closest) ? (scope.closest('form') || scope.querySelector('form')) : document.querySelector('form.tariffs, #tariffs');
      const errs0 = collectPageErrors(scope);
      if (errs0.length) throw new Error('сайт сообщил: ' + errs0.join(' | '));
      log('кнопки «Сохранить» нет — считается, что выбор применяется сразу');
      return 'applied';
    }

    const errsBefore = collectPageErrors(scope);
    clickEl(btn);
    await sleep(1200);

    const errs = Array.from(new Set(errsBefore.concat(collectPageErrors(scope)))).filter((x) => !/^\s*$/ .test(x));
    if (errs.length) throw new Error('сайт сообщил: ' + errs.join(' | '));

    const still = findTimeModal();
    if (still && findByExactText('Сохранить', still)) {
      const more = collectPageErrors(still);
      if (more.length) throw new Error('окно не закрылось, на странице: ' + more.join(' | '));
      pressEscape();
      await sleep(600);
      if (findTimeModal() && findByExactText('Сохранить', findTimeModal())) throw new Error('окно не закрылось после сохранения');
    }
    return 'ok';
  }

  /* ── переходы ── */
  async function ensureList() {
    if (isListPage() && !findAddTimeButton()) return true;
    log('не на странице «Компьютеры» — перехожу на ' + siteOrigin() + '/merchant/computers/');
    await flushOutbox(4000);
    location.href = siteOrigin() + '/merchant/computers/';
    try { await waitFor(() => isListPage() ? true : null, { timeout: 15000, label: 'список компьютеров' }); return true; }
    catch (e) { log('✗ не удалось открыть список компьютеров: ' + e.message); return false; }
  }

  function describeCard(card) {
    const el = card.el || card.head || card;
    const a = el.closest && el.closest('a[href]');
    return 'head=<' + (card.head && card.head.tagName) + ' class=' + norm(card.head && card.head.className).slice(0, 40) +
      '> block=<' + el.tagName + ' class=' + norm(el.className).slice(0, 40) + '>' +
      (a ? ' link=' + (a.getAttribute('href') || '') : ' ссылки рядом нет');
  }

  /* отчёт о структуре страницы: элементы с классами, относящимися к компьютерам и тарифам */
  function structureReport() {
    const map = new Map();
    const roots = [document];
    try {
      Array.prototype.slice.call(document.querySelectorAll('iframe, frame')).forEach((f) => {
        try { if (f.contentDocument) roots.push(f.contentDocument); } catch (e) {}
      });
    } catch (e) {}
    roots.forEach((doc) => {
      let els = [];
      try { els = Array.prototype.slice.call(doc.querySelectorAll('[class]')); } catch (e) { return; }
      els.forEach((el) => {
        const c = norm(String(el.getAttribute('class') || ''));
        if (!/computer|tarif|price|cost|table|row|list|card/i.test(c)) return;
        const key = el.tagName + '.' + c.split(' ').slice(0, 2).join('.');
        if (map.has(key)) return;
        const t = norm(el.textContent).slice(0, 70);
        map.set(key, (t || '(пусто)') + (el.children.length ? ' <дети ' + el.children.length + '>' : ''));
      });
    });
    return Array.from(map.entries()).slice(0, 30).map((p) => p[0] + ' [' + p[1] + ']');
  }

  function logStructure(where) {
    const r = structureReport();
    log('структура (' + where + '): ' + (r.length ? r.join(' || ') : 'элементов с классами computer/tariff/price не найдено'));
  }

  function cardContainer(card) {
    const start = card.head || card.el;
    if (start && start.closest) {
      const exact = start.closest('div.merchant-computer, [class="merchant-computer"]');
      if (exact) return exact;
    }
    let node = start;
    for (let i = 0; i < 8 && node; i++) {
      const cls = String(node.getAttribute && node.getAttribute('class') || '').split(/\s+/);
      if (cls.indexOf('merchant-computer') >= 0) return node;
      node = node.parentElement;
    }
    return (card.el && card.el.parentElement) || card.el;
  }

  function editorReady() {
    return !!(document.querySelector('form.tariffs, #tariffs') || findAddTimeButton() || findByExactText('Начало'));
  }

  async function openComputer(card) {
    if (editorReady()) return;
    const targets = [];
    if (card.link) targets.push(card.link);
    const cont = cardContainer(card);
    if (cont) { const a = cont.querySelector ? cont.querySelector('a.stretched-link, a[href*="compId"]') : null; if (a) targets.push(a); }
    if (cont) targets.push(cont);
    if (card.el) targets.push(card.el);

    let opened = false;
    for (const t of targets) {
      if (!t || opened || state.abort) continue;
      clickEl(t);
      try { await waitFor(() => editorReady() ? true : null, { timeout: 6000, label: 'открытие ' + card.name }); opened = true; break; }
      catch (e) { log('клик по <' + t.tagName + '.' + norm(String(t.getAttribute('class') || '')).split(' ')[0] + '> не открыл ' + card.name); }
    }
    if (!opened && !state.abort) {
      try { clickEl(cont); log('двойной клик по контейнеру карточки ' + card.name); await sleep(1500); } catch (e) {}
      try { await waitFor(() => editorReady() ? true : null, { timeout: 6000, label: 'открытие ' + card.name }); opened = true; } catch (e) {}
    }
    if (!opened) throw new Error(state.abort ? 'остановлено' : 'не открылся ' + card.name + ' (' + describeCard(card) + ')');
    await sleep(500);
  }

  async function backToList() {
    if (isListPage() && !findAddTimeButton()) { await sleep(300); return true; }
    history.back();
    try { await waitFor(() => isListPage() && !findAddTimeButton() ? true : null, { timeout: 12000, label: 'возврат к списку' }); return true; }
    catch (e) {
      log('возврат к списку не получился, иду по адресу напрямую');
      await flushOutbox(4000);
      location.href = siteOrigin() + '/merchant/computers/';
      try { await waitFor(() => isListPage() ? true : null, { timeout: 12000 }); return true; } catch (e2) { return false; }
    }
  }

  /* окно «Добавить время» или поля прямо на странице компьютера */
  function inlineEditScope() {
    const tariff = findByExactText('Тариф') || findByExactText('тариф');
    if (!tariff) return null;
    let node = tariff;
    for (let i = 0; i < 10 && node; i++) {
      node = node.parentElement;
      if (!node) break;
      const inputs = $$('input', node).filter((el) => isVisible(el) && el.type !== 'hidden');
      if (inputs.length >= 3 && (node.querySelector('input[name*="tarif" i], [class*="tariff"]') || /тариф/i.test(node.textContent))) return node;
    }
    return null;
  }

  function dumpEditPage() {
    if (!cfg.debug) return;
    const tariffEls = $$('[class*="tariff"], [class*="tarifs"], [name*="tarif" i]').filter(isVisible).slice(0, 12)
      .map((el) => '<' + el.tagName + ' class="' + norm(String(el.getAttribute('class') || '')) + '"' +
        (el.getAttribute('name') ? ' name=' + el.getAttribute('name') : '') +
        (el.value !== undefined ? ' value=' + JSON.stringify(String(el.value).slice(0, 20)) : '') +
        '> «' + norm(el.textContent).slice(0, 40) + '»');
    const inputs = $$('input, select, textarea').slice(0, 30)
      .map((el) => '<' + el.tagName + ' name=' + (el.getAttribute('name') || '—') + ' type=' + (el.getAttribute('type') || '—') + ' class=' + norm(String(el.getAttribute('class') || '')).split(' ')[0] + ' value=' + JSON.stringify(String(el.value === undefined ? '' : el.value).slice(0, 20)) + (el.offsetParent ? '' : ' (скрыт)') + '>');
    const blocks = $$('.merchant-list, [class*="time"], [class*="schedule"], [class*="period"]').slice(0, 12)
      .map((el) => '<' + el.tagName + ' class="' + norm(String(el.getAttribute('class') || '')) + '"> «' + norm(el.textContent).slice(0, 40) + '»');
    const heads = $$('h1,h2,h3,h4,legend,[class*="title"],[class*="label"]').filter(isVisible).map((el) => norm(el.textContent)).filter(Boolean).slice(0, 12);
    const btns = $$('button, [role="button"], a').filter(isVisible).map((el) => norm(el.textContent)).filter((t) => t && t.length < 40).slice(0, 14);
    log('поля страницы компьютера: ' + (inputs.join(' | ') || 'нет полей'));
    log('блоки страницы: ' + (blocks.join(' | ') || 'нет'));
    log('элементы «тариф»: ' + (tariffEls.join(' | ') || 'нет'));
    log('заголовки: ' + (heads.join(' / ') || 'нет') + ' · кнопки: ' + (btns.join(' / ') || 'нет'));
  }

  async function clickAddTime() {
    const form = document.querySelector('form.tariffs, #tariffs');
    if (form) { log('нашёл форму тарифа компьютера (form.tariffs) — работаю с её полями'); return form; }
    const list = document.querySelector('.merchant-list--tariff');
    if (list) { log('нашёл блок «Тариф» (.merchant-list--tariff) — работаю с его полями'); return list; }
    const btn = findAddTimeButton();
    if (btn) {
      clickEl(btn);
      try { await waitFor(findTimeModal, { timeout: 8000, label: 'окно «Добавить время»' }); return findTimeModal() || document.body; }
      catch (e) { log('кнопка «Добавить время» не открыла окно: ' + e.message); }
    }
    const inline = inlineEditScope();
    if (inline) { log('окна нет — работаю с полями прямо на странице компьютера'); return inline; }
    dumpEditPage();
    throw new Error('не найден редактор тарифа и времени (form.tariffs, .merchant-list--tariff, кнопка «Добавить время»)');
  }

  /* ── ритм: интервал между реальными обращениями к сайту, а не «пауза сверх работы».
     Переживает перезагрузки страницы: сайт сам перезагружает её после смены тарифа,
     без сохранения ритма каждый шаг стал бы «первым» и пауза выродилась бы в нули ── */
  let lastActionAt = 0;
  let stepNo = 0;
  const RHYTHM_KEY = 'fpt_rhythm';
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
    if (lastActionAt) {
      const since = Date.now() - lastActionAt;
      waited = Math.max(0, target - since);
    }
    const actual = (lastActionAt ? Date.now() - lastActionAt : 0) + waited;
    if (label) log('пауза ' + (waited / 1000).toFixed(1) + ' с (шаг #' + ++stepNo + ', интервал от прошлого ' + (actual / 1000).toFixed(1) + ' с при норме ' + (lo / 1000) + '–' + (hi / 1000) + ') → ' + label);
    lastActionAt = Date.now() + waited;
    saveRhythm();
    await sleep(waited);
  }

  /* ── выполнение плана с попытками ── */
  const state = { running: false, abort: false, index: 0, total: 0, name: '', done: 0, skipped: 0, failed: [], plan: [], surveyed: false, reloadExpected: false };

  /* список отправляем только когда он реально изменился: страница кабинета спит,
     пока в списке нет изменений (наблюдатель за DOM, не опрос по таймеру) */
  let lastListSig = '';

  function listSignature(cards) {
    return location.pathname + '#' + cards.map((c) => String(c.name) + '~' + (c.tariff || '') + '~' + (c.status || '')).join('|');
  }

  function publishList(force) {
    const cards = findComputerCards();
    const sig = listSignature(cards);
    if (!force && sig === lastListSig) return false;
    lastListSig = sig;
    const urlId = currentCompId();
    post({
      t: 'pcList',
      href: location.href,
      onComputers: onComputersPage(),
      msk: mskFmt(new Date(), true),
      clockSource: clock.source,
      version: VERSION,
      running: state.running,
      computers: cards.map((c) => ({ name: c.name, id: c.id || (onEditPage() ? urlId : ''), tariff: c.tariff, status: c.status }))
    });
    return true;
  }

  async function oneInterval(item, iv, scope) {
    const s = hhmm(iv.start), e = hhmm(iv.end);
    if (!s || !e) throw new Error('кривое время ' + iv.start + '–' + iv.end);
    if (!scope) scope = await clickAddTime();
    if (iv.name || iv.price) await pickTariff(iv, scope);
    await writeTime(scope, 'Начало', s);
    await sleep(randInt(300, 700));
    await writeTime(scope, 'Конец', e);
    await sleep(randInt(300, 700));
    await gap('сохранить ' + item.name + ' ' + s + '–' + e);
    await saveModal(scope);
    return s + '–' + e + '@' + (iv.name || iv.price);
  }

  /* выполнение с возобновлением: кабинет перезагружает страницу при переходе,
     поэтому план хранится в задаче и продолжается в новом экземпляре скрипта */
  const LIST_URL = () => siteOrigin() + '/merchant/computers/';
  const EDIT_URL = (id) => siteOrigin() + '/merchant/computer-edit/?compId=' + encodeURIComponent(id);
  function onEditPage() { return /computer-edit/i.test(location.pathname); }
  function currentCompId() { const m = /[?&]compId=(\d+)/.exec(location.search || ''); return m ? m[1] : ''; }

  async function attemptComputer(item) {
    const found = findComputerCards().find((c) => c.name.toUpperCase() === String(item.name).toUpperCase());
    if (!found) throw new Error('не найден в списке (id из плана: ' + (item.id || '—') + ', может быть на другой странице)');
    if (item.id && found.id && String(item.id) !== String(found.id)) log('⚠ ' + item.name + ': id карточки ' + found.id + ' не совпадает с сохранённым ' + item.id);
    await gap('открыть ' + item.name);
    await openComputer(found);
    const applied = await applyIntervals(item);
    if (!(await backToList())) throw new Error('не удалось вернуться к списку компьютеров');
    return applied;
  }

  function hasTimeFields(scope) {
    return !!(timeInputs(scope, 'Начало') && timeInputs(scope, 'Конец'));
  }

  async function applyIntervals(item) {
    await gap('подойти к полям ' + item.name);
    const scope = await clickAddTime();
    const times = hasTimeFields(scope);
    if (!times) log('полей «Начало»/«Конец» на странице нет — меняю только тариф');
    const applied = [];
    const tried = new Set();
    for (const iv of item.intervals) {
      if (state.abort) break;
      if (times) { applied.push(await oneInterval(item, iv, scope)); await sleep(700); continue; }
      if (!iv.name && !iv.price) {
        log('время ' + iv.start + ' → ' + iv.end + ' задать негде: на странице компьютера таких полей нет');
        continue;
      }
      /* на странице компьютера одно поле тарифа: второй строкой с тем же тарифом менять нечего */
      const key = String(iv.price || iv.name || '');
      if (tried.has(key)) { applied.push('тариф ' + key + ' (уже обработан)'); continue; }
      tried.add(key);
      await gap('сменить тариф ' + item.name);
      /* смена тарифа перезагружает страницу сайта, и скрипт при этом умирает:
         сохраняем «следующий компьютер» ЗАРАНЕЕ, чтобы после перезагрузки
         продолжить с него, а не повторять этот же */
      state.reloadExpected = true;
      saveRunStage(state.index + 1);
      const r = await pickTariff(iv, scope);
      applied.push('тариф ' + r.price + (r.skipped ? ' (уже нужный)' : ''));
      if (!r.skipped) break;
      state.reloadExpected = false;
      saveRunStage(state.index);
    }
    if (!applied.length) throw new Error('менять нечего: тариф уже нужный');
    return applied;
  }

  /* ── сбор текущего состояния до начала изменений ── */
  function tariffNum(v) {
    const m = /(\d{1,6})/.exec(String(v == null ? '' : v).replace(',', '.'));
    return m ? parseInt(m[1], 10) : null;
  }

  function tariffMap() {
    const cur = new Map();
    findComputerCards().forEach((c) => {
      const n = tariffNum(c.tariff);
      if (n !== null) cur.set(String(c.name).toUpperCase(), n);
    });
    return cur;
  }

  /* минуты по Москве (0..1439) */
  function mskMinutes(d) {
    const s = new Intl.DateTimeFormat('en-GB', { timeZone: MSK_TZ, hour: '2-digit', minute: '2-digit', hour12: false, hourCycle: 'h23' }).format(d || nowMsk());
    const p = s.split(':').map(Number);
    return p[0] * 60 + p[1];
  }

  /* строка плана, которая должна действовать сейчас: та, чьё начало ближе всего позади текущего момента */
  function activeRow(ivs, mins) {
    let best = null;
    (ivs || []).forEach((iv) => {
      const m = hhmm(iv.start);
      if (!m) return;
      const at = parseInt(m.slice(0, 2), 10) * 60 + parseInt(m.slice(3, 5), 10);
      let back = mins - at;
      if (back < 0) back += 1440;
      if (!best || back < best.back) best = { iv: iv, at: at, back: back };
    });
    return best;
  }

  function surveyPlan(plan, cur, mins) {
    cur = cur || tariffMap();
    mins = (mins === undefined) ? mskMinutes() : mins;
    const keep = [], skip = [];
    (plan || []).forEach((item) => {
      const now = cur.get(String(item.name).toUpperCase());
      const a = activeRow(item.intervals, mins);
      const want = a ? tariffNum(a.iv.price) : null;
      if (want === null) { keep.push(item); return; }
      if (now !== null && now === want) { skip.push({ name: item.name, id: item.id, tariff: now, at: hhmm(a.iv.start) }); return; }
      item.wantNow = want; item.nowTariff = now; item.startNow = hhmm(a.iv.start);
      keep.push(item);
    });
    return { keep: keep, skip: skip, read: cur.size, mins: mins };
  }

  function surveyStage() {
    const s = surveyPlan(state.plan);
    state.surveyed = true;
    let txt = 'текущее состояние (' + s.read + ' компов со списка, сейчас ' + hhmm(String(Math.floor(s.mins / 60)) + ':' + String(s.mins % 60).padStart(2, '0')) + ' Мск): менять нужно у ' + s.keep.length;
    if (s.keep.length) txt += ' — ' + s.keep.map((x) => x.name + ' (' + (x.nowTariff === null ? '?' : x.nowTariff) + ' → ' + x.wantNow + ', строка с ' + x.startNow + ')').join(', ');
    if (s.skip.length) txt += '; уже правильный у ' + s.skip.length;
    log(txt);
    post({ t: 'survey', skip: s.skip.map((x) => x.name), total: s.keep.length });
    state.plan = s.keep; state.total = s.keep.length; state.index = 0; state.skipped = s.skip.length;
    saveRunStage(0);
    return s.keep.length > 0;
  }

  function saveRunStage(index, phase) {
    saveTask({
      action: 'run', plan: state.plan, index: index, total: state.total, skipped: state.skipped || 0,
      key: runKey, surveyed: !!state.surveyed, phase: phase || 'run', cfg: cfg,
      pausedAt: phase === 'auth' ? Date.now() : (state.pausedAt || 0),
      /* состояние, которое иначе теряется при перезагрузке страницы сайтом: */
      startedAt: state.startedAt || Date.now(),
      wrongTry: state.wrongTry || 0,
      surveyTries: state.surveyTries || 0,
      failed: state.failed || [],
      doneCount: state.done || 0,
    });
  }

  /* ── вход в cabinets fogplay: активен или нет ── */
  const AUTH_PAUSE_MS = 10 * 60000;

  function authState() {
    /* кабинет — это страницы, начинающиеся с /merchant/: список компов, карточка, тарифы.
       Всё остальное (/become-a-merchant/, /, /login, …) — сессия не в кабинете */
    if (!/^\/merchant\//i.test(location.pathname)) return 'none';
    if (/login|signin|\/auth|sso/i.test(location.pathname + location.search)) return 'none';
    /* SPA может держать URL кабинета и показывать форму входа поверх: есть поле
       пароля и нет ни одной карточки компьютера — входа нет. Без этой проверки
       разлогин на /merchant/... не детектировался вовсе */
    try {
      if (document.querySelector('input[type="password"]') && findComputerCards().length === 0) return 'none';
    } catch (e) {}
    return 'ok';
  }

  function pauseForAuth(reason) {
    if (state.heartbeat) { clearInterval(state.heartbeat); state.heartbeat = null; }
    state.running = false;
    state.pausedAt = Date.now();
    try { sessionStorage.setItem('fpt_auth_posted', 'none'); } catch (e) {}
    saveRunStage(state.index, 'auth');
    log('⨯ fogplay: нет входа в cabinets (' + (reason || 'страница входа') + ') — прогон остановлен на компе ' + (state.index + 1) + ' из ' + state.total, 'err');
    post({ t: 'authLost', site: 'mts', at: mskFmt(new Date(), true), index: state.index, total: state.total, name: (state.plan[state.index] || {}).name || '' });
  }

  /* сигнал жизни во время прогона + контроль: если страница стала не кабинетом, останавливаем прогон */
  function beat() {
    if (!state.running) return;
    if (authState() === 'none') { pauseForAuth('во время прогона страница перестала быть кабинетом (' + location.pathname + ')'); return; }
    post({ t: 'alive', index: state.index + 1, total: state.total, name: state.name, done: state.done, key: runKey });
  }

  function finishRun() {
    const heartbeat = state.heartbeat;
    if (heartbeat) clearInterval(heartbeat);
    state.running = false; state.index = 0; state.name = ''; state.heartbeat = null;
    clearTask();
    publishList();
    post({ t: 'done', failed: state.failed, key: runKey });
    log('готово: изменено ' + state.done + ' из ' + state.total + (state.skipped ? (' · уже правильных пропущено ' + state.skipped) : '') + (state.failed.length ? (', не удалось: ' + state.failed.join(', ')) : ''));
  }

  async function goNextStage() {
    state.index++;
    /* сайт перезагружает страницу компьютера сам после смены тарифа:
       не мешаем ему и не идём на следующий компьютер, пока он это делает */
    if (state.reloadExpected) {
      state.reloadExpected = false;
      saveRunStage(state.index);
      log('жду перезагрузки страницы после смены тарифа');
      await flushOutbox(8000);
      await sleep(4000);
      /* если мы ещё здесь — перезагрузки не было, иду сам */
      if (state.index >= state.plan.length) { finishRun(); if (onEditPage()) { await flushOutbox(8000); location.href = LIST_URL(); } return; }
      const nx = state.plan[state.index];
      if (nx.id) { await gap('перейти к ' + nx.name); await flushOutbox(8000); location.href = EDIT_URL(nx.id); }
      else runStep().catch((e) => { log('✗ переход прерван: ' + e.message); finishRun(); });
      return;
    }
    if (state.index >= state.plan.length) {
      finishRun();
      if (onEditPage()) { await gap('вернуться к списку компьютеров'); await flushOutbox(8000); location.href = LIST_URL(); }
      return;
    }
    const item = state.plan[state.index];
    if (item.id) { await gap('перейти к ' + item.name); saveRunStage(state.index); await flushOutbox(8000); location.href = EDIT_URL(item.id); }
    else if (onEditPage()) { await gap('вернуться к списку'); saveRunStage(state.index); await flushOutbox(8000); location.href = LIST_URL(); }
    else await runStep();
  }

  async function runStep() {
    const item = state.plan[state.index];
    post({ t: 'progress', index: state.index + 1, total: state.total, name: item.name, key: runKey });
    state.name = item.name;

    if (onEditPage()) {
      /* страница перезагрузилась сама (сайт меняет её после смены тарифа):
         не работаем на чужом компьютере — идём по адресу из плана */
      if (item.id && currentCompId() && String(item.id) !== currentCompId()) {
        state.wrongTry = (state.wrongTry || 0) + 1;
        if (state.wrongTry > 4) {
          /* сайт упорно показывает не тот компьютер: не зацикливаемся, пропускаем и идём дальше */
          log('⊘ ' + item.name + ': страница не открывается по адресу (на странице compId=' + currentCompId() + ') — пропускаю', 'err');
          state.failed.push(item.name);
          state.index++;
          state.wrongTry = 0;
          saveRunStage(state.index);
          await flushOutbox(8000);
          if (state.index >= state.plan.length) {
            finishRun();
            if (onEditPage()) { await gap('вернуться к списку'); await flushOutbox(8000); location.href = LIST_URL(); }
            return;
          }
          const nx = state.plan[state.index];
          await gap('перейти к ' + nx.name);
          await flushOutbox(8000);
          location.href = nx.id ? EDIT_URL(nx.id) : LIST_URL();
          return;
        }
        log('⊘ открыт не тот компьютер ( compId=' + currentCompId() + ', нужен ' + item.id + ' ' + item.name + ') · попытка ' + state.wrongTry + ' из 5');
        saveRunStage(state.index);
        await gap('перейти к ' + item.name);
        await flushOutbox(8000);
        location.href = EDIT_URL(item.id);
        return;
      }
      state.wrongTry = 0;
      log('страница компьютера ' + item.name + ' (compId=' + (currentCompId() || '—') + '), работаю с полями на ней');
      return runItemWithRetry(item, () => applyIntervals(item));
    }

    if (item.id) {
      await gap('открыть ' + item.name + ' (compId=' + item.id + ')');
      log('открываю ' + item.name + ' по адресу compId=' + item.id);
      saveRunStage(state.index);
      await flushOutbox(8000);
      location.href = EDIT_URL(item.id);
      return;
    }

    return runItemWithRetry(item, async () => {
      const applied = await attemptComputer(item);
      return applied;
    });
  }

  const NO_RETRY_RE = /не нашёл поле|не найден редактор|не найден в списке|менять нечего/;

  async function runItemWithRetry(item, work) {
    let ok = false, lastError = '';
    const maxAttempts = Math.max(1, cfg.attempts || 1);
    for (let attempt = 1; attempt <= maxAttempts && !state.abort; attempt++) {
      try {
        const applied = await work();
        log('✓ ' + item.name + ': ' + applied.join('; ') + ' — сохранено');
        post({ t: 'pcStatus', name: item.name, id: item.id, ok: true, last: applied.join('; '), attempts: attempt, key: runKey });
        ok = true; state.done++;
        break;
      } catch (err) {
        lastError = err.message;
        log('⚠ ' + item.name + ': ' + err.message);
        pressEscape();
        if (NO_RETRY_RE.test(lastError)) break;
        if (attempt < maxAttempts) {
          const pause = Math.max(3000, cfg.retryPauseMs || 12000);
          log('пауза ' + (pause / 1000).toFixed(0) + ' с перед повтором ' + item.name);
          await sleep(pause);
        }
      }
    }
    if (!ok) {
      log('✗ ' + item.name + ': пропущен');
      post({ t: 'pcStatus', name: item.name, id: item.id, ok: false, last: lastError, key: runKey });
      state.failed.push(item.name);
    }
    if (state.abort) { finishRun(); return; }
    await goNextStage();
  }

  async function ensureSurvey() {
    if (state.surveyed) return 'run';
    if (!isListPage()) {
      state.surveyTries = (state.surveyTries || 0) + 1;
      if (state.surveyTries > 4) {
        /* список не открывается (500, пустой ответ, сайт капризничает): не ходим вечно */
        log('⨯ список компьютеров не открылся за ' + state.surveyTries + ' попытки (' + location.pathname + ') — прогон остановлен', 'err');
        state.failed = (state.plan || []).map((p) => p.name);
        finishRun();
        return 'nav';
      }
      log('собираю текущее состояние компов — перехожу к списку (попытка ' + state.surveyTries + ' из 5)');
      await gap('перейти к списку компьютеров');
      saveRunStage(0);
      await flushOutbox(8000);
      location.href = LIST_URL();
      return 'nav';
    }
    state.surveyTries = 0;
    return surveyStage() ? 'run' : 'done';
  }

  async function proceed() {
    if (authState() === 'none') { pauseForAuth('открыта страница входа вместо cabinets'); return; }
    const r = await ensureSurvey();
    if (r === 'nav') return;
    if (r === 'done') { log('менять нечего: у всех компов из плана тариф уже нужный'); finishRun(); return; }
    await runStep();
  }

  function startRun(plan) {
    if (authState() === 'none') {
      log('⨯ fogplay: нет входа в cabinets — запуск не начат', 'err');
      /* задачу сохраняем с фазой «auth»: после входа прогон догоняется
         автоматически (resumeTask). Раньше задача не сохранялась — обещанный
         догон был пустым словом, смена терялась до следующей границы */
      state.plan = plan; state.total = plan.length; state.index = 0;
      state.failed = []; state.done = 0; state.skipped = 0;
      state.wrongTry = 0; state.surveyTries = 0; state.startedAt = Date.now(); state.pausedAt = 0;
      try { sessionStorage.setItem('fpt_auth_posted', 'none'); } catch (e) {}
      saveRunStage(0, 'auth');
      post({ t: 'authLost', site: 'mts', at: mskFmt(new Date(), true), index: 0, total: plan.length, name: '' });
      return;
    }
    runKey = 'r' + Date.now();
    state.running = true; state.abort = false; state.failed = []; state.done = 0; state.skipped = 0;
    state.plan = plan; state.index = 0; state.total = plan.length; state.name = ''; state.surveyed = false; state.reloadExpected = false;
    state.wrongTry = 0; state.surveyTries = 0; state.startedAt = Date.now();
    state.pausedAt = 0;
    resetRhythm();
    const intervalsTotal = plan.reduce((s, p) => s + (p.intervals || []).length, 0);
    log('старт: ' + plan.length + ' компов, ' + intervalsTotal + ' изменений · по Москве ' + mskFmt(new Date(), true) + ' (' + clock.source + ')');
    if (state.heartbeat) clearInterval(state.heartbeat);
    state.heartbeat = setInterval(beat, 5000);
    saveRunStage(0);
    proceed().catch((e) => { log('✗ запуск прерван: ' + e.message); finishRun(); });
  }

  async function resumeRun(task) {
    if (task.cfg) { cfg = Object.assign({}, DEFAULTS, task.cfg); saveCfg(); }
    const ageSec = Math.round((Date.now() - (task.at || Date.now())) / 1000);
    runKey = task.key || ('r' + Date.now());
    state.running = true; state.abort = false;
    state.failed = Array.isArray(task.failed) ? task.failed.slice() : [];
    state.done = task.doneCount || 0;
    state.plan = task.plan || []; state.total = task.total || state.plan.length;
    state.index = Math.min(Math.max(0, task.index || 0), state.plan.length);
    state.surveyed = !!task.surveyed;
    state.skipped = task.skipped || 0;
    /* счётчики переживают перезагрузку страницы, иначе зацикливание «не тот компьютер»
       и «список не открылся» бесконечно */
    state.wrongTry = task.wrongTry || 0;
    state.surveyTries = task.surveyTries || 0;
    state.startedAt = task.startedAt || task.at || Date.now();
    loadRhythm();
    if (state.index >= state.plan.length) { log('запуск уже пройден целиком (компов в плане: ' + state.total + ') — дозавершаю'); finishRun(); return true; }
    log('продолжаю запуск, начатый ' + mskFmt(new Date(task.at || Date.now()), true) + ' (' + ageSec + ' с назад): комп ' + (state.index + 1) + ' из ' + state.total + ' · ' + ((state.plan[state.index] || {}).name || ''));
    if (state.heartbeat) clearInterval(state.heartbeat);
    state.heartbeat = setInterval(beat, 5000);
    await proceed().catch((e) => { log('✗ продолжение прервано: ' + e.message); finishRun(); });
    return true;
  }

  async function runPlan(plan) {
    if (state.running) { log('уже выполняется — «Стоп» для прерывания'); return; }
    await syncClock();
    startRun(plan);
  }


  /* ── вкладка «Тарифы»: читаем текст страницы и берём цену за час ── */
  function isTariffsPage() { return /tarif|tariff/i.test(location.pathname); }

  function pageText() {
    let t = '';
    try { t = document.body ? (document.body.innerText || document.body.textContent || '') : ''; } catch (e) { t = ''; }
    let frames = '';
    try {
      Array.prototype.slice.call(document.querySelectorAll('iframe, frame')).forEach((f) => {
        let d = null;
        try { d = f.contentDocument; } catch (e) { d = null; }
        if (!d || !d.body) return;
        let ft = '';
        try { ft = d.body.innerText || d.body.textContent || ''; } catch (e) { ft = ''; }
        if (ft) frames += '\n' + ft;
      });
    } catch (e) {}
    return String(t) + (frames ? '\n' + frames : '');
  }

  /* цена на этой странице всегда с копейками: 50,00 / 30,00 / 100,00 */
  const MONEY_LINE = /^\d{1,6}[.,]\d{1,2}(\s*(₽|р\.?|руб\.?|рублей))?$/i;
  const HEADER_WORD = /^(название|цена|тариф|платформа|час|руб|₽)/i;

  function priceOf(line) {
    const d = String(line).match(/\d{1,6}/);
    if (!d) return 0;
    const v = parseInt(d[0], 10);
    return (v > 0 && v <= 100000) ? v : 0;
  }

  function tariffsFromText(text) {
    const lines = String(text).split(/\r?\n/).map(norm).filter(Boolean);
    const out = [];
    const seen = new Set();
    const push = (name, price) => {
      if (!price) return;
      const key = (name || '') + '|' + price;
      if (seen.has(key)) return;
      seen.add(key);
      out.push({ name: name || String(price), price: price, label: (name && name !== String(price)) ? (name + ' — ' + price) : String(price) });
    };

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];

      const oneRow = /^(.{1,24}?)\s+(\d{1,4}[.,]\d{1,2})\s+(\d{1,4}[.,]\d{1,2})\s*$/i.exec(line);
      if (oneRow && !HEADER_WORD.test(norm(oneRow[1]))) { push(norm(oneRow[1]), priceOf(oneRow[2])); continue; }

      if (!MONEY_LINE.test(line)) continue;

      let name = '';
      const prev = lines[i - 1] || '';
      if (prev && !MONEY_LINE.test(prev) && prev.length <= 24 && !HEADER_WORD.test(prev)) name = prev;

      const run = [];
      while (i < lines.length && MONEY_LINE.test(lines[i])) { run.push(priceOf(lines[i])); i++; }
      i--;
      if (!run.length) continue;
      push(name, run[0]);
    }

    out.sort((a, b) => (a.price - b.price) || String(a.name).localeCompare(String(b.name), 'ru'));
    return out;
  }

  function cellNumber(text) {
    const m = /(\d{1,6})(?:[.,]\d{1,2})?/.exec(String(text).replace(/\s+/g, ''));
    if (!m) return 0;
    const v = parseInt(m[1], 10);
    return (v > 0 && v <= 10000) ? v : 0;
  }

  /* значения таблицы лежат в value у input (поле name="name" value="50"), не в тексте */
  function readTariffsFromTable() {
    const out = [];
    const seen = new Set();
    const pick = (cell) => {
      if (!cell) return '';
      const i = cell.querySelector('input, textarea, select');
      if (i) { const v = i.value !== undefined ? i.value : (i.getAttribute('value') || ''); return norm(v) || norm(i.getAttribute('placeholder')); }
      return norm(cell.textContent);
    };
    const take = (table) => {
      $$('tr', table).forEach((tr) => {
        const cells = $$('td', tr);
        if (cells.length < 2) return;
        const rawName = pick(cells[0]);
        if (!rawName || /название/i.test(rawName)) return;
        const priceHour = cellNumber(pick(cells[1]));
        if (!priceHour) return;
        if (/^цена/i.test(rawName)) return;
        const key = rawName + '|' + priceHour;
        if (seen.has(key)) return;
        seen.add(key);
        out.push({ name: rawName, price: priceHour, label: (rawName !== String(priceHour)) ? (rawName + ' — ' + priceHour) : String(priceHour) });
      });
    };

    const tariffsTables = $$('table.merchant-table__tariffs');
    if (tariffsTables.length) {
      tariffsTables.forEach(take);
      out.sort(sortTariffs);
      return out.filter((x) => !/auto created for dynamic/i.test(x.name));
    }

    $$('table').forEach((table) => { if ($$('tbody tr', table).length > 1) take(table); });
    out.sort(sortTariffs);
    return out;
  }

  const sortTariffs = (a, b) => (a.price - b.price) || String(a.name).localeCompare(String(b.name), 'ru');

  function textHasTariffTable(text) {
    return /цена за час|цена на платформе/i.test(text) || (isTariffsPage() && /\d{1,4}[.,]\d{2}/.test(text));
  }

  function reportTariffsFromText(source) {
    let list = readTariffsFromTable();
    if (!list.length) {
      const text = pageText();
      if (!textHasTariffTable(text)) return null;
      list = tariffsFromText(text);
    }
    if (!list.length) return null;
    log('тарифы (' + source + '): ' + list.map((x) => x.label).join(', '));
    post({ t: 'tariffs', tariffs: list });
    return list;
  }

  /* текст страницы меняется по мере отрисовки: читаем его наблюдателем, а не перебором узлов */
  function watchTariffText(maxMs, opts) {
    const quiet = !!(opts && opts.quiet);
    let done = false;
    let deb = null;
    const dump = (limit) => pageText().replace(/\s+/g, ' ').trim().slice(0, limit || 1200);
    const report = () => { if (!done && reportTariffsFromText('текст: ' + FRAME_LABEL)) done = true; };
    const diag = () => {
      const raw = pageText();
      const lines = raw.split(/\r?\n/).map(norm).filter(Boolean);
      const rows = $$('tr.merchant-table__item, table tr').filter((tr) => !tr.querySelector('th'));
      const filled = rows.filter((tr) => $$('input', tr).some((i) => norm(i.value)));
      const firstValues = rows.slice(0, 3).map((tr) => $$('input', tr).map((i) => (i.getAttribute('name') || '?') + '=' + norm(i.value)).join(', '));
      log('диагностика (' + FRAME_LABEL + '): таблиц ' + $$('table').length + ', строк ' + rows.length +
        ', строк со значениями ' + filled.length + ' [' + firstValues.join(' | ') + ']' +
        ', символов текста ' + raw.length);
      if (IS_TOP) log('фреймы страницы: ' + frameReport());
    };

    report();
    if (done) return true;
    if (!quiet) diag();

    const mo = new MutationObserver(() => { if (deb) clearTimeout(deb); deb = setTimeout(report, 400); });
    try { mo.observe(document.documentElement, { childList: true, subtree: true, characterData: true }); } catch (e) {}
    setTimeout(() => {
      report();
      if (!done) {
        log('✗ в тексте (' + FRAME_LABEL + ') цен нет. Текст: ' + dump(600));
        if (IS_TOP) post({ t: 'tariffs', tariffs: [], error: 'таблица не прочитана', pageText: dump(900) });
      }
      done = true;
      try { mo.disconnect(); } catch (e) {}
      if (deb) clearTimeout(deb);
    }, maxMs || 15000);
    return false;
  }

  async function readTariffsFromModal() {
    log('запасной вариант: список «Тариф» в окне «Добавить время»');
    if (!(await ensureList())) throw new Error('нет страницы «Компьютеры»');
    const cards = findComputerCards();
    if (!cards.length) throw new Error('в списке нет компьютеров');
    logStructure('страница компьютеров');
    await openComputer(cards[0]);
    const scope = await clickAddTime();
    const trigger = findControlByLabel(scope, 'Тариф', true);
    if (!trigger) throw new Error('в окне нет списка «Тариф»');
    clickEl(trigger);
    await sleep(900);
    let opts = collectPriceOptions(scope);
    if (opts.length < 2) { await sleep(900); opts = collectPriceOptions(scope); }
    pressEscape();
    await sleep(500);
    await backToList();
    return opts
      .filter((o) => o.price != null && !/нет/i.test(o.label))
      .map((o) => ({ name: norm(o.label), price: o.price, label: norm(o.label) }));
  }

  async function collectTariffs() {
    /* основной путь: окно «Добавить время» на странице «Компьютеры» — тот же документ, где читаются карточки */
    if (isListPage()) {
      const list = await readTariffsFromModal();
      if (list.length) { postTariffs(list); return; }
      log('✗ в окне «Добавить время» список тарифа пуст');
    }

    /* если мы не на «Компьютеры» — переходим туда (страница читается) и продолжаем после загрузки */
    if (!isListPage()) {
      saveTask({ action: 'tariffsModal', from: location.href });
      log('перехожу на страницу «Компьютеры»: ' + siteOrigin() + '/merchant/computers/');
      await flushOutbox(8000);
      location.href = siteOrigin() + '/merchant/computers/';
      return;
    }

    /* вторая попытка: текст текущей страницы (на вкладке «Тарифы» его обычно нет) */
    logStructure('текущая страница');
    if (watchTariffText(10000, { quiet: false })) return;
    log('✗ тарифы не собраны');
  }

  function postTariffs(list) {
    log('тарифы: ' + list.map((x) => x.label).join(', '));
    post({ t: 'tariffs', tariffs: list });
  }
  async function resumeTask() {
    const task = loadTask();
    if (!task) return false;
    /* задачу НЕ стираем сразу: первое новое сохранение происходит через несколько секунд
       (пауза + переход), и минутная перезагрузка сайта в этом окне не должна убить прогон.
       clearTask ниже — только на ветках, где задача признана непроходемой */

    if (task.action === 'tariffsModal') {
      clearTask();
      if (!isListPage()) { log('✗ не удалось открыть страницу «Компьютеры»'); return false; }
      log('на странице «Компьютеры», читаю тарифы из окна «Добавить время»');
      try {
        const list = await readTariffsFromModal();
        if (list.length) { postTariffs(list); return true; }
        log('✗ список тарифа в окне пуст');
      } catch (e) { log('✗ ' + e.message); }
      return false;
    }

    if (task.action === 'tariffs') {
      if (isTariffsPage() && watchTariffText(15000)) return true;
      if (isListPage()) return await tariffsModalFlow();
      clearTask();
      log('задача «тарифы» потеряла страницу — сбрасываю');
      return false;
    }

    if (task.action === 'run') {
      if (!Array.isArray(task.plan) || !task.plan.length) { clearTask(); log('✗ задача запуска пуста — сбрасываю'); return false; }
      if (task.phase === 'stop') { clearTask(); log('остановка была запрошена ранее — прогон не продолжаю'); return false; }
      if (task.phase === 'auth') {
        if (authState() === 'none') {
          state.plan = task.plan; state.total = task.total || task.plan.length; state.index = task.index || 0; state.pausedAt = task.pausedAt || Date.now();
          pauseForAuth('вход всё ещё не выполнен');
          return true;
        }
        const age = Date.now() - (task.pausedAt || task.at || 0);
        if (age > AUTH_PAUSE_MS) { clearTask(); log('fogplay: прогон, прерванный из-за отсутствия входа ' + Math.round(age / 60000) + ' мин назад, не догоняем (окно ' + Math.round(AUTH_PAUSE_MS / 60000) + ' мин)', 'warn'); return false; }
        log('fogplay: вход восстановлен — догоняю прерванный прогон с компa ' + ((task.index || 0) + 1) + ' из ' + (task.total || task.plan.length));
        try { sessionStorage.setItem('fpt_auth_posted', 'ok'); } catch (e) {}
        post({ t: 'authRestored', site: 'mts', at: mskFmt(new Date(), true) });
        task.phase = 'run';
      }
      /* страница может быть любой (в т.ч. потерянной после редиректа на вход):
         resumeRun → proceed → ensureSurvey сам отводит прогон к списку */
      await resumeRun(task);
      return true;
    }

    clearTask();
    return false;
  }

  async function tariffsModalFlow() {
    log('читаю тарифы из окна «Добавить время»');
    try {
      const list = await readTariffsFromModal();
      if (list.length) { postTariffs(list); return true; }
      log('✗ список тарифа в окне пуст');
    } catch (e) { log('✗ ' + e.message); }
    return false;
  }

  /* сбор состояния без каких-либо изменений на сайте */
  async function surveyOnly(plan) {
    const cards = findComputerCards();
    if (!isListPage() || !cards.length) { log('сбор состояния: нужна страница «Компьютеры» со списком компов'); return; }
    if (!(plan || []).length) { log('сбор состояния: план пуст'); return; }
    const cur = tariffMap();
    const s = surveyPlan(plan, cur);
    let txt = 'сбор состояния (без изменений): компов на странице ' + cards.length + ', тарифов прочитано ' + cur.size +
      ' · сейчас ' + hhmm(String(Math.floor(s.mins / 60)) + ':' + String(s.mins % 60).padStart(2, '0')) + ' Мск · менять нужно у ' + s.keep.length +
      (s.keep.length ? (': ' + s.keep.map((x) => x.name + ' (' + (x.nowTariff === null ? '?' : x.nowTariff) + ' → ' + x.wantNow + ')').join(', ')) : '');
    if (s.skip.length) txt += ' · уже правильный у ' + s.skip.length + ': ' + s.skip.map((x) => x.name + '=' + x.tariff).join(', ');
    log(txt);
    post({ t: 'survey', skip: s.skip.map((x) => x.name), total: s.keep.length });
  }

  /* ── приём команд ── */
  function handleCmd(msg) {
    if (!msg) return;
    const action = msg.cmd || msg.t;
    if (!action || action === 'cmd') return;
    if (!IS_TOP) return;
    if (msg.__seq && msg.__seq === lastSeq) return;
    lastSeq = msg.__seq || '';
    /* ключ дедупликации включает __seq: иначе второй «СТАРТ» того же плана
       (например, сразу после «Стоп») молча проглатывался */
    const key = action + ':' + String(msg.__seq || '') + ':' + JSON.stringify(msg.plan || msg.cfg || '');
    if (isDuplicate(key)) return;
    if (action !== 'log' && action !== 'cfg' && action !== 'collect') log('команда: ' + action);
    if (action === 'cfg') { cfg = Object.assign({}, DEFAULTS, msg.cfg || {}); saveCfg(); post({ t: 'cfgAck', cfg: cfg }); }
    else if (action === 'collect') { publishList(true); }
    else if (action === 'clock') { syncClock().catch((e) => log('✗ часы: ' + e.message)); }
    else if (action === 'tariffs') { runCmd(() => collectTariffs(), 'тарифы'); }
    if (action === 'run') { if (msg.cfg) { cfg = Object.assign({}, DEFAULTS, msg.cfg); saveCfg(); } runCmd(() => runPlan(msg.plan || []), 'запуск'); }
    else if (action === 'survey') { runCmd(() => surveyOnly(msg.plan || []), 'сбор состояния'); }
    else if (action === 'stop') {
      state.abort = true;
      if (state.running) { saveRunStage(state.index, 'stop'); log('остановка запрошена (запомнена: переживёт перезагрузку страницы)'); }
      else { clearTask(); log('остановка запрошена'); }
      if (state.running) { try { pressEscape(); } catch (e) {} }
    }
    else if (action === 'ping') { publishList(true); }
  }

  /* любая команда с ошибкой должна быть видна в журнале, а не уходить в молчание */
  function runCmd(fn, label) {
    try {
      const r = fn();
      if (r && typeof r.catch === 'function') r.catch((e) => log('✗ ' + label + ': ' + (e && e.message || e)));
    } catch (e) {
      log('✗ ' + label + ': ' + (e && e.message || e));
    }
  }

  /* IS_TOP объявляется ВЫШЕ takePendingCmd: handleCmd читает его, а takePendingCmd
     может вызвать handleCmd немедленно — ниже объявления была бы зона мёртвого
     объявления (ReferenceError), и весь скрипт умирал на пустом месте */
  const IS_TOP = (function () {
    try { return window.self === window.top; } catch (e) { return false; }
  })();
  const FRAME_LABEL = IS_TOP ? 'верхний фрейм' : ('фрейм ' + (location.href || 'непрозрачный origin'));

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
      if (msg) handleCmd(msg);
    });
  }).observe(document.documentElement, { attributes: true, attributeFilter: [CMD_ATTR] });
  takePendingCmd();

  window.addEventListener('error', (e) => {
    /* ошибки сторонних скриптов сайта в журнал не пишем — только свои */
    try {
      if (e.filename && e.filename.indexOf(location.hostname) < 0) return;
      log('✗ ошибка страницы/скрипта: ' + (e.message || e.type), 'err');
    } catch (x) {}
  });

  function siteOrigin() {
    if (location.origin && location.origin !== 'null') return location.origin;
    return 'https://fogplay.mts.ru';
  }

  function frameReport() {
    const parts = [];
    try {
      const list = Array.prototype.slice.call(document.querySelectorAll('iframe, frame'));
      list.forEach((f, i) => {
        let d = null, nodes = -1, chars = 0;
        try { d = f.contentDocument; } catch (e) { d = null; }
        if (d) {
          try { nodes = d.querySelectorAll('*').length; } catch (e) { nodes = -1; }
          try { chars = ((d.body && (d.body.innerText || d.body.textContent)) || '').length; } catch (e) { chars = 0; }
        }
        parts.push('iframe[' + i + '] ' + (f.src || 'без src') + ': узлов ' + nodes + ', символов текста ' + chars);
      });
    } catch (e) { parts.push('список фреймов недоступен'); }
    return parts.length ? parts.join(' || ') : 'вложенных фреймов нет';
  }

  function boot() {
    loadCfg();
    if (IS_TOP && /^https?:$/i.test(location.protocol)) {
      /* тип загрузки выписываем, чтобы в журнале было видно, КТО перезагружает страницу:
         reload — перезагрузила сама страница (keepalive сайта или location.reload()),
         navigate — обычный переход, back_forward — история */
      let navType = '?';
      try {
        const nav = performance.getEntriesByType('navigation');
        if (nav && nav[0] && nav[0].type) navType = nav[0].type;
      } catch (e) {}
      post({ t: 'log', text: 'исполнитель ' + VERSION + ' загрузился: ' + location.pathname + ' · загрузка: ' + navType + ' · пауза ' + Math.round((cfg.minGapMs || 0) / 1000) + '–' + Math.round((cfg.maxGapMs || 0) / 1000) + ' с', at: mskFmt(new Date(), true) });
    }
    if (!IS_TOP) return;   /* во вложенных фреймах ничего не читаем: данные тарифов берутся из верхнего фрейма */

    /* KeepAlive: на главной после перехода keepAlive возвращаемся к компьютерам */
    if (!loadTask() && /^\/merchant\/?$/i.test(location.pathname)) {
      let ka = '';
      try { ka = sessionStorage.getItem('fpt_ka') || ''; } catch (e) {}
      if (ka) { try { sessionStorage.removeItem('fpt_ka'); } catch (e) {} location.href = LIST_URL(); return; }
    }

    /* часы сверяем при загрузке, но не чаще раза в час (кэш в sessionStorage):
       минутный keepalive-релоад сайта при этом обходится без единого запроса плагина */
    syncClock();

    if (authState() === 'none') {
      const t = loadTask();
      post({ t: 'log', text: 'открыта страница входа — сессия fogplay не активна' + (t ? ('; незавершённый прогон сохранён (комп ' + ((t.index || 0) + 1) + ' из ' + (t.total || '?') + ')') : ''), at: mskFmt(new Date(), true) });
      /* Тревога — один раз на смену состояния входа (sessionStorage переживает
         перезагрузки вкладки). Раньше пуш был только при прерванном прогоне,
         и разлогин в простое не замечался вовсе */
      let posted = '';
      try { posted = sessionStorage.getItem('fpt_auth_posted') || ''; } catch (e) {}
      if (posted !== 'none') {
        try { sessionStorage.setItem('fpt_auth_posted', 'none'); } catch (e) {}
        post({ t: 'authLost', site: 'mts', at: mskFmt(new Date(), true), index: t ? (t.index || 0) : 0, total: t ? (t.total || 0) : 0, name: (t && t.plan && ((t.plan[t.index || 0] || {}).name)) || '', idle: !t });
      }
      return;
    }
    try {
      const posted = sessionStorage.getItem('fpt_auth_posted') || '';
      sessionStorage.setItem('fpt_auth_posted', 'ok');
      /* вход вернулся в простое (без задачи): сообщаем, чтобы снять тревогу */
      if (posted === 'none' && !loadTask()) post({ t: 'authRestored', site: 'mts', at: mskFmt(new Date(), true), idle: true });
    } catch (e) {}

    if (loadTask()) { runCmd(() => resumeTask(), 'продолжение задачи'); return; }

    if (isTariffsPage()) {
      log('фреймы страницы: ' + frameReport());
      watchTariffText(15000);
      return;
    }

    /* в простое ничего не собираем: список читаем только по явной команде (проверка или прогон).
       Часы сверяем один раз при загрузке страницы; периодических опросов сайта нет. */
  }
  /* после обновления расширения скрипт на вкладке становится «сиротой» и вкладка
     перестаёт отвечать («Receiving end does not exist»). Ловим признак и
     перезагружаем вкладку сами — задача прогона при этом переживёт перезагрузку */
  function ctxReload() {
    try {
      const last = parseInt(sessionStorage.getItem('fpt_ctx_reload') || '0', 10);
      if (Date.now() - last < 60000) return;
      sessionStorage.setItem('fpt_ctx_reload', String(Date.now()));
    } catch (e) {}
    location.reload();
  }
  setInterval(() => {
    try { chrome.runtime.sendMessage({ t: 'fptProbe' }); } catch (e) { ctxReload(); }
  }, 10000);

  /* KeepAlive сессии кабинета: раз в 5 минут в простое переключаемся
     компьютеры → главная и обратно — кабинет не разлогинивается */
  function keepAlive() {
    if (state.running) return;
    const p = location.pathname.replace(/\/+$/, '');
    if (p === '/merchant/computers') {
      try { sessionStorage.setItem('fpt_ka', '1'); } catch (e) {}
      location.href = siteOrigin() + '/merchant/';
    } else if (p === '/merchant') {
      location.href = LIST_URL();
    }
  }
  setInterval(keepAlive, 300000);

  window.addEventListener('unhandledrejection', (e) => { try { log('✗ необработанное обещание: ' + (e.reason && e.reason.message || e.reason)); } catch (x) {} });
  setTimeout(boot, 1200);
})();
