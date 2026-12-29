/* =====================================================================
   PRÉVISION - ce qui s'en vient
   Le radar ne montre que ce qui est déjà tombé. Ce module ajoute les
   heures à venir, sur la même carte et dans la même boucle.

   Source : Open-Meteo, qui sert le modèle HRDPS d'Environnement Canada
   (2,5 km) là où il couvre, et le meilleur modèle disponible ailleurs.
   Libre, sans clé, et assez rapide pour le téléphone : UN seul appel
   ramène toutes les heures de toute la zone.

   Pourquoi pas les cartes de prévision de GeoMet, comme pour le radar :
   mesuré le 2026-12-20 dans le navigateur, neuf tuiles HRDPS ont pris
   de 15 à 129 secondes et trois ont échoué. Injouable au téléphone.
   Ici, 221 points sur 13 heures arrivent en moins d'une seconde.
   ===================================================================== */
window.PREVISION = (function () {
  'use strict';

  var API    = 'https://api.open-meteo.com/v1/forecast';
  var NLAT   = 13;      /* points nord-sud */
  var NLON   = 17;      /* points est-ouest */
  var HEURES = 13;      /* heures demandées, la 1re étant l'heure courante */
  var FIN    = 16;      /* facteur d'affinage avant coloration (6 faisait
                           des marches visibles en dézoomant, 2026-12-29) */

  /* Palette officielle d'Environnement Canada, la même que le radar, pour
     que l'oeil lise la prévision sur la même échelle que l'observation. */
  var COULEURS = ['#98cbfe', '#0098fe', '#00fe66', '#00cb00', '#009800',
                  '#006600', '#fefe00', '#fecb00', '#fe9800', '#fe6600',
                  '#fe0000', '#fe0298', '#9833cb', '#660098'];
  var SEUILS_PLUIE = [0.1, 1, 2, 4, 8, 12, 16, 24, 32, 50, 64, 100, 125, 200];
  var SEUILS_NEIGE = [0.05, 0.2, 0.3, 0.5, 0.75, 1, 1.5, 2, 3, 4, 5, 7.5, 10, 20];

  /* Zone couverte par le HRDPS continental (large, volontairement). */
  function dansHrdps(lat, lon) {
    return lat > 25 && lat < 72 && lon > -155 && lon < -38;
  }

  function rang(valeur, seuils) {
    if (!(valeur > 0)) return -1;
    var r = -1;
    for (var i = 0; i < seuils.length; i++) if (valeur >= seuils[i]) r = i;
    return r;
  }

  /* Rang fractionnaire : position entre deux seuils, en échelle
     logarithmique (les seuils sont à peu près géométriques). Sous le
     premier seuil, de -1 (rien) à 0 : sert à estomper la lisière. */
  function rangFin(valeur, seuils) {
    if (!(valeur > 0)) return -1;
    var r = rang(valeur, seuils);
    if (r < 0) return -1 + valeur / seuils[0];
    if (r >= seuils.length - 1) return seuils.length - 1;
    var a = Math.log(seuils[r]), b = Math.log(seuils[r + 1]);
    return r + (Math.log(valeur) - a) / (b - a);
  }
  var PAL = COULEURS.map(function (hex) {
    return [parseInt(hex.substr(1, 2), 16), parseInt(hex.substr(3, 2), 16), parseInt(hex.substr(5, 2), 16)];
  });

  /* ------------------------------------------------------------------
     Chargement : un seul appel pour toute la grille et toutes les heures
     ------------------------------------------------------------------ */
  function charger(bornes) {
    var lat0 = bornes.getSouth(), lat1 = bornes.getNorth();
    var lon0 = bornes.getWest(),  lon1 = bornes.getEast();

    /* marge : on déborde de la vue pour survivre à un déplacement */
    var mLat = (lat1 - lat0) * 0.25, mLon = (lon1 - lon0) * 0.25;
    lat0 = Math.max(-85, lat0 - mLat); lat1 = Math.min(85, lat1 + mLat);
    lon0 = lon0 - mLon;               lon1 = lon1 + mLon;
    if (lon1 - lon0 > 60) { var c = (lon0 + lon1) / 2; lon0 = c - 30; lon1 = c + 30; }
    if (lat1 - lat0 > 40) { var d = (lat0 + lat1) / 2; lat0 = d - 20; lat1 = d + 20; }

    var lats = [], lons = [];
    for (var i = 0; i < NLAT; i++) {
      for (var j = 0; j < NLON; j++) {
        lats.push((lat0 + (lat1 - lat0) * i / (NLAT - 1)).toFixed(3));
        lons.push((lon0 + (lon1 - lon0) * j / (NLON - 1)).toFixed(3));
      }
    }

    var centreLat = (lat0 + lat1) / 2, centreLon = (lon0 + lon1) / 2;
    var hrdps = dansHrdps(centreLat, centreLon);

    function requete(avecModele) {
      var p = 'latitude=' + lats.join(',') + '&longitude=' + lons.join(',') +
              '&hourly=rain,snowfall&forecast_hours=' + HEURES + '&timezone=UTC';
      if (avecModele) p += '&models=gem_hrdps_continental';
      var ctl = typeof AbortController === 'function' ? new AbortController() : null;
      var minuteur = ctl ? setTimeout(function () { ctl.abort(); }, 20000) : null;
      var opts = ctl ? { cache: 'no-store', signal: ctl.signal } : { cache: 'no-store' };
      return fetch(API + '?' + p, opts).then(function (r) {
        if (minuteur) clearTimeout(minuteur);
        if (!r.ok) throw new Error('Open-Meteo ' + r.status);
        return r.json();
      }, function (e) { if (minuteur) clearTimeout(minuteur); throw e; });
    }

    return requete(hrdps)
      .catch(function (e) {
        /* un point hors du domaine HRDPS fait refuser toute la grille
           (400 « No data is available for this location », vu le 2026-12-29
           en dezoomant sur l Atlantique) : on reprend sans le modele */
        if (!hrdps) throw e;
        hrdps = false;
        return requete(false);
      })
      .then(function (j) {
        var d = assembler(j, lat0, lat1, lon0, lon1, hrdps ? 'HRDPS' : 'Open-Meteo');
        /* hors couverture, le modèle renvoie du vide : on reprend sans lui */
        if (hrdps && !d.aDesValeurs) {
          return requete(false).then(function (k) {
            return assembler(k, lat0, lat1, lon0, lon1, 'Open-Meteo');
          });
        }
        return d;
      });
  }

  function assembler(j, lat0, lat1, lon0, lon1, modele) {
    var lieux = Array.isArray(j) ? j : [j];
    if (lieux.length !== NLAT * NLON) throw new Error('grille incomplète');

    var temps = lieux[0].hourly.time;
    var nh = temps.length;
    var pluie = [], neige = [], aDesValeurs = false;

    for (var h = 0; h < nh; h++) {
      var cp = new Float32Array(NLAT * NLON);
      var cn = new Float32Array(NLAT * NLON);
      for (var k = 0; k < lieux.length; k++) {
        var hp = lieux[k].hourly;
        var vp = hp.rain ? hp.rain[h] : null;
        var vn = hp.snowfall ? hp.snowfall[h] : null;
        cp[k] = (typeof vp === 'number') ? vp : 0;
        cn[k] = (typeof vn === 'number') ? vn : 0;
        if (cp[k] > 0 || cn[k] > 0) aDesValeurs = true;
      }
      pluie.push(cp); neige.push(cn);
    }

    return {
      lat0: lat0, lat1: lat1, lon0: lon0, lon1: lon1,
      nlat: NLAT, nlon: NLON, modele: modele, aDesValeurs: aDesValeurs,
      /* Open-Meteo rend l'heure en UTC sans suffixe : on le remet. */
      heures: temps.map(function (t) { return new Date(t + ':00Z'); }),
      pluie: pluie, neige: neige,
      images: {}
    };
  }

  /* ------------------------------------------------------------------
     Image d'une heure : on affine les VALEURS puis on colore.
     Affiner les couleurs donnerait des teintes qui n'existent pas dans
     l'échelle ; affiner les valeurs garde des paliers justes.
     ------------------------------------------------------------------ */
  function image(d, h) {
    if (d.images[h]) return d.images[h];

    var W = (d.nlon - 1) * FIN + 1;
    var H = (d.nlat - 1) * FIN + 1;
    var cv = document.createElement('canvas');
    cv.width = W; cv.height = H;
    var ctx = cv.getContext('2d');
    var img = ctx.createImageData(W, H);
    var px = img.data;
    var cp = d.pluie[h], cn = d.neige[h];

    for (var y = 0; y < H; y++) {
      var fy = y / FIN, iy = Math.min(d.nlat - 2, Math.floor(fy)), ty = fy - iy;
      for (var x = 0; x < W; x++) {
        var fx = x / FIN, ix = Math.min(d.nlon - 2, Math.floor(fx)), tx = fx - ix;
        var a = iy * d.nlon + ix, b = a + 1, c = a + d.nlon, e = c + 1;

        var vp = bilin(cp[a], cp[b], cp[c], cp[e], tx, ty);
        var vn = bilin(cn[a], cn[b], cn[c], cn[e], tx, ty);

        var r = Math.max(rangFin(vp, SEUILS_PLUIE), rangFin(vn, SEUILS_NEIGE));
        /* ligne du bas de l'image = latitude du nord : on retourne */
        var o = ((H - 1 - y) * W + x) * 4;
        if (r <= -0.5) { px[o + 3] = 0; continue; }
        if (r < 0) {
          /* lisière : la couleur la plus faible qui s'estompe vers le vide */
          px[o] = PAL[0][0]; px[o + 1] = PAL[0][1]; px[o + 2] = PAL[0][2];
          px[o + 3] = (230 * (r + 0.5) * 2) | 0;
          continue;
        }
        /* entre deux paliers la couleur glisse, comme pour le radar */
        var c = Math.min(12, r | 0), f = Math.min(1, r - c), c0 = PAL[c], c1 = PAL[c + 1];
        px[o]     = (c0[0] + (c1[0] - c0[0]) * f) | 0;
        px[o + 1] = (c0[1] + (c1[1] - c0[1]) * f) | 0;
        px[o + 2] = (c0[2] + (c1[2] - c0[2]) * f) | 0;
        px[o + 3] = 230;
      }
    }
    ctx.putImageData(img, 0, 0);
    d.images[h] = cv.toDataURL('image/png');
    return d.images[h];
  }

  function bilin(v00, v10, v01, v11, tx, ty) {
    return (v00 * (1 - tx) + v10 * tx) * (1 - ty) + (v01 * (1 - tx) + v11 * tx) * ty;
  }

  function bornes(d) {
    return [[d.lat0, d.lon0], [d.lat1, d.lon1]];
  }

  return { charger: charger, image: image, bornes: bornes,
           COULEURS: COULEURS, SEUILS_PLUIE: SEUILS_PLUIE, SEUILS_NEIGE: SEUILS_NEIGE };
})();
