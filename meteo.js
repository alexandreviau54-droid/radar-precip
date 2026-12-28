/* =====================================================================
   METEO - ce qu il fait ici, et les trois jours qui viennent

   Le radar dit ou tombe la pluie ; il ne dit pas s il fait moins quinze.
   Ce module comble le trou : conditions du moment au centre de la carte
   et prevision sur trois jours.

   Source : Open-Meteo, deja utilise pour les cartes de prevision. Libre,
   sans cle, un seul appel. Le modele servi est le HRDPS d Environnement
   Canada la ou il couvre -- demande explicitement, parce que le choix
   automatique rend autre chose (verifie le 2026-12-20).

   Les METAR, eux, restent la verite d aerodrome : une observation
   humaine ou automatique a un point precis. Ici c est un modele sur une
   maille. Les deux se lisent ensemble, ils ne se remplacent pas.
   ===================================================================== */
window.METEO = (function () {
  'use strict';

  var API = 'https://api.open-meteo.com/v1/forecast';
  var DELAI = 15000;

  /* Codes de temps de l Organisation meteorologique mondiale, en mots.
     Le ciel se dit comme on le dit a quelqu un, pas comme un bulletin. */
  var CODES = {
    0: 'ciel dégagé', 1: 'généralement dégagé', 2: 'partiellement nuageux',
    3: 'ciel couvert', 45: 'brouillard', 48: 'brouillard givrant',
    51: 'bruine faible', 53: 'bruine', 55: 'bruine forte',
    56: 'bruine verglaçante', 57: 'bruine verglaçante forte',
    61: 'pluie faible', 63: 'pluie', 65: 'pluie forte',
    66: 'pluie verglaçante', 67: 'pluie verglaçante forte',
    71: 'neige faible', 73: 'neige', 75: 'neige forte',
    77: 'grains de neige',
    80: 'averses faibles', 81: 'averses', 82: 'averses violentes',
    85: 'averses de neige', 86: 'fortes averses de neige',
    95: 'orage', 96: 'orage avec grêle', 99: 'orage avec forte grêle'
  };

  var JOURS = ['dimanche', 'lundi', 'mardi', 'mercredi', 'jeudi',
               'vendredi', 'samedi'];

  var cache = null, cacheLat = 0, cacheLon = 0, cacheAt = 0;

  function nb(x) { return typeof x === 'number' && !isNaN(x); }
  function mot(code) { return CODES[code] || 'conditions indéterminées'; }

  /* Un vent se dit par la direction d ou il vient. */
  var ROSE = ['nord', 'nord-est', 'est', 'sud-est', 'sud', 'sud-ouest',
              'ouest', 'nord-ouest'];
  function dirMot(d) {
    if (!nb(d)) return '';
    return ROSE[Math.round(((d % 360) + 360) % 360 / 45) % 8];
  }

  function arrondi1(x) {
    return (Math.round(x * 10) / 10).toFixed(1).replace('.', ',');
  }
  function temp(x) { return nb(x) ? Math.round(x) + ' °C' : '--'; }

  /* ------------------------------------------------------------------
     Chargement
     ------------------------------------------------------------------ */
  function charger(lat, lon) {
    /* Inutile de redemander pour trois kilometres de deplacement. */
    if (cache && Date.now() - cacheAt < 10 * 60 * 1000 &&
        Math.abs(lat - cacheLat) < 0.25 && Math.abs(lon - cacheLon) < 0.35) {
      return Promise.resolve(cache);
    }

    var p = 'latitude=' + lat.toFixed(3) + '&longitude=' + lon.toFixed(3) +
      '&current=temperature_2m,relative_humidity_2m,apparent_temperature,' +
      'precipitation,rain,snowfall,weather_code,cloud_cover,pressure_msl,' +
      'wind_speed_10m,wind_direction_10m,wind_gusts_10m' +
      '&daily=weather_code,temperature_2m_max,temperature_2m_min,' +
      'precipitation_sum,snowfall_sum,precipitation_probability_max,' +
      'wind_speed_10m_max,sunrise,sunset' +
      '&forecast_days=4&timezone=auto&wind_speed_unit=kmh';

    var ctl = (typeof AbortController === 'function') ? new AbortController() : null;
    var t = ctl ? setTimeout(function () { ctl.abort(); }, DELAI) : null;
    var opts = ctl ? { cache: 'no-store', signal: ctl.signal } : { cache: 'no-store' };

    return fetch(API + '?' + p, opts).then(function (r) {
      if (t) clearTimeout(t);
      if (!r.ok) throw new Error('Open-Meteo ' + r.status);
      return r.json();
    }, function (e) {
      if (t) clearTimeout(t);
      throw new Error(e && e.name === 'AbortError' ? 'délai dépassé' : 'réseau');
    }).then(function (j) {
      cache = j; cacheLat = lat; cacheLon = lon; cacheAt = Date.now();
      return j;
    });
  }

  /* ------------------------------------------------------------------
     Mise en page
     ------------------------------------------------------------------ */
  function fiche(j, lieu) {
    if (!j || !j.current) return '<div class="mo-vide">Météo indisponible.</div>';
    var c = j.current, d = j.daily || {};
    var h = '';

    h += '<div class="mo-h">' + (lieu || 'Au centre de la carte') + '</div>';

    h += '<div class="mo-now">' +
      '<div class="mo-t">' + (nb(c.temperature_2m) ? Math.round(c.temperature_2m) : '--') +
      '<span>°C</span></div>' +
      '<div class="mo-c">' + mot(c.weather_code) +
      (nb(c.apparent_temperature) &&
       Math.abs(c.apparent_temperature - c.temperature_2m) >= 2
        ? '<em>ressenti ' + Math.round(c.apparent_temperature) + ' °C</em>' : '') +
      '</div></div>';

    h += '<table class="mo-t2">';
    h += l('Humidité', nb(c.relative_humidity_2m) ? c.relative_humidity_2m + ' %' : null);
    h += l('Vent', nb(c.wind_speed_10m)
      ? Math.round(c.wind_speed_10m) + ' km/h du ' + dirMot(c.wind_direction_10m) +
        (nb(c.wind_gusts_10m) && c.wind_gusts_10m > c.wind_speed_10m + 8
          ? '  <i>rafales ' + Math.round(c.wind_gusts_10m) + '</i>' : '')
      : null);
    h += l('Précipitation', nb(c.precipitation)
      ? (c.precipitation > 0 ? arrondi1(c.precipitation) + ' mm dans la dernière heure'
                             : 'aucune')
      : null);
    if (nb(c.snowfall) && c.snowfall > 0) h += l('Neige', arrondi1(c.snowfall) + ' cm/h');
    h += l('Nuages', nb(c.cloud_cover) ? c.cloud_cover + ' %' : null);
    h += l('Pression', nb(c.pressure_msl) ? Math.round(c.pressure_msl) + ' hPa' : null);
    h += '</table>';

    if (d.time && d.time.length > 1) {
      h += '<div class="mo-sub">Trois prochains jours</div><div class="mo-j">';
      for (var i = 1; i < Math.min(4, d.time.length); i++) {
        var dt = new Date(d.time[i] + 'T12:00:00');
        var pr = d.precipitation_sum ? d.precipitation_sum[i] : null;
        var ne = d.snowfall_sum ? d.snowfall_sum[i] : null;
        var pb = d.precipitation_probability_max ? d.precipitation_probability_max[i] : null;
        h += '<div class="mo-jr">' +
          '<span class="mo-jn">' + JOURS[dt.getDay()] + '</span>' +
          '<span class="mo-jc">' + mot(d.weather_code[i]) + '</span>' +
          '<span class="mo-jt"><b>' + Math.round(d.temperature_2m_max[i]) + '</b>' +
          ' / ' + Math.round(d.temperature_2m_min[i]) + '</span>' +
          '<span class="mo-jp">' +
          (nb(ne) && ne > 0 ? arrondi1(ne) + ' cm'
            : (nb(pr) && pr > 0 ? arrondi1(pr) + ' mm' : '—')) +
          (nb(pb) && pb > 0 ? ' <i>' + pb + '%</i>' : '') +
          '</span></div>';
      }
      h += '</div>';
    }

    if (d.sunrise && d.sunset) {
      h += '<div class="mo-sol">Lever ' + heure(d.sunrise[0]) +
           '  ·  Coucher ' + heure(d.sunset[0]) + '</div>';
    }

    h += '<div class="mo-note">Modèle, pas observation : pour un point précis ' +
         'et officiel, lire le METAR de l’aérodrome le plus proche ' +
         '(bouton MET). Source : Open-Meteo.</div>';
    return h;
  }

  function l(t, v) {
    if (v === null || v === undefined || v === '') return '';
    return '<tr><td>' + t + '</td><td>' + v + '</td></tr>';
  }
  function heure(iso) {
    var d = new Date(iso);
    if (isNaN(d.getTime())) return '--';
    return ('0' + d.getHours()).slice(-2) + ' h ' + ('0' + d.getMinutes()).slice(-2);
  }

  return { charger: charger, fiche: fiche, mot: mot };
})();
