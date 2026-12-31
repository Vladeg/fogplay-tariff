/* Мост foghub: страница расширения <-> исполнитель foghub.js.
   Тот же канал, что и в fogplay (атрибуты documentElement), но состояние
   кладётся в отдельный ключ, чтобы списки двух cabinets не подменяли друг друга. */
(function () {
  'use strict';

  const CMD_ATTR = 'data-fpt-cmd';
  const EVT_ATTR = 'data-fpt-evt';

  const seenSeq = new Set();
  const seenCmd = new Map();
  const CMD_TTL = 15000;

  function note(set, key, max) {
    if (!key) return false;
    if (set.has(key)) return true;
    set.add(key);
    if (set.size > (max || 400)) { const first = set.values().next().value; set.delete(first); }
    return false;
  }

  function isCmdRepeat(key) {
    const now = Date.now();
    seenCmd.forEach((v, k) => { if (now - v > CMD_TTL) seenCmd.delete(k); });
    if (seenCmd.has(key)) return true;
    seenCmd.set(key, now);
    if (seenCmd.size > 100) { const first = seenCmd.keys().next().value; seenCmd.delete(first); }
    return false;
  }

  function readAttr(name) {
    try { const raw = document.documentElement.getAttribute(name); return raw ? JSON.parse(raw) : null; } catch (e) { return null; }
  }

  /* живое состояние входа — для ответа на ping в проверке перед сменой */
  function liveAuth() {
    try {
      if (/login|signin|\/auth|sso/i.test(location.pathname + location.search)) return 'none';
      if (document.querySelector('input[type="password"]') &&
          !document.querySelector('a[href*="/pc/index"], a[href*="/pc/view"], a[href*="/pc/update"]')) return 'none';
      return 'ok';
    } catch (e) { return 'unknown'; }
  }

  function handleEvt(d) {
    if (!d) return;
    if (note(seenSeq, d.__seq, 600)) return;
    try { chrome.runtime.sendMessage({ t: 'evt', detail: d }, function () { void chrome.runtime.lastError; }); } catch (e) {}
    if (d.t === 'fhList') {
      try { chrome.storage.local.set({ fogplay_fh_state: { href: d.href, msk: d.msk, clockSource: d.clockSource, computers: d.computers, at: Date.now() } }); } catch (e) {}
    }
  }

  const IS_TOP = (function () { try { return window.self === window.top; } catch (e) { return false; } })();

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || msg.t !== 'cmd') return;
    if (!IS_TOP) { try { sendResponse({ ok: false, skipped: 'не верхний фрейм' }); } catch (e) {} return; }
    /* свой __seq только чужим командам; пришедший с __seq страницы расширения сохраняем —
       иначе дедупликация проглотит повторный запуск того же плана */
    const payload = msg.__seq ? Object.assign({}, msg) : Object.assign({}, msg, { __seq: Date.now() + '-' + Math.floor(Math.random() * 1e6) });
    if (isCmdRepeat(payload.cmd + ':' + String(payload.__seq || '') + ':' + JSON.stringify(payload.plan || payload.cfg || ''))) {
      try { chrome.runtime.sendMessage({ t: 'evt', detail: { t: 'log', text: 'мост foghub: команда ' + payload.cmd + ' уже была меньше 15 с назад — повтор пропущен' } }); } catch (e) {}
      try { sendResponse({ ok: true, deduped: true }); } catch (e) {}
      return;
    }
    if (payload.cmd !== 'cfg' && payload.cmd !== 'collect') {
      try { chrome.runtime.sendMessage({ t: 'evt', detail: { t: 'log', text: 'мост foghub: команда ' + payload.cmd } }); } catch (e) {}
    }
    try {
      document.documentElement.setAttribute(CMD_ATTR, JSON.stringify(payload));
      sendResponse({ ok: true, href: location.href, auth: payload.cmd === 'ping' ? liveAuth() : '' });
    } catch (e) {
      try { sendResponse({ ok: false, error: String(e && e.message || e) }); } catch (x) {}
    }
  });

  const mo = new MutationObserver((records) => {
    records.forEach((r) => {
      if (r.type !== 'attributes' || r.attributeName !== EVT_ATTR) return;
      handleEvt(readAttr(EVT_ATTR));
    });
  });
  mo.observe(document.documentElement, { attributes: true, attributeFilter: [EVT_ATTR] });

  const REAL = /^https?:$/i.test(location.protocol);
  if (IS_TOP && REAL) {
    try { chrome.runtime.sendMessage({ t: 'evt', detail: { t: 'fhBridge', href: location.href, __seq: Date.now() + '-fhb' + Math.floor(Math.random() * 1e6) } }, function () { void chrome.runtime.lastError; }); } catch (e) {}
  }
})();
