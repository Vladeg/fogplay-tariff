/* Релиз-инструмент: упаковать расширение в подписанный CRX и написать update.xml
   для автообновления. Запуск из корня репозитория:  node pack.js [токен]
   Токен нужен только для приватного репозитория (подставляется в URL обновления). */
'use strict';
const fs = require('fs');
const cp = require('child_process');
const crypto = require('crypto');
const path = require('path');

const ROOT = __dirname;
const EXT = path.join(ROOT, 'extension');
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const KEY = path.join(ROOT, 'signing.pem');
const CRX = path.join(ROOT, 'fogplay-tariff.crx');
const REPO = 'Vladeg/fogplay-tariff';
const BRANCH = 'main';

function manifest() {
  return JSON.parse(fs.readFileSync(path.join(EXT, 'manifest.json'), 'utf8'));
}

/* ID расширения = первые 32 символов sha256 от публичного ключа (SPKI DER),
   каждая hex-цифра отображается в букву a..p — так же, как в Chromium */
function extId(m) {
  const der = Buffer.from(m.key, 'base64');
  return crypto.createHash('sha256').update(der).digest('hex').slice(0, 32)
    .split('').map((c) => String.fromCharCode(97 + parseInt(c, 16))).join('');
}

function pack() {
  const produced = path.join(ROOT, 'extension.crx');
  if (fs.existsSync(produced)) fs.unlinkSync(produced);
  cp.execSync('"' + CHROME + '" --pack-extension="' + EXT + '" --pack-extension-key="' + KEY + '"', { stdio: 'ignore' });
  if (!fs.existsSync(produced)) throw new Error('Chrome не создал extension.crx');
  fs.renameSync(produced, CRX);
  return fs.readFileSync(CRX);
}

/* самопроверка CRX3: магия, версия 3 и публичный ключ манифеста в заголовке.
   Хеш zip Chrome проверяет сам при установке — в заголовке его нет */
function verify(buf, m) {
  if (buf.toString('utf8', 0, 4) !== 'Cr24') throw new Error('CRX: нет магии Cr24');
  if (buf.readUInt32LE(4) !== 3) throw new Error('CRX: версия не 3');
  const hlen = buf.readUInt32LE(8);
  const header = buf.subarray(12, 12 + hlen);
  if (header.indexOf(Buffer.from(m.key, 'base64')) < 0) throw new Error('CRX: ключ манифеста не найден в заголовке');
}

function writeUpdateXml(m, token) {
  const url = 'https://' + (token ? token + '@' : '') + 'raw.githubusercontent.com/' + REPO + '/' + BRANCH + '/fogplay-tariff.crx';
  const xml = "<?xml version='1.0' encoding='UTF-8'?>\n" +
    "<gupdate xmlns='http://www.google.com/update2/response' protocol='2.0'>\n" +
    "  <app id='" + extId(m) + "'>\n" +
    "    <appupdate version='" + m.version + "'>\n" +
    "      <file url='" + url + "' filesize='" + fs.statSync(CRX).size + "'/>\n" +
    "    </appupdate>\n" +
    "  </app>\n" +
    "</gupdate>\n";
  fs.writeFileSync(path.join(ROOT, 'update.xml'), xml);
  return xml;
}

const m = manifest();
const buf = pack();
verify(buf, m);
const xml = writeUpdateXml(m, process.argv[2] || '');
console.log('OK: версия ' + m.version + ', id ' + extId(m) + ', crx ' + fs.statSync(CRX).size + ' байт');
console.log(xml);