/* =====================================================================
   LISSAGE - le radar canadien dessiné sans blocs, une image par trame
   Les tuiles de GeoMet sont des cellules de 1 km peintes en couleurs à
   paliers : agrandies sur un téléphone, elles font des marches d escalier.
   Ici, chaque trame est redessinée par la page elle-même :

     1. on demande à GeoMet UNE image (pluie) et UNE image (neige) pour
        toute la vue élargie, à la résolution native (1 px = 1 km) ou à
        celle de l écran si elle est plus grossière ;
     2. on lit chaque pixel et on retrouve son PALIER (0 à 13) dans la
        palette officielle, pluie et neige ensemble (le plus fort gagne) ;
     3. on adoucit, on interpole les PALIERS (bicubique, Catmull-Rom) à la
        résolution de l écran, Retina compris, puis on colore : entre deux
        paliers la couleur glisse de l un à l autre, comme dans le dégradé
        continu de GeoMet, et la lisière s estompe vers le vide.

   Pourquoi une image par trame et non des tuiles (2026-12-29, après-midi) :
   en tuiles, une trame coûtait 30 requêtes sur le cellulaire, une tuile
   qui échouait restait vide, et la boucle attendait à chaque image. Ici,
   une trame coûte deux requêtes, et l image vient d un bloc.

   GeoMet autorise la lecture des pixels (Access-Control-Allow-Origin: *,
   vérifié le 2026-12-29). Si un navigateur refuse quand même, la page
   retombe sur les tuiles brutes : rien ne casse, c est juste moins beau.
   ===================================================================== */
window.LISSAGE = (function () {
  'use strict';

  var EC_URL = 'https://geo.weather.gc.ca/geomet';
  var MARGE  = 3;        /* cellules de marge autour de l image (bicubique) */
  var DEBORD = 0.25;     /* la scène déborde de la vue de 25 % de chaque côté */
  var SRC_MAX = 1400;    /* pixels demandés au plus par côté */
  var OUT_MAX = 1.4e6;   /* pixels dessinés au plus par trame */
  var DELAI  = 20000;    /* ms avant d abandonner une image */
  var CACHE_MAX = 48;    /* trames décodées gardées en mémoire */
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
     dégradé, et le dessin coûte 2,25 fois plus (mesuré le 2026-12-29). */
  var dpr = Math.max(1, Math.min(2, Math.round((window.devicePixelRatio || 1) * 2) / 2));
  var stats = { trames: 0, ms: 0, reseau: 0, echecs: 0 };

  /* ------------------------------------------------------------------
     Cache : clé = image + géométrie de la scène
     ------------------------------------------------------------------ */
  var cache = {}, cacheCles = [];
  function cacheLire(k) { return cache[k] || null; }
  function cacheEcrire(k, v) {
    if (!cache[k]) {
      cacheCles.push(k);
      if (cacheCles.length > CACHE_MAX) {
        cacheCles.splice(0, 12).forEach(function (c) { delete cache[c]; });
      }
    }
    cache[k] = v;
  }
  function viderCache() { cache = {}; cacheCles = []; }

  /* ------------------------------------------------------------------
     Couleur -> palier. Les images ne portent que les couleurs de la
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
     Chargement d une image WMS lisible par le canevas, un nouvel essai
     en cas d échec (le cellulaire perd des requêtes)
     ------------------------------------------------------------------ */
  function chargerImage(url, essai) {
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
    }).catch(function (e) {
      stats.echecs++;
      if (essai) throw e;
      return new Promise(function (r) { setTimeout(r, 800); })
        .then(function () { return chargerImage(url, 1); });
    });
  }

  function urlWms(layer, style, bbox, w, h, iso) {
    return EC_URL + '?service=WMS&version=1.3.0&request=GetMap' +
      '&layers=' + layer + '&styles=' + style +
      '&crs=EPSG:3857&bbox=' + bbox.join(',') +
      '&width=' + w + '&height=' + h +
      '&format=image/png&transparent=true&TIME=' + encodeURIComponent(iso);
  }

  /* Lit les pixels d une image et rend le tableau des paliers. */
  function decoder(img, w, h) {
    var cv = document.createElement('canvas');
    cv.width = w; cv.height = h;
    var ctx = cv.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(img, 0, 0, w, h);
    var px = ctx.getImageData(0, 0, w, h).data;   /* peut lever si tainted */
    var out = new Int8Array(w * h);
    for (var i = 0, o = 0; i < out.length; i++, o += 4) {
      out[i] = px[o + 3] < 100 ? -1 : palier(px[o], px[o + 1], px[o + 2]);
    }
    return out;
  }

  /* ------------------------------------------------------------------
     Adoucissement 3 x 3 (binomial, séparable) des paliers avant
     l interpolation : il arrondit les coins des cellules de 1 km sans
     déplacer les lisières.
     ------------------------------------------------------------------ */
  function adoucir(src, W, H) {
    var tmp = new Float32Array(W * H), out = new Float32Array(W * H);
    var x, y, i, r;
    for (y = 0; y < H; y++) {
      r = y * W;
      tmp[r] = src[r]; tmp[r + W - 1] = src[r + W - 1];
      for (x = 1; x < W - 1; x++) {
        i = r + x;
        tmp[i] = (src[i - 1] + 2 * src[i] + src[i + 1]) * 0.25;
      }
    }
    for (x = 0; x < W; x++) {
      out[x] = tmp[x]; out[(H - 1) * W + x] = tmp[(H - 1) * W + x];
      for (y = 1; y < H - 1; y++) {
        i = y * W + x;
        out[i] = (tmp[i - W] + 2 * tmp[i] + tmp[i + W]) * 0.25;
      }
    }
    return out;
  }

  /* ------------------------------------------------------------------
     Interpolation bicubique des paliers, puis coloration
     ------------------------------------------------------------------ */
  function poidsCatmull(t) {
    var t2 = t * t, t3 = t2 * t;
    return [-0.5 * t3 + t2 - 0.5 * t, 1.5 * t3 - 2.5 * t2 + 1,
            -1.5 * t3 + 2 * t2 + 0.5 * t, 0.5 * t3 - 0.5 * t2];
  }
  function tableaux(OUT, N) {
    var ix = new Int32Array(OUT), wx = new Float32Array(OUT * 4);
    var ech = N / OUT;
    for (var o = 0; o < OUT; o++) {
      var s = MARGE + (o + 0.5) * ech - 0.5;
      var f = Math.floor(s), w = poidsCatmull(s - f);
      ix[o] = f - 1;
      wx[o * 4] = w[0]; wx[o * 4 + 1] = w[1]; wx[o * 4 + 2] = w[2]; wx[o * 4 + 3] = w[3];
    }
    return { i: ix, w: wx };
  }

  /* g : géométrie (SW, SH = taille source avec marges ; NW, NH = sans
     marges ; OW, OH = taille dessinée). Rend un canevas. */
  function peindre(brut, g) {
    var t0 = performance.now();
    var paliers = adoucir(brut, g.SW, g.SH);
    var cv = document.createElement('canvas');
    cv.width = g.OW; cv.height = g.OH;
    var ctx = cv.getContext('2d');
    var img = ctx.createImageData(g.OW, g.OH);
    var px = img.data;
    var X = tableaux(g.OW, g.NW), Y = tableaux(g.OH, g.NH);
    var S = g.SW, OW = g.OW, p = 0, x, y, x4;

    /* bicubique séparable : d abord chaque ligne source est rééchantillonnée
       en largeur (4 prises), puis chaque pixel de sortie mêle 4 lignes.
       Quatre fois moins de calcul que les 16 prises directes. */
    var lignes = new Float32Array(g.SH * OW);
    for (y = 0; y < g.SH; y++) {
      var rs = y * S, rl = y * OW;
      for (x = 0; x < OW; x++) {
        var sx = rs + X.i[x]; x4 = x * 4;
        lignes[rl + x] = X.w[x4] * paliers[sx] + X.w[x4 + 1] * paliers[sx + 1] +
                         X.w[x4 + 2] * paliers[sx + 2] + X.w[x4 + 3] * paliers[sx + 3];
      }
    }
    for (y = 0; y < g.OH; y++) {
      var y0 = Y.i[y], ya = Y.w[y * 4], yb = Y.w[y * 4 + 1], yc = Y.w[y * 4 + 2], yd = Y.w[y * 4 + 3];
      var l0 = y0 * OW, l1 = l0 + OW, l2 = l1 + OW, l3 = l2 + OW;
      for (x = 0; x < OW; x++, p += 4) {
        var v = ya * lignes[l0 + x] + yb * lignes[l1 + x] + yc * lignes[l2 + x] + yd * lignes[l3 + x];
        if (v <= BORD) continue;                /* alpha reste à 0 */
        if (v < 0) {
          px[p] = PAL[0][0]; px[p + 1] = PAL[0][1]; px[p + 2] = PAL[0][2];
          px[p + 3] = (ALPHA * (v - BORD) / -BORD) | 0;
          continue;
        }
        if (v >= 13) { px[p] = PAL[13][0]; px[p + 1] = PAL[13][1]; px[p + 2] = PAL[13][2]; px[p + 3] = ALPHA; continue; }
        var c = v | 0, f = v - c, c0 = PAL[c], c1 = PAL[c + 1];
        px[p]     = (c0[0] + (c1[0] - c0[0]) * f) | 0;
        px[p + 1] = (c0[1] + (c1[1] - c0[1]) * f) | 0;
        px[p + 2] = (c0[2] + (c1[2] - c0[2]) * f) | 0;
        px[p + 3] = ALPHA;
      }
    }
    ctx.putImageData(img, 0, 0);
    stats.trames++; stats.ms += performance.now() - t0;
    return cv;
  }

  /* ------------------------------------------------------------------
     Géométrie d une scène : la vue élargie, en mètres EPSG:3857
     ------------------------------------------------------------------ */
  function geometrie(map) {
    var b = map.getBounds();
    var taille = map.getSize();
    var dLat = (b.getNorth() - b.getSouth()) * DEBORD;
    var dLon = (b.getEast() - b.getWest()) * DEBORD;
    var sud = Math.max(-85, b.getSouth() - dLat), nord = Math.min(85, b.getNorth() + dLat);
    var ouest = b.getWest() - dLon, est = b.getEast() + dLon;
    var P = L.CRS.EPSG3857;
    var p0 = P.project(L.latLng(sud, ouest)), p1 = P.project(L.latLng(nord, est));
    var Wm = p1.x - p0.x, Hm = p1.y - p0.y;
    var latC = (sud + nord) / 2, k = Math.cos(latC * Math.PI / 180) / 1000;

    /* dessiné : la scène à l échelle de l écran, plafonnée */
    var facteur = 1 + 2 * DEBORD;
    var OW = Math.round(taille.x * facteur * dpr), OH = Math.round(taille.y * facteur * dpr);
    var trop = Math.sqrt(OW * OH / OUT_MAX);
    if (trop > 1) { OW = Math.round(OW / trop); OH = Math.round(OH / trop); }

    /* source : une cellule de 1 km par pixel, mais jamais plus que l écran */
    var NW = Math.max(8, Math.min(SRC_MAX, OW, Math.round(Wm * k)));
    var NH = Math.max(8, Math.min(SRC_MAX, OH, Math.round(Hm * k)));
    var cx = Wm / NW, cy = Hm / NH;
    var bbox = [p0.x - MARGE * cx, p0.y - MARGE * cy, p1.x + MARGE * cx, p1.y + MARGE * cy];
    return {
      zoom: map.getZoom(),
      bornes: L.latLngBounds(L.latLng(sud, ouest), L.latLng(nord, est)),
      bbox: bbox, NW: NW, NH: NH, SW: NW + 2 * MARGE, SH: NH + 2 * MARGE, OW: OW, OH: OH,
      cle: [bbox[0] | 0, bbox[1] | 0, bbox[2] | 0, bbox[3] | 0, NW, NH, OW, OH].join('/')
    };
  }

  /* Charge pluie et neige, décode, met en cache. Rend { paliers } ; ou,
     si le canevas refuse la lecture, { images, erreur } ; rejette si rien
     n est arrivé. Deux demandes identiques en vol partagent la même. */
  var enVol = {};
  function charger(iso, g) {
    var cle = iso + '|' + g.cle;
    var pret = cacheLire(cle);
    if (pret) return Promise.resolve(pret);
    if (enVol[cle]) return enVol[cle];
    var uR = urlWms('RADAR_1KM_RRAI', 'Radar-Rain_Dis-14colors', g.bbox, g.SW, g.SH, iso);
    var uS = urlWms('RADAR_1KM_RSNO', 'Radar-Snow_Dis-14colors', g.bbox, g.SW, g.SH, iso);
    var attrape = function (e) { return { erreur: e }; };
    var p = Promise.all([chargerImage(uR).catch(attrape), chargerImage(uS).catch(attrape)])
      .then(function (res) {
        var imgs = res.filter(function (r) { return !(r && r.erreur); });
        if (!imgs.length) throw new Error('radar injoignable');
        var paliers;
        try {
          paliers = decoder(imgs[0], g.SW, g.SH);
          if (imgs.length > 1) {
            var sn = decoder(imgs[1], g.SW, g.SH);
            for (var i = 0; i < paliers.length; i++) if (sn[i] > paliers[i]) paliers[i] = sn[i];
          }
        } catch (e) {
          return { images: imgs, erreur: e };
        }
        stats.reseau++;
        var r = { paliers: paliers, dessin: null };
        cacheEcrire(cle, r);
        return r;
      });
    enVol[cle] = p;
    p.then(function () { delete enVol[cle]; }, function () { delete enVol[cle]; });
    return p;
  }

  /* ------------------------------------------------------------------
     La couche Leaflet : une trame = une image qui couvre la vue élargie,
     redessinée quand la vue en sort ou change de niveau de zoom.
     L interface est celle qu app.js attend : setOpacity, bringToFront,
     _loaded, événement « load ».
     ------------------------------------------------------------------ */
  var Scene = L.Layer.extend({
    initialize: function (iso, options) {
      this._iso = iso;
      this._loaded = false;
      this._opacite = 0;
      this._overlay = null;
      this._g = null;
      this._minuteur = null;
      L.setOptions(this, options);
    },

    onAdd: function (map) {
      this._map = map;
      this._rendre();
    },

    onRemove: function () {
      clearTimeout(this._minuteur);
      this._gen = (this._gen || 0) + 1;
      if (this._overlay) { this._map.removeLayer(this._overlay); this._overlay = null; }
      this._map = null;
    },

    getEvents: function () {
      return { moveend: this._verifier, zoomend: this._verifier };
    },

    setOpacity: function (o) {
      this._opacite = o;
      if (this._overlay) this._overlay.setOpacity(o);
      return this;
    },

    bringToFront: function () {
      if (this._overlay) this._overlay.bringToFront();
      return this;
    },

    /* la vue doit tenir dans la scène, au même niveau de zoom (à un cran près) */
    _verifier: function () {
      var self = this;
      clearTimeout(this._minuteur);
      this._minuteur = setTimeout(function () {
        if (!self._map) return;
        var g = self._g;
        if (g && g.bornes.contains(self._map.getBounds()) &&
            Math.abs(self._map.getZoom() - g.zoom) < 1) return;
        self._rendre();
      }, 250);
    },

    _rendre: function () {
      var self = this, map = this._map;
      if (!map) return;
      var g = geometrie(map);
      var gen = this._gen = (this._gen || 0) + 1;
      charger(this._iso, g).then(function (r) {
        if (!self._map || gen !== self._gen) return;
        var dessin;
        if (r.paliers) {
          if (!r.dessin) r.dessin = peindre(r.paliers, g).toDataURL('image/png');
          dessin = r.dessin;
        } else {
          /* lecture des pixels refusée : on montre l image brute, et on le dit une fois */
          dessin = r.images[0].src;
          if (!panne) { panne = true; if (surPanne) surPanne(r.erreur); }
        }
        var neuf = L.imageOverlay(dessin, g.bornes, {
          opacity: self._opacite, pane: self.options.pane, interactive: false,
          className: self.options.className
        });
        neuf.once('load', function () {
          if (!self._map || gen !== self._gen) { map.removeLayer(neuf); return; }
          if (self._overlay) map.removeLayer(self._overlay);
          self._overlay = neuf;
          self._g = g;
          self._essais = 0;
          neuf.setOpacity(self._opacite);
          if (!self._loaded) { self._loaded = true; self.fire('load'); }
        });
        neuf.once('error', function () {
          map.removeLayer(neuf);
          if (!self._loaded) { self._loaded = true; self.fire('load'); }
        });
        neuf.addTo(map);
      }, function () {
        if (!self._map || gen !== self._gen) return;
        /* rien n est arrivé : on le dit, la boucle n attendra pas pour rien,
           et on réessaie trois fois, sinon l ancienne image resterait figée
           dans son ancien cadre */
        if (!self._loaded) { self._loaded = true; self.fire('load'); }
        self._essais = (self._essais || 0) + 1;
        if (self._essais <= 3) {
          clearTimeout(self._minuteur);
          self._minuteur = setTimeout(function () { if (self._map) self._rendre(); }, 3000 * self._essais);
        }
      });
    }
  });

  function couche(iso, options) {
    return new Scene(iso, L.extend({ pane: 'radarPane', className: 'radar-tiles' }, options || {}));
  }

  /* ------------------------------------------------------------------
     Préchauffage : charger d avance toutes les trames de la boucle pour
     la vue courante, deux à la fois. Un nouvel appel annule le précédent.
     ------------------------------------------------------------------ */
  var generation = 0;
  function prechauffer(map, isos) {
    if (panne || !map || !isos || !isos.length) return;
    var gen = ++generation;
    var g = geometrie(map);
    var i = 0;
    function suivant() {
      if (gen !== generation || i >= isos.length) return;
      var iso = isos[i++];
      charger(iso, g).then(function (r) {
        if (gen === generation && r.paliers && !r.dessin) r.dessin = peindre(r.paliers, g).toDataURL('image/png');
        suivant();
      }, suivant);
    }
    suivant(); suivant();
  }
  function arreterPrechauffage() { generation++; }

  return {
    couche: couche,
    disponible: function () { return !panne && typeof Promise === 'function'; },
    surPanne: function (fn) { surPanne = fn; },
    viderCache: viderCache,
    prechauffer: prechauffer,
    arreterPrechauffage: arreterPrechauffage,
    stats: function () { return stats; },
    dpr: function () { return dpr; }
  };
})();
