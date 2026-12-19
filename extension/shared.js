/* Общие константы и расчёт цены для foghub.
   Подключается фоновым скриптом (importScripts) и страницей расширения (<script> в options.html).
   Единственный источник формулы: цена FH = округление(тариф × FH_FACTOR).
   Не менять в двух местах — именно расхождение копий привело к тому, что
   один путь запуска исключал компы с тарифом ниже минимума, а другой — только логировал. */

const FH_FACTOR = 1.25;        /* поправка сервиса foghub на цену */
const TARIFF_MIN = 28;         /* минимальный тариф платформы fogplay */
const SITE_MIN = 30;           /* коридор поля цены на foghub */
const SITE_MAX = 600;

/* цена для foghub из тарифа fogplay: округление до целого (37,5 → 38) */
function fhPrice(tariff) {
  const t = Number(tariff);
  if (!isFinite(t) || t <= 0) return 0;
  return Math.round(t * FH_FACTOR);
}