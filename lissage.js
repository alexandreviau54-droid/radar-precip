/* =====================================================================
   LISSAGE - le radar canadien dessiné sans blocs
   Les tuiles de GeoMet sont des cellules de 1 km peintes en couleurs à
   paliers : agrandies sur un téléphone, elles font des marches d escalier.
   Ici, chaque tuile est redessinée par la page elle-même :

     1. on demande à GeoMet l image à sa résolution NATIVE (1 px = 1 km),
        avec une marge autour pour que les bords se raccordent ;
     2. on lit chaque pixel et on retrouve son PALIER (0 à 13) dans la
        palette officielle, pluie et neige ensemble ;
     3. on interpole les PALIERS (bicubique, Catmull-Rom) à la résolution
        de l écran, Retina compris, puis on colore : entre deux paliers la
        couleur glisse de l un à l autre, comme dans le dégradé continu
        de GeoMet, et la lisière s estompe vers le vide.

   Interpoler les paliers avant de colorer donne des contours ronds et des
   teintes qui restent sur l échelle de la légende. C est le même principe
   que la prévision (prevision.js), avec un dégradé au lieu de marches.

   GeoMet autorise la lecture des pixels (Access-Control-Allow-Origin: *,
   vérifié le 2026-12-29). Si un navigateur refuse quand même, la page
   retombe sur les tuiles brutes : rien ne casse, c est juste moins beau.
   ===================================================================== */
window.LISSAGE = (function () {
  'use strict';

  var EC_URL = 'https://geo.weather.gc.ca/geomet';
  var MARGE  = 3;        /* cellules de marge autour de la tuile (bicubique) */
  var N_MIN  = 8;        /* cellules par tuile au minimum */
  var N_MAX  = 256;      /* au-delà, l écran ne montre plus le détail */
  var DELAI  = 20000;    /* ms avant d abandonner une image */
  var CACHE_MAX = 420;   /* tuiles décodées gardées en mémoire (quelques Mo) */
  var ALPHA  = 255;
  var BORD   = -0.55;    /* palier interpolé sous lequel il n y a rien */

  var COULEURS = ['#98cbfe', '#0098fe', '#00fe66', '#00cb00', '#009800',
                  '#006600', '#fefe00', '#fecb00', '#fe9800', '#fe6600',
                  '#fe0000', '#fe0298', '#9833cb', '#660098'];
  var PAL = COULEURS.map(function (h) {
    return [parseInt(h.substr(1, 2), 16), parseInt(h.substr(3, 2), 16), parseInt(h.substr(5, 2), 16)];
  });

  var panne = false;           /* vrai si la lecture des pixels est refusée */
  var surPanne = null;
  /* Plafonné à 2 : au-delà, l oeil ne voit plus la différence sur un
     dégradé, et le dessin coûte 2,25 fois plus (mesuré : 42 ms par tuile
     à 3, sur un portable, le 2026-12-29). */
  var dpr = Math.max(1, Math.min(2, Math.round((window.devicePixelRatio || 1) * 2) / 2));

  /* ------------------------------------------------------------------
     Cache des paliers décodés : clé = image + tuile
     ------------------------------------------------------------------ */
  var cache = {}, cacheCles = [];
  function cacheLire(k) { return cache[k] || null; }
  function cacheEcrire(k, v) {
    if (!cache[k]) {
      cacheCles.push(k);
      if (cacheCles.length > CACHE_MAX) {
        var vieux = cacheCles.splice(0, 60);
        vieux.forEach(function (c) { delete cache[c]; });
      }
    }
    cache[k] = v;
  }
  function viderCache() { cache = {}; cacheCles = []; }

  /* ------------------------------------------------------------------
     Couleur -> palier. Les tuiles ne portent que les couleurs de la
     palette (vérifié), mais on prend la plus proche par prudence.
     ------------------------------------------------------------------ */
  var memoCouleur = {};
  function palier(r, g, b) {
    var k = (r << 16) | (g << 8) | b;
    var m = memoCouleur[k];
    if (m !== undefined) return m;
    var best = -1, bd = Infinity;
    for (var i = 0; i < PAL.length; i++) {
      var dr = r - PAL[i][0], dg = g - PAL[i][1], db = b - PAL[i][2];
      var d = dr * dr + dg * dg + db * db;
      if (d < bd) { bd = d; best = i; }
    }
    if (bd > 60 * 60) best = -1;      /* couleur étrangère : pas de précipitation */
    memoCouleur[k] = best;
    return best;
  }

  /* ------------------------------------------------------------------
     Chargement d une image WMS lisible par le canevas
     ------------------------------------------------------------------ */
  function chargerImage(url) {
    return new Promise(function (ok, ko) {
      var img = new Image();
      var fini = false;
      var t = setTimeout(function () {
        if (fini) return;
        fini = true; img.src = ''; ko(new Error('délai dépassé'));
      }, DELAI);
      img.crossOrigin = 'anonymous';
      img.onload = function () { if (fini) return; fini = true; clearTimeout(t); ok(img); };
      img.onerror = function () { if (fini) return; fini = true; clearTimeout(t); ko(new Error('image')); };
      img.src = url;
    });
  }

  function urlWms(layer, style, bbox, taille, iso) {
    return EC_URL + '?service=WMS&version=1.3.0&request=GetMap' +
      '&layers=' + layer + '&styles=' + style +
      '&crs=EPSG:3857&bbox=' + bbox.join(',') +
      '&width=' + taille + '&height=' + taille +
      '&format=image/png&transparent=true&TIME=' + encodeURIComponent(iso);
  }

  /* Lit les pixels d une image et rend le tableau des paliers. */
  function decoder(img, taille) {
    var cv = document.createElement('canvas');
    cv.width = taille; cv.height = taille;
    var ctx = cv.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(img, 0, 0, taille, taille);
    var px = ctx.getImageData(0, 0, taille, taille).data;   /* peut lever si tainted */
    var out = new Int8Array(taille * taille);
    for (var i = 0, o = 0; i < out.length; i++, o += 4) {
      out[i] = px[o + 3] < 100 ? -1 : palier(px[o], px[o + 1], px[o + 2]);
    }
    return out;
  }

  /* ------------------------------------------------------------------
     Interpolation bicubique des paliers, puis coloration
     ------------------------------------------------------------------ */
  function poidsCatmull(t) {
    /* poids des 4 voisins (-1, 0, 1, 2) pour une fraction t */
    var t2 = t * t, t3 = t2 * t;
    return [
      -0.5 * t3 + t2 - 0.5 * t,
      1.5 * t3 - 2.5 * t2 + 1,
      -1.5 * t3 + 2 * t2 + 0.5 * t,
      0.5 * t3 - 0.5 * t2
    ];
  }

  var stats = { tuiles: 0, ms: 0, reseau: 0 };
  function peindre(tile, paliers, S, N, OUT) {
    var t0 = performance.now();
    peindreBrut(tile, paliers, S, N, OUT);
    stats.tuiles++; stats.ms += performance.now() - t0;
  }
  /* Un adoucissement 3 x 3 (binomial, séparable) des paliers avant
     l interpolation : il arrondit les coins des cellules de 1 km sans
     déplacer les lisières. Sur une cellule isolée, le pic baisse d un
     quart de palier, ce que l échelle ne montre pas. */
  function adoucir(src, S) {
    var tmp = new Float32Array(S * S), out = new Float32Array(S * S);
    var x, y, i;
    for (y = 0; y < S; y++) {
      var r = y * S;
      tmp[r] = src[r]; tmp[r + S - 1] = src[r + S - 1];
      for (x = 1; x < S - 1; x++) {
        i = r + x;
        tmp[i] = (src[i - 1] + 2 * src[i] + src[i + 1]) * 0.25;
      }
    }
    for (x = 0; x < S; x++) {
      out[x] = tmp[x]; out[(S - 1) * S + x] = tmp[(S - 1) * S + x];
      for (y = 1; y < S - 1; y++) {
        i = y * S + x;
        out[i] = (tmp[i - S] + 2 * tmp[i] + tmp[i + S]) * 0.25;
      }
    }
    return out;
  }

  function peindreBrut(tile, brut, S, N, OUT) {
    var paliers = adoucir(brut, S);
    var ctx = tile.getContext('2d');
    var img = ctx.createImageData(OUT, OUT);
    var px = img.data;
    var ech = N / OUT;

    /* indices et poids précalculés par colonne */
    var ix = new Int32Array(OUT), wx = new Float32Array(OUT * 4);
    var iy = new Int32Array(OUT), wy = new Float32Array(OUT * 4);
    for (var o = 0; o < OUT; o++) {
      var s = MARGE + (o + 0.5) * ech - 0.5;
      var f = Math.floor(s), t = s - f;
      var w = poidsCatmull(t);
      ix[o] = f - 1; iy[o] = f - 1;
      wx[o * 4] = w[0]; wx[o * 4 + 1] = w[1]; wx[o * 4 + 2] = w[2]; wx[o * 4 + 3] = w[3];
      wy[o * 4] = w[0]; wy[o * 4 + 1] = w[1]; wy[o * 4 + 2] = w[2]; wy[o * 4 + 3] = w[3];
    }

    var p = 0;
    for (var y = 0; y < OUT; y++) {
      var y0 = iy[y], ya = wy[y * 4], yb = wy[y * 4 + 1], yc = wy[y * 4 + 2], yd = wy[y * 4 + 3];
      var r0 = y0 * S, r1 = r0 + S, r2 = r1 + S, r3 = r2 + S;
      for (var x = 0; x < OUT; x++, p += 4) {
        var x0 = ix[x], x4 = x * 4;
        var xa = wx[x4], xb = wx[x4 + 1], xc = wx[x4 + 2], xd = wx[x4 + 3];
        var v =
          ya * (xa * paliers[r0 + x0] + xb * paliers[r0 + x0 + 1] + xc * paliers[r0 + x0 + 2] + xd * paliers[r0 + x0 + 3]) +
          yb * (xa * paliers[r1 + x0] + xb * paliers[r1 + x0 + 1] + xc * paliers[r1 + x0 + 2] + xd * paliers[r1 + x0 + 3]) +
          yc * (xa * paliers[r2 + x0] + xb * paliers[r2 + x0 + 1] + xc * paliers[r2 + x0 + 2] + xd * paliers[r2 + x0 + 3]) +
          yd * (xa * paliers[r3 + x0] + xb * paliers[r3 + x0 + 1] + xc * paliers[r3 + x0 + 2] + xd * paliers[r3 + x0 + 3]);
        if (v <= BORD) continue;                /* alpha reste à 0 */
        if (v < 0) {
          /* lisière : la couleur la plus faible, qui s estompe vers le vide */
          px[p] = PAL[0][0]; px[p + 1] = PAL[0][1]; px[p + 2] = PAL[0][2];
          px[p + 3] = (ALPHA * (v - BORD) / -BORD) | 0;
          continue;
        }
        if (v >= 13) { px[p] = PAL[13][0]; px[p + 1] = PAL[13][1]; px[p + 2] = PAL[13][2]; px[p + 3] = ALPHA; continue; }
        /* entre deux paliers, la couleur glisse de l un à l autre : c est le
           dégradé continu de GeoMet (style 14colors), sans ses blocs */
        var c = v | 0, f = v - c, c0 = PAL[c], c1 = PAL[c + 1];
        px[p]     = (c0[0] + (c1[0] - c0[0]) * f) | 0;
        px[p + 1] = (c0[1] + (c1[1] - c0[1]) * f) | 0;
        px[p + 2] = (c0[2] + (c1[2] - c0[2]) * f) | 0;
        px[p + 3] = ALPHA;
      }
    }
    ctx.putImageData(img, 0, 0);
  }

  /* ------------------------------------------------------------------
     La couche Leaflet
     ------------------------------------------------------------------ */
  var Couche = L.GridLayer.extend({
    initialize: function (iso, options) {
      this._iso = iso;
      L.setOptions(this, options);
    },

    createTile: function (coords, done) {
      var tile = document.createElement('canvas');
      var size = this.getTileSize();
      var OUT = Math.round(size.x * dpr);
      tile.width = OUT; tile.height = OUT;
      tile.style.width = size.x + 'px'; tile.style.height = size.y + 'px';
      this._dessiner(coords, tile, OUT, done);
      return tile;
    },

    _dessiner: function (coords, tile, OUT, done) {
      var self = this;
      var b = this._tileCoordsToBounds(coords);
      var nw = L.CRS.EPSG3857.project(b.getNorthWest());
      var se = L.CRS.EPSG3857.project(b.getSouthEast());
      var W = se.x - nw.x;
      var latC = (b.getNorth() + b.getSouth()) / 2;
      /* nombre de cellules de 1 km (au sol) que couvre la tuile */
      var N = Math.round(W * Math.cos(latC * Math.PI / 180) / 1000);
      N = Math.max(N_MIN, Math.min(N_MAX, N));
      var S = N + 2 * MARGE;
      var cell = W / N;
      var bbox = [nw.x - MARGE * cell, se.y - MARGE * cell, se.x + MARGE * cell, nw.y + MARGE * cell];
      var cle = this._iso + '/' + coords.z + '/' + coords.x + '/' + coords.y;

      var prete = cacheLire(cle);
      if (prete) {
        peindre(tile, prete, S, N, OUT);
        setTimeout(function () { done(null, tile); }, 0);
        return;
      }

      var uR = urlWms('RADAR_1KM_RRAI', 'Radar-Rain_Dis-14colors', bbox, S, this._iso);
      var uS = urlWms('RADAR_1KM_RSNO', 'Radar-Snow_Dis-14colors', bbox, S, this._iso);
      var attrape = function (e) { return { erreur: e }; };

      Promise.all([chargerImage(uR).catch(attrape), chargerImage(uS).catch(attrape)])
        .then(function (res) {
          if (!self._map) { done(null, tile); return; }
          var imgs = res.filter(function (r) { return !(r && r.erreur); });
          if (!imgs.length) { done(new Error('radar injoignable'), tile); return; }
          var paliers;
          try {
            paliers = decoder(imgs[0], S);
            if (imgs.length > 1) {
              var sn = decoder(imgs[1], S);
              for (var i = 0; i < paliers.length; i++) if (sn[i] > paliers[i]) paliers[i] = sn[i];
            }
          } catch (e) {
            /* lecture des pixels refusée : on dessine brut, et on le dit une fois */
            var ctx = tile.getContext('2d');
            ctx.imageSmoothingEnabled = true;
            imgs.forEach(function (im) {
              var k = OUT / N, m = MARGE * k;
              ctx.drawImage(im, -m, -m, S * k, S * k);
            });
            done(null, tile);
            if (!panne) { panne = true; if (surPanne) surPanne(e); }
            return;
          }
          cacheEcrire(cle, paliers);
          stats.reseau++;
          peindre(tile, paliers, S, N, OUT);
          done(null, tile);
        });
    }
  });

  function couche(iso, options) {
    return new Couche(iso, L.extend({
      tileSize: 256,
      maxNativeZoom: 11,
      keepBuffer: 0,
      updateWhenIdle: true,
      updateWhenZooming: false,
      opacity: 0
    }, options || {}));
  }

  return {
    couche: couche,
    disponible: function () { return !panne && typeof Promise === 'function'; },
    surPanne: function (fn) { surPanne = fn; },
    viderCache: viderCache,
    stats: function () { return stats; },
    dpr: function () { return dpr; }
  };
})();
