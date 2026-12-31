/* Фоновый планировщик.
   Строки плана задают, КОГДА у компьютера должен стоять тариф:
   в начало интервала (HH:MM по Москве) расширение применяет тариф этой строки.

   Будильник ставится ОДИН — ровно на ближайшее начало интервала.
   Никакого опроса раз в минуту нет: если тариф меняется дважды в сутки,
   worker проснётся дважды в сутки. План изменили — будильник переставляется.

   Состояние, которое должно пережить смерть MV3 service worker'а (его убивают
   через ~30 с простоя), хранится в chrome.storage.session и восстанавливается
   при каждом пробуждении worker'а. */

importScripts('shared.js');   /* FH_FACTOR, TARIFF_MIN, SITE_MIN/MAX, fhPrice — единственный источник */

const PLANS_KEY = 'fogplay_plans';
const SETTINGS_KEY = 'fogplay_settings';
const STATE_KEY = 'fogplay_state';
const NT_MIN_INTERVAL_MS = 10 * 60000;   /* не чаще одного сообщения на площадку в 10 мин */
const ALARM = 'fpt_due';
const FH_AFTER = 'fpt_fh_after';   /* страховка: если fogplay не сообщил о завершении */
const FH_AFTER_MS = 6 * 60000;
const WATCH = 'fpt_watch';         /* раз в минуту: живы ли вкладки во время прогона */
const STALL_MS = 90000;            /* вкладка молчит дольше — считаем, что перестала отвечать */
const UPDATE_ALARM = 'fpt_update'; /* сверка версии на диске: кнопка/задание обновляют папку,
                                      плагин подхватывает за одну проверку */
const UPDATE_PERIOD_MIN = 2;
const MSK = 'Europe/Moscow';
const SITE = ['https://fogplay.mts.ru/*', 'https://www.fogplay.mts.ru/*'];
const FH_SITE = ['https://foghub.ru/*', 'https://www.foghub.ru/*'];
const LOOKBACK_MIN = 24 * 60;  /* опоздавшую границу ищем за последние сутки */
const SKIP_AHEAD_MIN = 60;     /* до следующей смены осталось <= часа — позднюю не применяем, ждём ближайшую */

let lastWarn = 0;
let lastSched = '';
const lastNtAt = { mts: 0, fh: 0 };
let pendingFh = null;             /* прогон foghub, ожидающий окончания fogplay */

/* ── состояние, переживающее смерть service worker'а ── */
const BG_STATE_KEY = 'fpt_bg_state';
let bgState = { lastAlive: {}, watch: {}, lastCatchUp: 0 };
let bgStateLoaded = false;
function loadBgState(cb) {
  chrome.storage.session.get([BG_STATE_KEY], (o) => {
    if (!chrome.runtime.lastError && o && o[BG_STATE_KEY]) {
      const s = o[BG_STATE_KEY] || {};
      if (typeof s.lastWarn === 'number') lastWarn = s.lastWarn;
      if (typeof s.lastSched === 'string') lastSched = s.lastSched;
      if (s.lastNtAt) { lastNtAt.mts = s.lastNtAt.mts || 0; lastNtAt.fh = s.lastNtAt.fh || 0; }
      if (s.pendingFh) pendingFh = s.pendingFh;
      if (s.lastAlive) bgState.lastAlive = s.lastAlive;
      if (s.watch) bgState.watch = s.watch;
      if (typeof s.lastCatchUp === 'number') bgState.lastCatchUp = s.lastCatchUp;
      if (s.retry) bgState.retry = s.retry;
    }
    bgStateLoaded = true;
    if (cb) cb();
  });
}
function persistBg() {
  try {
    chrome.storage.session.set({
      [BG_STATE_KEY]: { lastWarn: lastWarn, lastSched: lastSched, lastNtAt: { mts: lastNtAt.mts, fh: lastNtAt.fh }, pendingFh: pendingFh, lastAlive: bgState.lastAlive, watch: bgState.watch, lastCatchUp: bgState.lastCatchUp, retry: bgState.retry },
    });
  } catch (e) {}
}
loadBgState();
/* распакованное расширение Chrome не обновляет сам: файлы плагина лежат локально
   (синхронизируются с GitHub), поэтому сверяем версию на диске с загруженной и
   перезагружаем расширение, когда на диске новее */
try { chrome.alarms.create(UPDATE_ALARM, { periodInMinutes: UPDATE_PERIOD_MIN }); } catch (e) {}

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
function notifySite(site, text, noTag, force) {
  const now = Date.now();
  /* force — сообщения о входе: не ждут антитред, иначе ложное уведомление,
     отправленное рядом, молча глотает настоящее */
  if (!force && now - (lastNtAt[site] || 0) < NT_MIN_INTERVAL_MS) { say('уведомление отложено антитредом (10 мин): ' + text); return; }
  lastNtAt[site] = now;
  persistBg();
  loadNt((nt) => {
    if (!nt) { say('нет настройки ntfy — уведомление не отправлено'); return; }
    const body = { title: NT_TITLE, message: text, priority: 4 };
    if (!noTag) body.tags = ['warning'];
    fetch('https://ntfy.sh/' + encodeURIComponent(nt.topic), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      /* текст уведомления — в теле JSON: в HTTP-заголовках кириллица запрещена */
      body: JSON.stringify(body),
      /* без таймаута запрос может висеть вечно и блокировать worker */
      signal: (typeof AbortSignal !== 'undefined' && AbortSignal.timeout) ? AbortSignal.timeout(10000) : undefined,
    }).then((r) => {
      if (r.ok) { say('ntfy: уведомление отправлено'); }
      else {
        /* метку сбрасываем: при недоступном ntfy уведомление должно повториться,
           а не исчезнуть на 10 минут */
        lastNtAt[site] = 0; persistBg();
        say('ntfy: не отправлено — ответ ' + r.status + ' (проверьте, что топик подписан в приложении)');
      }
    }).catch((e) => {
      lastNtAt[site] = 0; persistBg();
      say('ntfy: не отправлено — ' + (e && e.message || e) + ' (сеть до ntfy.sh не проходит?)');
    });
  });
}

function pad(x) { x = Number(x); return (x < 10 ? '0' : '') + x; }

/* fhPrice, FH_FACTOR, TARIFF_MIN — из shared.js (importScripts вверху файла) */

function mskParts(d) {
  const s = new Intl.DateTimeFormat('en-GB', { timeZone: MSK, hour: '2-digit', minute: '2-digit', hour12: false, hourCycle: 'h23' }).format(d);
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
  chrome.storage.local.get([PLANS_KEY, SETTINGS_KEY, STATE_KEY], (o) => {
    /* без этой проверки при сбое хранилища колбэк не вызывается вовсе —
       цепочка будильников рвалась до перезапуска Chrome */
    if (chrome.runtime.lastError) {
      say('хранилище не ответило: ' + chrome.runtime.lastError.message + ' — продолжаю с пустыми данными');
      cb({}, {}, {});
      return;
    }
    cb(o[PLANS_KEY] || {}, o[SETTINGS_KEY] || {}, o[STATE_KEY] || {});
  });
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
        persistBg();
        say('расписание: следующее переключение ' + n.row.name + ' → ' + (n.row.price || n.row.tariffName) + ' в ' + n.at + ' (через ' + n.inMin + ' мин)');
      }
    });
  });
}

/* реакция на «вкладка молчит»: сначала принудительная перезагрузка страницы ЛК
   и перепроверка через минуту; пуш — только если вкладка и после этого молчит */
function stallResponse(site) {
  const w = bgState.watch && bgState.watch[site];
  if (!w || !w.active) return;
  if (Date.now() - (w.lastStrikeAt || 0) < 45000) return;   /* дубли от двух источников гасим */
  w.lastStrikeAt = Date.now();
  w.strikes = (w.strikes || 0) + 1;
  const name = site === 'fh' ? 'foghub' : 'fogplay';
  if (w.strikes === 1) {
    say('⨯ ' + name + ': вкладка молчит ' + Math.round(STALL_MS / 1000) + ' с — перезагружаю страницу ЛК и перепроверяю через минуту');
    chrome.tabs.query({ url: site === 'fh' ? FH_SITE : SITE }, (tabs) => {
      try { if (tabs && tabs[0] && tabs[0].id !== undefined) chrome.tabs.reload(tabs[0].id); } catch (e) {}
    });
    persistBg();
    return;
  }
  w.notified = true;
  persistBg();
  say('⨯ ' + name + ': вкладка не ожила после принудительного обновления страницы — прогон, вероятно, стоит');
  notifySite(site, '⨯ ' + name + ': вкладка перестала отвечать и не ожила после принудительного обновления страницы. Открой вкладку руками и проверь страницу.');
}

/* в конце работы сообщаем, сколько осталось до следующей смены тарифов */
function announceNext() {
  load((plans) => {
    const n = nextDue(plans, new Date());
    if (n) say('до следующей смены тарифов: ' + n.row.name + ' → ' + (n.row.price || n.row.tariffName) + ' в ' + n.at + ' (через ' + n.inMin + ' мин)');
    else say('до следующей смены: в плане нет строк с тарифом');
  });
}

function verCmp(a, b) {
  const pa = String(a || '').split('.').map(Number), pb = String(b || '').split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d;
  }
  return 0;
}

/* автообновление: версия в manifest.json на диске новее загруженной — перезапуск
   расширения. Загрузка состояние и задачи прогона переживут (storage), а вкладки
   кабинетов сами подхватят новую версию (детект «сиротства» уже есть в исполнителях) */
function checkSelfUpdate() {
  fetch(chrome.runtime.getURL('manifest.json'))
    .then((r) => r.json())
    .then((m) => {
      const disk = String((m && m.version) || '');
      const loaded = chrome.runtime.getManifest().version;
      if (!disk || disk === loaded) return;
      if (verCmp(disk, loaded) < 0) { say('на диске версия ' + disk + ' старше загруженной ' + loaded + ' — пропускаю'); return; }
      const w = bgState.watch || {};
      const running = Object.keys(w).some((k) => w[k] && w[k].active);
      if (running) { say('найдена новая версия ' + disk + ' (загружена ' + loaded + ') — прогон идёт, обновлю на следующей проверке'); return; }
      say('новая версия на диске: ' + loaded + ' → ' + disk + ' — перезагружаю расширение');
      chrome.runtime.reload();
    })
    .catch(() => {});
}
function probeSite(url, cb) {
  const t = setTimeout(() => cb(false), 12000);
  say('запрос к сайту: ' + url + ' (проверка доступности перед сменой)');
  /* Любой HTTP-ответ (включая 403/401/500) означает, что сайт жив: «недоступен» —
     только ошибка сети (DNS, таймаут, сброс соединения). Иначе обычный 403
     давал ложный пуш «сайт недоступен» при живом сайте */
  fetch(url, { method: 'HEAD', cache: 'no-store' })
    .then((r) => { clearTimeout(t); cb(!!r); })
    .catch(() => { clearTimeout(t); cb(false); });
}

/* проверка доступности обоих кабинетов — один раз, непосредственно перед сменой */
function preflight(atClock, cb) {
  const rep = { mtsTab: null, fhTab: null, mtsOk: false, fhOk: false, mtsSite: null, fhSite: null, mtsAuth: '', fhAuth: '' };
  let answered = 0;
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    /* если вкладка не ответила — проверяем сам сайт: блокировка сайта и мёртвая
       вкладка выглядят одинаково, но лечатся по-разному */
    let probes = 2;
    const probeDone = () => {
      if (--probes > 0) return;
      const mtsState = rep.mtsOk ? (rep.mtsAuth === 'none' ? 'вкладка есть, но входа нет — войди заново' : 'отвечает')
        : (rep.mtsSite === false ? 'сайт недоступен с этого компьютера (блокировка сайта? ping может работать, а HTTPS — нет)'
        : (rep.mtsTab ? 'вкладка есть, не отвечает, но сайт доступен — обнови вкладку' : 'вкладка не открыта'));
      const fhState = rep.fhOk ? (rep.fhAuth === 'none' ? 'вкладка есть, но входа нет — войди заново' : 'отвечает')
        : (rep.fhSite === false ? 'сайт недоступен с этого компьютера'
        : (rep.fhTab ? 'вкладка есть, не отвечает, но сайт доступен — обнови вкладку' : 'вкладка не открыта'));
      say('проверка кабинетов перед сменой ' + atClock + ': fogplay — ' + mtsState + ', foghub — ' + fhState);
      if (rep.mtsSite === false) {
        notifySite('mts', '⨯ fogplay: сайт недоступен с этого компьютера («не удаётся получить доступ к сайту»). Это блокировка сайта или сети, не плагина. Открой сайт вручную; если не открывается — подожди 10–30 минут, блокировка снимается сама.');
      }
      if (rep.fhSite === false) {
        notifySite('fh', '⨯ foghub: сайт недоступен с этого компьютера. Открой вручную; если не открывается — подожди 10–30 минут.');
      }
      cb(rep);
    };
    probeSite('https://fogplay.mts.ru/', (a) => { rep.mtsSite = a; probeDone(); });
    probeSite('https://foghub.ru/', (a) => { rep.fhSite = a; probeDone(); });
  };
  const oneDone = () => { answered++; if (answered >= 2) finish(); };
  const timer = setTimeout(finish, 20000);
  chrome.tabs.query({ url: SITE }, (t) => {
    rep.mtsTab = t && t[0];
    if (rep.mtsTab && rep.mtsTab.id !== undefined) {
      chrome.tabs.sendMessage(rep.mtsTab.id, { t: 'cmd', cmd: 'ping', __seq: 'pre' + Date.now() }, (r) => {
        rep.mtsOk = !chrome.runtime.lastError && !!r && !!r.ok;
        rep.mtsAuth = r && r.auth ? String(r.auth) : '';
        oneDone();
      });
    } else oneDone();
  });
  chrome.tabs.query({ url: FH_SITE }, (t) => {
    rep.fhTab = t && t[0];
    if (rep.fhTab && rep.fhTab.id !== undefined) {
      chrome.tabs.sendMessage(rep.fhTab.id, { t: 'cmd', cmd: 'ping', __seq: 'prefh' + Date.now() }, (r) => {
        rep.fhOk = !chrome.runtime.lastError && !!r && !!r.ok;
        rep.fhAuth = r && r.auth ? String(r.auth) : '';
        oneDone();
      });
    } else oneDone();
  });
}

function start(atClock, due) {
  chrome.storage.local.get([SETTINGS_KEY], (so) => {
  const runCfg = so[SETTINGS_KEY] || {};
  preflight(atClock, (rep) => {
    /* оба сайта недоступны (блокировка/IP) — не теряем смену: автоповтор */
    if (rep.mtsSite === false && rep.fhSite === false) { scheduleRetry(atClock, due); return; }
    bgState.retry = null;
    persistBg();
    startMts(atClock, due, runCfg, rep.mtsTab);
  });
  });
}

/* автоповтор пропущенной смены, если в момент границы сайты не отвечали:
   до 4 попыток через 15 минут; счётчик привязан к подписи границы */
const RETRY_ALARM = 'fpt_retry';
const RETRY_MS = 15 * 60000;
const RETRY_MAX = 4;
function dueSig(due) {
  return (due && due.rows ? due.rows : []).map((r) => r.name + '>' + (r.price || r.tariffName) + '@' + r.start).sort().join('|');
}
function scheduleRetry(atClock, due) {
  const sig = atClock + '|' + dueSig(due);
  const r = bgState.retry && bgState.retry.sig === sig ? bgState.retry : { sig: sig, count: 0 };
  r.count++;
  bgState.retry = r;
  persistBg();
  if (r.count > RETRY_MAX) {
    say('повторы после недоступности сайтов исчерпаны (' + RETRY_MAX + ') — ждём следующей границы');
    return;
  }
  say('сайты недоступны — повтор пропущенной смены ' + atClock + ' через 15 мин (попытка ' + r.count + ' из ' + RETRY_MAX + ')');
  if (r.count === 1) notifySite('mts', '⨯ fogplay/foghub: сайты недоступны с этого компьютера. Смена ' + atClock + ' повторится автоматически: до ' + RETRY_MAX + ' попыток через 15 минут.');
  try { chrome.alarms.create(RETRY_ALARM, { when: Date.now() + RETRY_MS }); } catch (e) {}
}

function startMts(atClock, due, runCfg, tab) {
  if (!tab || tab.id === undefined) {
    if (Date.now() - lastWarn > 600000) { lastWarn = Date.now(); persistBg(); say('вкладка кабинета не открыта — переключение ' + atClock + ' пропущено'); }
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
      if (Date.now() - lastWarn > 600000) { lastWarn = Date.now(); persistBg(); say('вкладка кабинета не отвечает (' + (tab.url || '') + ') — откройте «Компьютеры»'); }
      startFh(atClock, due, runCfg);
      return;
    }
    say('по расписанию ' + atClock + ': команда запуска доставлена во вкладку — меняю тариф у ' + items.length + ' комп(ах) — ' + items.map((i) => i.name + '→' + (i.intervals[0].price || i.intervals[0].tariffName)).join(', ') + ' · foghub пойдёт после завершения');
    pendingFh = { atClock: atClock, due: due, runCfg: runCfg, runKey: '', at: Date.now() };
    persistBg();
    /* страховка не может быть короче самого прогона: 45 с на компьютер, но не меньше 6 мин */
    const guardMs = Math.max(FH_AFTER_MS, 45000 * Math.max(1, items.length));
    chrome.alarms.create(FH_AFTER, { when: Date.now() + guardMs });
    watchStart('mts');
  });
}

/* наблюдение за живостью вкладки во время прогона */
function watchStart(site) {
  bgState.watch = bgState.watch || {};
  bgState.watch[site] = { active: true, notified: false };
  /* отсчёт молчания начинаем от старта прогона: если ни одного сигнала жизни
     не пришло и за STALL_MS — это уже тревога, а не «ещё не начался» */
  bgState.lastAlive = bgState.lastAlive || {};
  bgState.lastAlive[site] = Date.now();
  persistBg();
  try { chrome.alarms.create(WATCH, { periodInMinutes: 1 }); } catch (e) {}
}
function watchStop(site) {
  bgState.watch = bgState.watch || {};
  if (bgState.watch[site]) { bgState.watch[site].active = false; }
  const anyActive = Object.keys(bgState.watch).some((k) => bgState.watch[k] && bgState.watch[k].active);
  if (!anyActive) { try { chrome.alarms.clear(WATCH); } catch (e) {} }
  persistBg();
}

function flushPendingFh(why) {
  if (!pendingFh) return;
  const p = pendingFh;
  pendingFh = null;
  persistBg();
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
    });
    if (!items.length) { say('foghub: менять нечего — ни одна строка не даёт цены'); return; }
    chrome.tabs.sendMessage(tab.id, { t: 'cmd', cmd: 'run', plan: items, cfg: runCfg || {}, __seq: Date.now() + '-fdbg' + Math.floor(Math.random() * 1e6) }, (res) => {
      if (chrome.runtime.lastError || !res || !res.ok) { say('foghub: вкладка не отвечает (' + (tab.url || '') + ') — откройте «Компьютеры» foghub'); return; }
      say('foghub ' + atClock + ': команда доставки — цена FH у ' + items.length + ' комп(ах) — ' + items.map((i) => i.name + '→' + i.price).join(', '));
      watchStart('fh');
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

/* onInstalled и onStartup срабатывают вместе при старте Chrome после обновления —
   без защиты получались двойной догон, двойной preflight и две отправки run */
function startupOnce(tag) {
  const go = () => {
    if (Date.now() - (bgState.lastCatchUp || 0) < 60000) return;
    bgState.lastCatchUp = Date.now();
    persistBg();
    catchUp(tag);
    schedule(tag);
    checkSelfUpdate();
  };
  if (bgStateLoaded) go(); else loadBgState(go);
}
chrome.runtime.onInstalled.addListener(() => startupOnce('установка расширения'));
chrome.runtime.onStartup.addListener(() => startupOnce('запуск Chrome'));
chrome.alarms.onAlarm.addListener((a) => {
  if (!a) return;
  if (a.name === UPDATE_ALARM) { checkSelfUpdate(); return; }
  if (a.name === RETRY_ALARM) {
    load((plans, settings, state) => {
      const d = dueNow(plans, new Date());
      if (!d.apply.length) { say('повтор: менять нечего — сбрасываю счётчик попыток'); bgState.retry = null; persistBg(); return; }
      say('повтор пропущенной смены после недоступности сайтов');
      start(mskParts(new Date()).clock, { rows: d.apply, state: state });
    });
    return;
  }
  if (a.name === FH_AFTER) { flushPendingFh('страховочный таймер'); return; }
  if (a.name === WATCH) {
    const w = bgState.watch || {};
    let anyActive = false;
    ['mts', 'fh'].forEach((site) => {
      const e = w[site];
      if (!e || !e.active) return;
      anyActive = true;
      const last = (bgState.lastAlive || {})[site] || 0;
      if (last && Date.now() - last > STALL_MS && !e.notified) stallResponse(site);
    });
    if (!anyActive) { try { chrome.alarms.clear(WATCH); } catch (e) {} }
    return;
  }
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
  if (!msg || msg.t !== 'evt' || !msg.detail) return;
  const d = msg.detail;
  /* сигнал жизни во время прогона: запоминаем время и ключ прогона (для сверки «готово») */
  if (d.t === 'alive' || d.t === 'fhAlive') {
    const site = d.t === 'fhAlive' ? 'fh' : 'mts';
    bgState.lastAlive = bgState.lastAlive || {};
    bgState.lastAlive[site] = Date.now();
    if (pendingFh && !pendingFh.runKey && d.key) { pendingFh.runKey = String(d.key); }
    const w = bgState.watch && bgState.watch[site];
    if (w && w.active) { w.notified = false; w.strikes = 0; w.lastStrikeAt = 0; }   /* вкладка ожила — счётчики тревоги сбрасываем */
    persistBg();
  }
  if (d.t === 'done') {
    watchStop('mts');
    /* «готово» принимаем только если оно от того же прогона, что ждёт foghub */
    if (pendingFh && pendingFh.runKey && d.key && String(d.key) !== pendingFh.runKey) return;
    flushPendingFh('fogplay отчитался');
    if (!pendingFh) announceNext();
    return;
  }
  if (d.t === 'fhDone') { watchStop('fh'); announceNext(); return; }
  if (d.t === 'stalled') {
    stallResponse(d.site === 'fh' ? 'fh' : 'mts');
    return;
  }
  if (d.t === 'authLost' || d.t === 'authRestored') {
    const key = d.site === 'fh' ? 'fh' : 'mts';
    const site = key === 'fh' ? 'foghub' : 'fogplay';
    if (d.t === 'authLost') {
      say('НЕТ ВХОДА в ' + site + ': переключение не выполнено' + (d.total ? (' (остановлено на компе ' + (d.index + 1) + ' из ' + d.total + ')') : ' (в простое)'));
      /* прогон на паузе: молчание вкладки — не тревога, иначе поверх настоящей
         причины прилетает ложный пуш «вкладка перестала отвечать» */
      watchStop(key);
      const text = d.total
        ? '⨯ ' + site + ': нет входа в кабинет — смена тарифов не выполнена (комп ' + (d.index + 1) + ' из ' + d.total + '). Войдите заново — догон автоматический в течение 10 минут.'
        : '⨯ ' + site + ': вход в кабинет потерян (в простое). Войдите заново — иначе следующая смена тарифов не выполнится.';
      notifySite(key, text, false, true);
    } else {
      say(site + ': вход восстановлен' + (d.idle ? ' (в простое)' : ' — продолжаю прерванный прогон'));
      if (!d.idle) watchStart(key);
      notifySite(key, d.idle ? '✓ ' + site + ': вход восстановлен.' : '✓ ' + site + ': вход восстановлен, догон прерванной смены продолжается.', true, true);
    }
    return;
  }
  if (msg.t !== 'sched') return;
  load((plans) => {
    const n = nextDue(plans, new Date());
    sendResponse({ next: n ? { name: n.row.name, at: n.at, inMin: n.inMin } : null, clock: mskNow().clock });
  });
  return true;
});
