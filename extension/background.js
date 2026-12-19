/* Фоновый планировщик.
   Строки плана задают, КОГДА у компьютера должен стоять тариф:
   в начало интервала (HH:MM по Москве) расширение применяет тариф этой строки.

   Будильник ставится ОДИН — ровно на ближайшее начало интервала.
   Никакого опроса раз в минуту нет: если тариф меняется дважды в сутки,
   worker проснётся дважды в сутки. План изменили — будильник переставляется. */

const PLANS_KEY = 'fogplay_plans';
const SETTINGS_KEY = 'fogplay_settings';
const STATE_KEY = 'fogplay_state';
const NT_MIN_INTERVAL_MS = 10 * 60000;   /* не чаще одного сообщения на площадку в 10 мин */
const ALARM = 'fpt_due';
const FH_AFTER = 'fpt_fh_after';   /* страховка: если fogplay не сообщил о завершении */
const FH_AFTER_MS = 6 * 60000;
let pendingFh = null;             /* прогон foghub, ожидающий окончания fogplay */
const MSK = 'Europe/Moscow';
const SITE = 'https://fogplay.mts.ru/*';
const FH_SITE = 'https://foghub.ru/*';
const FH_FACTOR = 1.25;      /* цена на foghub = тариф fogplay с поправкой сервиса */
const TARIFF_MIN = 28;       /* минимальный тариф платформы */
const LOOKBACK_MIN = 24 * 60;  /* опоздавшую границу ищем за последние сутки */
const SKIP_AHEAD_MIN = 60;     /* до следующей смены осталось <= часа — позднюю не применяем, ждём ближайшую */

let lastWarn = 0;
let lastSched = '';
const lastNtAt = { mts: 0, fh: 0 };

/* ── уведомления ntfy (имя топика хранится зашифрованным; заголовок сообщения — NT_TITLE) ── */
const NT_KEY = 'fogplay_nt_key';
const NT_DATA_KEY = 'fogplay_nt_data';
const NT_IV_KEY = 'fogplay_nt_iv';
const NT_TITLE = 'Fogplay tarif changer';

function b64ToBuf(b64) {
  const s = atob(b64);
  const u = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i);
  return u;
}
function ntKey(cb) {
  chrome.storage.local.get([NT_KEY], (o) => {
    const secret = o[NT_KEY];
    if (!secret) { cb(null); return; }
    crypto.subtle.importKey('raw', b64ToBuf(secret), 'AES-GCM', false, ['decrypt']).then((k) => cb(k)).catch(() => cb(null));
  });
}
function loadNt(cb) {
  chrome.storage.local.get([NT_DATA_KEY, NT_IV_KEY], (o) => {
    if (!o[NT_DATA_KEY] || !o[NT_IV_KEY]) { cb(null); return; }
    ntKey((key) => {
      if (!key) { cb(null); return; }
      crypto.subtle.decrypt({ name: 'AES-GCM', iv: b64ToBuf(o[NT_IV_KEY]) }, key, b64ToBuf(o[NT_DATA_KEY]))
        .then((plain) => {
          let s = null;
          try { s = JSON.parse(new TextDecoder().decode(plain)); } catch (e) { s = null; }
          cb(s && s.topic ? s : null);
        })
        .catch(() => cb(null));
    });
  });
}
function notifySite(site, text) {
  const now = Date.now();
  if (now - (lastNtAt[site] || 0) < NT_MIN_INTERVAL_MS) return;
  lastNtAt[site] = now;
  loadNt((nt) => {
    if (!nt) { say('нет настройки ntfy — уведомление не отправлено'); return; }
    fetch('https://ntfy.sh/' + encodeURIComponent(nt.topic), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      /* текст уведомления — в теле JSON: в HTTP-заголовках кириллица запрещена */
      body: JSON.stringify({ title: NT_TITLE, message: text, priority: 4, tags: ['warning'] }),
    }).then((r) => {
      if (r.ok) say('ntfy: уведомление отправлено');
      else say('ntfy: не отправлено — ответ ' + r.status + ' (проверьте, что топик подписан в приложении)');
    }).catch((e) => say('ntfy: не отправлено — ' + (e && e.message || e) + ' (сеть до ntfy.sh не проходит?)'));
  });
}

function pad(x) { x = Number(x); return (x < 10 ? '0' : '') + x; }

/* цена для foghub из тарифа fogplay: округление до целого (37,5 → 38) */
function fhPrice(tariff) {
  const t = Number(tariff);
  if (!isFinite(t) || t <= 0) return 0;
  return Math.round(t * FH_FACTOR);
}

function mskParts(d) {
  const s = new Intl.DateTimeFormat('en-GB', { timeZone: MSK, hour: '2-digit', minute: '2-digit', hour12: false }).format(d);
  const p = s.split(':').map(Number);
  return { mins: p[0] * 60 + p[1], clock: pad(p[0]) + ':' + pad(p[1]) };
}
function mskNow() { return mskParts(new Date()); }

/* сколько минут от текущей Москвы до HH:MM (нынешняя минута в расписание не берётся:
   её обрабатывает просрочка при срабатывании будильника) */
function aheadMin(hhmm, nowMins) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm || ''));
  if (!m) return null;
  const at = (+m[1]) * 60 + (+m[2]);
  let d = at - nowMins;
  if (d <= 0) d += 1440;
  return { mins: d, at: at, label: pad(m[1]) + ':' + pad(m[2]) };
}

function say(text) {
  /* страница расширения может быть закрыта: без колбэка это вылетает в
     «Uncaught (in promise) Error: Could not establish connection» в логе ошибок Chrome */
  try { chrome.runtime.sendMessage({ t: 'evt', detail: { t: 'log', text: text, at: mskNow().clock, key: 'bg' } }, () => { void chrome.runtime.lastError; }); } catch (e) {}
}

function load(cb) {
  chrome.storage.local.get([PLANS_KEY, SETTINGS_KEY, STATE_KEY], (o) => cb(o[PLANS_KEY] || {}, o[SETTINGS_KEY] || {}, o[STATE_KEY] || {}));
}

function rows(plans) {
  const out = [];
  Object.keys(plans).forEach((name) => {
    (plans[name] || []).forEach((iv) => {
      if (!iv || (!iv.name && !iv.price)) return;
      out.push({ name: name, price: iv.price, tariffName: iv.name, start: iv.start, end: iv.end });
    });
  });
  return out;
}

/* ближайшее начало интервала: когда просыпаться и что применять */
function nextDue(plans, now) {
  const cur = mskParts(now);
  let best = null;
  rows(plans).forEach((r) => {
    const a = aheadMin(r.start, cur.mins);
    if (!a) return;
    if (!best || a.mins < best.mins) best = { mins: a.mins, label: a.label, row: r };
  });
  if (!best) return null;
  return { whenMs: now.getTime() + best.mins * 60000, at: best.label, inMin: best.mins, row: best.row };
}

function schedule(reason) {
  chrome.alarms.clear(ALARM, () => {
    load((plans) => {
      const n = nextDue(plans, new Date());
      if (!n) { say('расписание: ни одной строки с тарифом — будильник не поставлен'); lastSched = ''; return; }
      chrome.alarms.create(ALARM, { when: n.whenMs });
      /* строку в журнал пишем только когда расписание действительно изменилось,
         иначе каждое сохранение настроек добавляет дубль */
      const sig = n.at + '|' + n.row.name + '|' + (n.row.price || n.row.tariffName);
      if (sig !== lastSched) {
        lastSched = sig;
        say('расписание: следующее переключение ' + n.row.name + ' → ' + (n.row.price || n.row.tariffName) + ' в ' + n.at + ' (через ' + n.inMin + ' мин)');
      }
    });
  });
}

/* проверка доступности обоих кабинетов — один раз, непосредственно перед сменой */
function preflight(atClock, cb) {
  const rep = { mtsTab: null, fhTab: null, mtsOk: false, fhOk: false };
  let answered = 0;
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    say('проверка кабинетов перед сменой ' + atClock + ': fogplay — ' + (rep.mtsOk ? 'отвечает' : (rep.mtsTab ? 'вкладка есть, не отвечает' : 'вкладка не открыта')) + ', foghub — ' + (rep.fhOk ? 'отвечает' : (rep.fhTab ? 'вкладка есть, не отвечает' : 'вкладка не открыта')));
    cb(rep);
  };
  const oneDone = () => { answered++; if (answered >= 2) finish(); };
  const timer = setTimeout(finish, 20000);
  chrome.tabs.query({ url: SITE }, (t) => {
    rep.mtsTab = t && t[0];
    if (rep.mtsTab && rep.mtsTab.id !== undefined) {
      chrome.tabs.sendMessage(rep.mtsTab.id, { t: 'cmd', cmd: 'ping', __seq: 'pre' + Date.now() }, (r) => {
        rep.mtsOk = !chrome.runtime.lastError && !!r && !!r.ok;
        oneDone();
      });
    } else oneDone();
  });
  chrome.tabs.query({ url: FH_SITE }, (t) => {
    rep.fhTab = t && t[0];
    if (rep.fhTab && rep.fhTab.id !== undefined) {
      chrome.tabs.sendMessage(rep.fhTab.id, { t: 'cmd', cmd: 'ping', __seq: 'prefh' + Date.now() }, (r) => {
        rep.fhOk = !chrome.runtime.lastError && !!r && !!r.ok;
        oneDone();
      });
    } else oneDone();
  });
}

function start(atClock, due) {
  chrome.storage.local.get([SETTINGS_KEY], (so) => {
  const runCfg = so[SETTINGS_KEY] || {};
  preflight(atClock, (rep) => startMts(atClock, due, runCfg, rep.mtsTab));
  });
}

function startMts(atClock, due, runCfg, tab) {
  if (!tab || tab.id === undefined) {
    if (Date.now() - lastWarn > 600000) { lastWarn = Date.now(); say('вкладка кабинета не открыта — переключение ' + atClock + ' пропущено'); }
    startFh(atClock, due, runCfg);   /* fogplay некуда отправить — foghub идёт сразу */
    return;
  }
  const ids = new Map(((due.state && due.state.computers) || []).map((c) => [String(c.name).toUpperCase(), c.id || '']));
  const items = [];
  due.rows.forEach((r) => {
    const key = String(r.name).toUpperCase();
    let item = items.find((i) => String(i.name).toUpperCase() === key);
    if (!item) { item = { name: r.name, id: ids.get(key) || '', intervals: [] }; items.push(item); }
    item.intervals.push({ name: r.tariffName, price: r.price, start: r.start, end: r.end });
  });
  chrome.tabs.sendMessage(tab.id, { t: 'cmd', cmd: 'run', plan: items, cfg: runCfg, __seq: Date.now() + '-bg' + Math.floor(Math.random() * 1e6) }, (res) => {
    if (chrome.runtime.lastError || !res || !res.ok) {
      if (Date.now() - lastWarn > 600000) { lastWarn = Date.now(); say('вкладка кабинета не отвечает (' + (tab.url || '') + ') — откройте «Компьютеры»'); }
      startFh(atClock, due, runCfg);
      return;
    }
    say('по расписанию ' + atClock + ': меняю тариф у ' + items.length + ' комп(ах) — ' + items.map((i) => i.name + '→' + (i.intervals[0].price || i.intervals[0].tariffName)).join(', ') + ' · foghub пойдёт после завершения');
    pendingFh = { atClock: atClock, due: due, runCfg: runCfg };
    chrome.alarms.create(FH_AFTER, { when: Date.now() + FH_AFTER_MS });
  });
}

function flushPendingFh(why) {
  if (!pendingFh) return;
  const p = pendingFh;
  pendingFh = null;
  try { chrome.alarms.clear(FH_AFTER); } catch (e) {}
  say('foghub: старт после fogplay (' + (why || 'готово') + ')');
  startFh(p.atClock, p.due, p.runCfg);
}

/* foghub: та же граница, но цена = тариф с поправкой сервиса.
   Только одно поле формы, только кнопка «Сохранить» — делает foghub.js */
function startFh(atClock, due, runCfg) {
  chrome.tabs.query({ url: FH_SITE }, (tabs) => {
    const tab = tabs && tabs[0];
    if (!tab || tab.id === undefined) { say('foghub: вкладка cabinets не открыта — цена FH на ' + atClock + ' не обновлена'); return; }
    const items = [];
    due.rows.forEach((r) => {
      const price = fhPrice(r.price);
      if (!price) return;
      if (r.price < TARIFF_MIN) { say('foghub: ' + r.name + ' — тариф ' + r.price + ' ниже минимума платформы ' + TARIFF_MIN + ', пропущено'); return; }
      const key = String(r.name).toUpperCase();
      let item = items.find((i) => String(i.name).toUpperCase() === key);
      if (!item) { item = { name: r.name, price: price }; items.push(item); }
      else item.price = price;
    });
    if (!items.length) { say('foghub: менять нечего — ни одна строка не даёт цены'); return; }
    chrome.tabs.sendMessage(tab.id, { t: 'cmd', cmd: 'run', plan: items, cfg: runCfg || {}, __seq: Date.now() + '-fdbg' + Math.floor(Math.random() * 1e6) }, (res) => {
      if (chrome.runtime.lastError || !res || !res.ok) { say('foghub: вкладка не отвечает (' + (tab.url || '') + ') — откройте «Компьютеры» foghub'); return; }
      say('foghub ' + atClock + ': цена FH у ' + items.length + ' комп(ах) — ' + items.map((i) => i.name + '→' + i.price).join(', '));
    });
  });
}

/* что нужно применить сейчас: границы, которые либо пришлись на текущую минуту,
   либо опоздали (не больше суток назад). Для опоздавших — правило часа:
   если у этого же компьютера следующая смена не позже чем через 60 мин,
   позднюю пропускаем (менять дважды за час бессмысленно) и ждём ближайшую. */
function dueNow(plans, now) {
  const cur = mskParts(now);
  const byComp = new Map();

  rows(plans).forEach((r) => {
    const m = /^(\d{1,2}):(\d{2})$/.exec(String(r.start || ''));
    if (!m) return;
    const at = (+m[1]) * 60 + (+m[2]);
    const lateMin = (cur.mins - at + 1440) % 1440;   /* сколько минут назад была эта граница */
    if (lateMin > LOOKBACK_MIN) return;

    const key = String(r.name).toUpperCase();
    const comp = byComp.get(key) || { name: r.name, late: null, next: null };
    if (!comp.late || lateMin < comp.late.lateMin) comp.late = { row: r, lateMin: lateMin };

    const a = aheadMin(r.start, cur.mins);           /* ближайшая будущая граница этого компа */
    if (a && a.mins > 0 && (!comp.next || a.mins < comp.next.mins)) comp.next = a;
    byComp.set(key, comp);
  });

  const apply = [];
  const skipped = [];
  byComp.forEach((c) => {
    if (!c.late) return;
    if (c.late.lateMin === 0) { apply.push(c.late.row); return; }   /* ровно сейчас — применяем всегда */
    if (c.next && c.next.mins <= SKIP_AHEAD_MIN) {
      skipped.push({ name: c.name, row: c.late.row, inMin: c.next.mins, at: c.next.label });
      return;
    }
    apply.push(c.late.row);
  });
  return { apply: apply, skipped: skipped };
}

function catchUp(tag) {
  const now = new Date();
  load((plans, settings, state) => {
    const d = dueNow(plans, now);
    reportSkipped(d.skipped);
    if (d.apply.length) { say('догон после ' + tag + ': ' + d.apply.map((r) => r.name + '→' + (r.price || r.tariffName)).join(', ')); start(mskParts(now).clock, { rows: d.apply, state: state }); }
  });
}

function reportSkipped(skipped) {
  if (!skipped || !skipped.length) return;
  say('поздняя смена пропущена (до следующей меньше ' + SKIP_AHEAD_MIN + ' мин): ' +
    skipped.map((s) => s.name + ' → ' + (s.row.price || s.row.tariffName) + ', ждём ' + s.at + ' через ' + s.inMin + ' мин').join('; '));
}

chrome.action.onClicked.addListener(() => { chrome.runtime.openOptionsPage(); });
chrome.runtime.onInstalled.addListener(() => { catchUp('установка расширения'); schedule('установка расширения'); });
chrome.runtime.onStartup.addListener(() => { catchUp('запуск Chrome'); schedule('запуск Chrome'); });
chrome.alarms.onAlarm.addListener((a) => {
  if (!a) return;
  if (a.name === FH_AFTER) { flushPendingFh('страховочный таймер'); return; }
  if (a.name !== ALARM) return;
  const now = new Date();
  load((plans, settings, state) => {
    const due = dueNow(plans, now);
    if (due.apply.length) start(mskParts(now).clock, { rows: due.apply, state: state });
    schedule('после срабатывания');
  });
});
chrome.storage.onChanged.addListener((ch, area) => {
  if (area !== 'local') return;
  if (ch[PLANS_KEY] || ch[SETTINGS_KEY]) schedule('план или настройки изменены');
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg && msg.t === 'evt' && msg.detail && msg.detail.t === 'done') { flushPendingFh('fogplay отчитался'); }
  if (msg && msg.t === 'evt' && msg.detail && msg.detail.t === 'stalled') {
    const site = msg.detail.site === 'fh' ? 'foghub' : 'fogplay';
    say('⨯ ' + site + ': вкладка перестала отвечать во время прогона');
    notifySite(msg.detail.site === 'fh' ? 'fh' : 'mts', '⨯ ' + site + ': вкладка перестала отвечать во время прогона. Откройте вкладку кабинета и проверьте страницу.');
    return;
  }
  if (msg && msg.t === 'evt' && msg.detail && (msg.detail.t === 'authLost' || msg.detail.t === 'authRestored')) {
    const d = msg.detail;
    const site = d.site === 'fh' ? 'foghub' : 'fogplay';
    if (d.t === 'authLost') {
      say('НЕТ ВХОДА в ' + site + ': переключение не выполнено' + (d.total ? (' (остановлено на компе ' + (d.index + 1) + ' из ' + d.total + ')') : ''));
      notifySite(d.site === 'fh' ? 'fh' : 'mts', '⨯ ' + site + ': нет входа в кабинет — смена тарифов не выполнена. Войдите заново, догон будет автоматически в течение 10 минут.');
    } else {
      say(site + ': вход восстановлен — продолжаю прерванный прогон');
      notifySite(d.site === 'fh' ? 'fh' : 'mts', '✓ ' + site + ': вход восстановлен, догон прерванной смены продолжается.');
    }
    return;
  }
  if (!msg || msg.t !== 'sched') return;
  load((plans) => {
    const n = nextDue(plans, new Date());
    sendResponse({ next: n ? { name: n.row.name, at: n.at, inMin: n.inMin } : null, clock: mskNow().clock });
  });
  return true;
});
