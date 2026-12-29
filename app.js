/* =====================================================================
   Radar des precipitations
   Deux sources, une seule interface :
     - Canada 1 km : composite radar nord-americain d Environnement et
       Changement climatique Canada (GeoMet, WMS), images aux 6 minutes,
       pluie et neige en deux couches superposees.
     - Monde : mosaique RainViewer, images aux 10 minutes, couverture
       mondiale, avec prevision immediate quand elle est publiee.
   Aucune cle d API, aucun compte, aucune donnee personnelle ne sort d ici.
   ===================================================================== */
(function () {
  'use strict';

  /* ------------------------------------------------------------------
     Reglages
     ------------------------------------------------------------------ */
  /* Affichee dans le credit : pour savoir quelle version tourne sur le
     telephone, qui garde l ancienne en cache jusqu a dix minutes. */
  var VERSION  = '29 déc. 14 h 50';
  var EC_URL   = 'https://geo.weather.gc.ca/geomet';
  var RV_URL   = 'https://api.rainviewer.com/public/weather-maps.json';
  var ESRI     = 'https://services.arcgisonline.com/ArcGIS/rest/services/Canvas/';
  var RV_MAXZ  = 7;                // RainViewer gratuit : rien au-dela du zoom 7
  var EC_MAX   = 13;               // 13 images x 6 min = 72 min d historique
  var REFRESH  = 5 * 60 * 1000;    // rafraichissement automatique
  /* Vitesse de la boucle, au choix dans la barre du bas (560 ms puis 400
     trouves lents par Alexandre le 2026-12-29 : il regle lui-meme). */
  var VITESSES = {
    1: { step: 900, fondu: 450, hold: 1600 },
    2: { step: 560, fondu: 350, hold: 1400 },
    3: { step: 320, fondu: 220, hold: 1200 }   // « 1x devrait etre le plus vite » : 320 ms est le plafond (14 h 29)
  };
  var vitesse  = 2;
  var STEP     = VITESSES[vitesse].step;   // ms entre deux images de la boucle
  var FONDU    = VITESSES[vitesse].fondu;  // ms de fondu d une image a la suivante
  var HOLD     = VITESSES[vitesse].hold;   // ms d arret sur la derniere image
  var WAIT_MAX = 3500;             // ms d attente maximale du chargement
  var DELAI    = 20000;            // ms avant d abandonner un appel sortant
  var RETINA   = (window.devicePixelRatio || 1) > 1.4;
  var HOME     = [45.52, -73.58];  // Montreal
  var HOME_Z   = 8;

  /* Palette officielle d Environnement Canada, relevee le 2026-12-15 sur
     GetLegendGraphic (styles Radar-Rain_Dis-14colors_Fr et Radar-Snow...).
     Du plus faible au plus fort. */
  var EC_COLORS = ['#98cbfe', '#0098fe', '#00fe66', '#00cb00', '#009800',
                   '#006600', '#fefe00', '#fecb00', '#fe9800', '#fe6600',
                   '#fe0000', '#fe0298', '#9833cb', '#660098'];
  var EC_RAIN_TICKS = ['0', '4', '16', '50', '200 mm/h'];
  var EC_SNOW_TICKS = ['0', '0,5', '1,5', '5', '20 cm/h'];

  /* Rampe reelle du schema 6 de RainViewer, relevee le 2026-12-15 en
     echantillonnant ses propres tuiles (du plus faible au plus fort).
     C est un degrade continu, pas une echelle a paliers. */
  var RV_GRAD = 'linear-gradient(to right,#004a70,#0077aa,#00a3e0,#88ddee,' +
                '#ded097,#8b826d,#ffee00,#ffaa00,#ff4400,#d91b00)';
  var RV_TICKS = ['faible', 'modéré', 'fort'];

  /* ------------------------------------------------------------------
     Etat
     ------------------------------------------------------------------ */
  var map, srcId, frames = [], cur = -1, lastObs = null, minuteurVue = null;
  var repriseRadar = null;
  var playing = true, timer = null, pending = -1, pendingSince = 0;
  var opa = 0.8, aeroOn = true, busy = false, refreshTimer = null;
  var meMarker = null, meCircle = null, aeroLayer = null, scrubbing = false;
  var metOn = false, metars = {}, metAt = 0, metMarqueurs = {};
  var prev = null, framesPrev = [], listeRadar = [], prevAt = 0, prevEnCours = false;

  var el = {};
  ['hud-source', 'hud-age', 'hud-local', 'hud-zulu', 'hud-rel', 'scrub',
   'scale-start', 'scale-mid', 'scale-end', 'btn-play', 'ico-play',
   'ico-pause', 'opacity', 'credit', 'legend', 'legend-body', 'legend-title',
   'btn-legend', 'btn-aero', 'btn-met', 'btn-locate', 'btn-refresh', 'legend-close',
   'btn-scope', 'btn-avions', 'btn-meteo', 'meteo', 'meteo-close', 'meteo-body',
   'toast'].forEach(function (id) {
    el[id.replace(/-(\w)/g, function (m, c) { return c.toUpperCase(); })] =
      document.getElementById(id);
  });

  /* ------------------------------------------------------------------
     Memoire locale (preferences seulement, rien de personnel)
     ------------------------------------------------------------------ */
  function remember(k, v) {
    try { localStorage.setItem('radar.' + k, JSON.stringify(v)); } catch (e) {}
  }
  function recall(k, d) {
    try {
      var v = localStorage.getItem('radar.' + k);
      return v === null ? d : JSON.parse(v);
    } catch (e) { return d; }
  }

  /* ------------------------------------------------------------------
     Formats de temps
     ------------------------------------------------------------------ */
  function p2(n) { return (n < 10 ? '0' : '') + n; }
  function fmtLocal(d) { return p2(d.getHours()) + ':' + p2(d.getMinutes()); }
  function fmtZulu(d) { return p2(d.getUTCHours()) + p2(d.getUTCMinutes()) + 'Z'; }
  function minutesFrom(d, ref) { return Math.round((d.getTime() - ref.getTime()) / 60000); }

  /* Un fetch sans delai peut rester pendu pour toujours : tout appel
     sortant passe par ici. */
  function fetchDelai(url, ms) {
    if (typeof AbortController !== 'function') return fetch(url, { cache: 'no-store' });
    var ctl = new AbortController();
    var t = setTimeout(function () { ctl.abort(); }, ms || DELAI);
    return fetch(url, { cache: 'no-store', signal: ctl.signal })
      .then(function (r) { clearTimeout(t); return r; },
            function (e) {
              clearTimeout(t);
              throw new Error(e && e.name === 'AbortError' ? 'délai dépassé' : 'réseau');
            });
  }

  /* ------------------------------------------------------------------
     Sources
     ------------------------------------------------------------------ */
  var SOURCES = {
    canada: {
      short:  'Canada 1 km',
      credit: 'Radar : Environnement et Changement climatique Canada (GeoMet), ' +
              'composite nord-américain 1 km, pluie et neige. ' +
              'Fond de carte : Esri World Dark Gray.',
      load:   loadCanada,
      build:  buildCanada,
      legend: legendCanada
    },
    monde: {
      short:  'Monde',
      credit: 'Radar : RainViewer, mosaïque mondiale. ' +
              'Fond de carte : Esri World Dark Gray.',
      load:   loadMonde,
      build:  buildMonde,
      legend: legendMonde
    }
  };

  /* ---- Canada : capacites WMS, puis images aux 6 minutes ---- */
  function loadCanada() {
    var u = EC_URL + '?service=WMS&version=1.3.0&request=GetCapabilities' +
            '&LAYER=RADAR_1KM_RRAI&t=' + Date.now();
    return fetchDelai(u)
      .then(function (r) {
        if (!r.ok) throw new Error('GeoMet ' + r.status);
        return r.text();
      })
      .then(function (xml) {
        var m = xml.match(/<Dimension[^>]*name="time"[^>]*default="([^"]+)"[^>]*>([^<]*)</i);
        if (!m) throw new Error('axe du temps introuvable');
        var last = new Date(m[1]);
        if (isNaN(last.getTime())) throw new Error('date illisible');
        var stepMin = 6;
        var sm = (m[2] || '').match(/PT(\d+)M/i);
        if (sm) stepMin = parseInt(sm[1], 10) || 6;
        var first = null;
        var rm = (m[2] || '').match(/^\s*([0-9TZ:\-\.]+)\//);
        if (rm) first = new Date(rm[1]);

        var out = [];
        for (var i = EC_MAX - 1; i >= 0; i--) {
          var t = new Date(last.getTime() - i * stepMin * 60000);
          if (first && !isNaN(first.getTime()) && t < first) continue;
          out.push({ t: t, iso: t.toISOString().replace(/\.\d+Z$/, 'Z'), kind: 'obs' });
        }
        if (!out.length) throw new Error('aucune image');
        return out;
      });
  }

  function ecLayer(layerName, iso) {
    return L.tileLayer.wms(EC_URL, {
      layers: layerName,
      format: 'image/png',
      transparent: true,
      TIME: iso,
      opacity: 0,
      pane: 'radarPane',
      tileSize: 256,
      maxNativeZoom: 10,
      keepBuffer: 0,
      updateWhenIdle: true,
      className: 'radar-tiles'
    });
  }
  /* Depuis le 2026-12-29, la tuile est redessinee par la page (lissage.js)
     pour effacer les blocs de 1 km ; les tuiles brutes restent le secours. */
  function buildCanada(f) {
    if (window.LISSAGE && window.LISSAGE.disponible()) {
      return [window.LISSAGE.couche(f.iso, { pane: 'radarPane', className: 'radar-tiles' })];
    }
    return [ecLayer('RADAR_1KM_RRAI', f.iso), ecLayer('RADAR_1KM_RSNO', f.iso)];
  }

  /* ---- Monde : RainViewer ---- */
  function loadMonde() {
    return fetchDelai(RV_URL)
      .then(function (r) {
        if (!r.ok) throw new Error('RainViewer ' + r.status);
        return r.json();
      })
      .then(function (j) {
        var host = j.host || 'https://tilecache.rainviewer.com';
        var past = (j.radar && j.radar.past) || [];
        var fc   = (j.radar && j.radar.nowcast) || [];
        var out = [];
        past.forEach(function (p) {
          out.push({ t: new Date(p.time * 1000), url: host + p.path, kind: 'obs' });
        });
        fc.forEach(function (p) {
          out.push({ t: new Date(p.time * 1000), url: host + p.path, kind: 'fc' });
        });
        if (!out.length) throw new Error('aucune image');
        return out;
      });
  }

  function buildMonde(f) {
    var size = RETINA ? 512 : 256;
    return [L.tileLayer(f.url + '/' + size + '/{z}/{x}/{y}/6/1_0.png', {
      opacity: 0,
      pane: 'radarPane',
      tileSize: 256,
      maxNativeZoom: RV_MAXZ,
      keepBuffer: 0,
      updateWhenIdle: true,
      className: 'radar-tiles'
    })];
  }

  /* ------------------------------------------------------------------
     Legendes
     ------------------------------------------------------------------ */
  function ramp(colors) {
    return '<div class="lg-scale">' +
      colors.map(function (c) { return '<i style="background:' + c + '"></i>'; }).join('') +
      '</div>';
  }
  function ticks(list) {
    return '<div class="lg-ticks">' +
      list.map(function (t) { return '<span>' + t + '</span>'; }).join('') + '</div>';
  }
  function legendePrev() {
    if (!prev || !framesPrev.length) return '';
    return '<div class="lg-sub">Prévision</div>' +
      '<p class="lg-note">Après « maintenant », ce n\'est plus une observation ' +
      'mais un modèle : ' +
      (prev.modele === 'HRDPS' ? 'le HRDPS d\'Environnement Canada (2,5 km)'
                               : 'le meilleur modèle disponible pour la zone') +
      ', servi par Open-Meteo. Le curseur passe à l\'ambre dès qu\'on entre ' +
      'dans le futur. Chaque image donne la quantité tombée pendant l\'heure ' +
      'qui <b>se termine</b> à l\'heure affichée, sur la même échelle que le ' +
      'radar — en mm pour la pluie, en cm pour la neige. Le dessin est lissé ' +
      'entre des points espacés d\'environ 25 km : il donne la position et ' +
      'l\'ampleur, pas le détail d\'un quartier.</p>';
  }

  function legendeMetar() {
    if (!metOn) return '';
    var C = window.METAR.CATS;
    var l = ['VFR', 'MVFR', 'IFR', 'LIFR'].map(function (k) {
      return '<div class="lg-cat"><i style="background:' + C[k].couleur + '"></i>' +
             C[k].mot + ' <span>' + k + '</span></div>';
    }).join('');
    return '<div class="lg-sub">Aérodromes (METAR)</div>' + l +
      '<p class="lg-note">Couleur selon le plafond et la visibilité. Toucher un ' +
      'aérodrome pour l\'observation complète. Source : NOAA, relayée par ' +
      'metar.vatsim.net. Les petits aérodromes ne publient pas tous.</p>';
  }

  function legendCanada() {
    el.legendTitle.textContent = 'Taux de précipitation';
    el.legendBody.innerHTML =
      '<div class="lg-sub">Pluie</div>' + ramp(EC_COLORS) + ticks(EC_RAIN_TICKS) +
      '<div class="lg-sub">Neige</div>' + ramp(EC_COLORS) + ticks(EC_SNOW_TICKS) +
      '<p class="lg-note">Échelle officielle d\'Environnement Canada. Les deux ' +
      'couches sont affichées ensemble : la couleur se lit sur la pluie au sud, ' +
      'sur la neige quand il gèle.</p>' + legendePrev() + legendeMetar();
  }
  function legendMonde() {
    el.legendTitle.textContent = 'Intensité';
    el.legendBody.innerHTML =
      '<div class="lg-grad" style="background:' + RV_GRAD + '"></div>' +
      ticks(RV_TICKS) +
      '<p class="lg-note">Échelle continue de RainViewer. Le service ne publie ' +
      'pas les seuils chiffrés : la lecture est comparative, pas quantitative. ' +
      'Elle ne distingue pas non plus la pluie de la neige. Pour des chiffres, ' +
      'passer à la source Canada 1 km.</p>' + legendePrev() + legendeMetar();
  }

  /* ------------------------------------------------------------------
     Carte
     ------------------------------------------------------------------ */
  function buildMap() {
    var view = recall('view', null);
    map = L.map('map', {
      center: (view && view.c) || HOME,
      zoom: (view && view.z) || HOME_Z,
      minZoom: 3,
      maxZoom: 13,
      zoomControl: window.innerWidth >= 900,
      attributionControl: false,
      preferCanvas: true,
      worldCopyJump: true
    });

    map.createPane('basePane');   map.getPane('basePane').style.zIndex = 200;
    map.createPane('radarPane');  map.getPane('radarPane').style.zIndex = 350;
    map.createPane('labelPane');  map.getPane('labelPane').style.zIndex = 450;
    map.getPane('labelPane').style.pointerEvents = 'none';

    L.tileLayer(ESRI + 'World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}', {
      maxZoom: 13, maxNativeZoom: 16, pane: 'basePane'
    }).addTo(map);

    L.tileLayer(ESRI + 'World_Dark_Gray_Reference/MapServer/tile/{z}/{y}/{x}', {
      maxZoom: 13, maxNativeZoom: 16, pane: 'labelPane'
    }).addTo(map);

    L.control.scale({ metric: true, imperial: true, position: 'bottomleft' }).addTo(map);

    map.on('moveend zoomend', function () {
      var c = map.getCenter();
      remember('view', { c: [+c.lat.toFixed(4), +c.lng.toFixed(4)], z: map.getZoom() });
      if (aeroLayer) refreshAeroLabels();
      clearTimeout(minuteurVue);
      minuteurVue = setTimeout(function () {
        verifierPrev();
        prechauffer();
      }, 1200);
    });
    map.on('movestart zoomstart', function () {
      pruneTo(cur);
      if (window.LISSAGE) window.LISSAGE.arreterPrechauffage();
    });
  }

  /* La grille de prevision doit couvrir la vue. Si elle ne la couvre plus
     (on a glisse, ou on a dezoome : bogue vu par Alexandre le 2026-12-29,
     l image restait dans l ancien cadre), on la redemande ; au plus une
     fois par 20 secondes, et on repasse quand le delai est ecoule. */
  var minuteurPrev = null, prevEchecAt = 0;
  function verifierPrev() {
    clearTimeout(minuteurPrev);
    if (prevCouvreLaVue()) return;
    /* une vue qui n est plus couverte se recharge tout de suite ; seul un
       echec impose d attendre 20 s avant de reessayer (debit Open-Meteo) */
    var reste = 20000 - (Date.now() - prevEchecAt);
    if (reste <= 0) { chargerPrevision(true); return; }
    minuteurPrev = setTimeout(verifierPrev, reste + 100);
  }

  /* Decoder d avance les images radar de la vue : la premiere passe de la
     boucle ne s arrete plus a chaque image. */
  function prechauffer() {
    if (!window.LISSAGE || srcId !== 'canada' || !listeRadar.length) return;
    window.LISSAGE.prechauffer(map, listeRadar.map(function (f) { return f.iso; }));
  }

  function reglerVitesse(v, retenir) {
    if (!VITESSES[v]) v = 2;
    vitesse = v;
    STEP = VITESSES[v].step; FONDU = VITESSES[v].fondu; HOLD = VITESSES[v].hold;
    if (retenir) remember('vitesse2', v);   /* cle neuve : l ancienne echelle etait inversee */
    document.querySelectorAll('.seg-b[data-vitesse]').forEach(function (b) {
      b.classList.toggle('is-on', parseInt(b.dataset.vitesse, 10) === v);
    });
    if (playing) setPlaying(true);
  }

  /* ------------------------------------------------------------------
     Aerodromes
     ------------------------------------------------------------------ */
  function aeroIcone(a) {
    var m = metOn ? metars[a.c] : null;
    var cat = m ? (window.METAR.CATS[m.cat] || window.METAR.CATS.NA) : null;
    var pastille = cat
      ? '<div class="aero-dot is-met" style="background:' + cat.couleur + '"></div>'
      : '<div class="aero-dot"></div>';
    var sous = '';
    if (m && typeof m.temp === 'number' && !isNaN(m.temp)) {
      sous = '<span class="aero-t">' + m.temp + '</span>';
    }
    return L.divIcon({
      className: 'aero',
      html: pastille + '<div class="aero-lbl">' + a.c + sous + '</div>',
      iconSize: [9, 9]
    });
  }

  function buildAero() {
    if (typeof AERODROMES === 'undefined') return;
    aeroLayer = L.layerGroup([], { pane: 'markerPane' });
    AERODROMES.forEach(function (a) {
      var m = L.marker([a.y, a.x], {
        icon: aeroIcone(a), interactive: true, keyboard: false
      });
      m.bindPopup(function () {
        return window.METAR.fiche(a.c, a.n, metOn ? metars[a.c] : null);
      }, { maxWidth: Math.min(300, window.innerWidth - 56), minWidth: 210,
         className: 'mt-pop', autoPanPadding: [14, 80] });
      metMarqueurs[a.c] = m;
      aeroLayer.addLayer(m);
    });
    if (aeroOn) { aeroLayer.addTo(map); refreshAeroLabels(); }
    el.btnAero.classList.toggle('is-on', aeroOn);
  }

  /* Redessine les pastilles quand les observations changent. */
  function repeindreAero() {
    if (typeof AERODROMES === 'undefined') return;
    AERODROMES.forEach(function (a) {
      var m = metMarqueurs[a.c];
      if (m) m.setIcon(aeroIcone(a));
    });
    refreshAeroLabels();
  }

  /* ------------------------------------------------------------------
     METAR - observations d aerodrome
     ------------------------------------------------------------------ */
  function chargerMetars(silencieux) {
    if (!metOn || typeof AERODROMES === 'undefined' || !window.METAR) return;
    var codes = AERODROMES.map(function (a) { return a.c; });
    el.btnMet.classList.add('is-busy');
    window.METAR.charger(codes).then(function (par) {
      metars = par;
      metAt = Date.now();
      repeindreAero();
      if (!silencieux) {
        toast(Object.keys(par).length + ' observations sur ' + codes.length + ' aérodromes');
      }
    }).catch(function () {
      if (!silencieux) toast('Observations METAR indisponibles');
    }).then(function () {
      el.btnMet.classList.remove('is-busy');
    });
  }

  function basculerMet() {
    metOn = !metOn;
    remember('met', metOn);
    el.btnMet.classList.toggle('is-on', metOn);
    if (metOn && !aeroOn) {          /* les observations ont besoin des reperes */
      aeroOn = true;
      remember('aero', true);
      el.btnAero.classList.add('is-on');
      if (aeroLayer) aeroLayer.addTo(map);
    }
    if (metOn) chargerMetars(false);
    else repeindreAero();
    SOURCES[srcId].legend();
  }
  function refreshAeroLabels() {
    var show = map.getZoom() >= 7;
    document.querySelectorAll('.aero-lbl').forEach(function (n) {
      n.style.display = show ? '' : 'none';
    });
  }

  /* ------------------------------------------------------------------
     Montage et affichage des images
     ------------------------------------------------------------------ */
  /* Une image de prevision est une seule tuile peinte ici meme, pas un
     appel reseau : la grille entiere est deja en memoire. */
  function construireCouches(f) {
    if (f.kind === 'fc') {
      if (!prev) return [];
      return [L.imageOverlay(window.PREVISION.image(prev, f.ph),
                             window.PREVISION.bornes(prev),
                             { opacity: 0, pane: 'radarPane', interactive: false,
                               className: 'radar-tiles' })];
    }
    return SOURCES[srcId].build(f);
  }

  function mount(i) {
    var f = frames[i];
    if (!f || f.layers) return;
    f.layers = construireCouches(f);
    if (!f.layers.length) { f.layers = null; return; }
    f.layers.forEach(function (l) {
      l._loaded = false;
      l.on('load', function () { l._loaded = true; });
      l.setOpacity(0);
      l.addTo(map);
    });
  }
  function unmount(i) {
    var f = frames[i];
    if (!f || !f.layers) return;
    f.layers.forEach(function (l) { map.removeLayer(l); });
    f.layers = null;
  }
  function unmountAll() { frames.forEach(function (f, i) { unmount(i); }); }
  function ready(i) {
    var f = frames[i];
    if (!f || !f.layers) return false;
    return f.layers.every(function (l) { return l._loaded; });
  }
  function pruneTo(i) {
    for (var j = 0; j < frames.length; j++) {
      if (j < i - 1 || j > i + 2) unmount(j);
    }
  }

  function render(i) {
    if (i < 0 || i >= frames.length) return;
    annulerFondu();
    mount(i);
    for (var j = 0; j < frames.length; j++) {
      var f = frames[j];
      if (!f.layers) continue;
      var o = (j === i) ? opa : 0;
      f.layers.forEach(function (l) { l.setOpacity(o); });
    }
    cur = i;
    pruneTo(i);
    mount(i + 1);
    mount(i + 2);
    if (!scrubbing) el.scrub.value = i;
    el.scrub.classList.toggle('is-fc', frames[i].kind === 'fc');
    paintHud();
  }

  /* ------------------------------------------------------------------
     Prevision : les heures a venir, ajoutees au bout de la frise
     ------------------------------------------------------------------ */
  function viderPrev() {
    framesPrev.forEach(function (f) {
      if (f.layers) f.layers.forEach(function (l) { map.removeLayer(l); });
    });
    framesPrev = [];
  }

  function batirFramesPrev() {
    viderPrev();
    if (!prev || !prev.heures) return;
    /* la 1re heure recouvre le present deja montre par le radar */
    for (var h = 1; h < prev.heures.length; h++) {
      framesPrev.push({ t: prev.heures[h], kind: 'fc', ph: h });
    }
  }

  function recomposer() {
    var avant = cur >= 0 && frames[cur] ? frames[cur] : null;
    frames = listeRadar.concat(framesPrev);
    el.scrub.max = Math.max(0, frames.length - 1);
    paintScale();
    measureDock();
    /* on reste sur la meme heure : l objet change quand la grille se
       recharge, pas le moment qu il represente */
    var i = -1;
    if (avant) {
      for (var k = 0; k < frames.length; k++) {
        if (frames[k] === avant || (frames[k].kind === avant.kind &&
            frames[k].t.getTime() === avant.t.getTime())) { i = k; break; }
      }
    }
    cur = i >= 0 ? i : Math.max(0, listeRadar.length - 1);
    el.scrub.value = cur;
    render(cur);
  }

  function chargerPrevision(silencieux) {
    if (prevEnCours || !window.PREVISION || !map) return;
    prevEnCours = true;
    window.PREVISION.charger(map.getBounds()).then(function (d) {
      prev = d;
      prevAt = Date.now();
      batirFramesPrev();
      recomposer();
      SOURCES[srcId].legend();
      if (!silencieux) toast('Prevision : ' + framesPrev.length + ' heures a venir');
    }).catch(function (e) {
      if (!silencieux) toast('Prevision indisponible');
      prevEchecAt = Date.now();     /* on ne retente pas en boucle */
      verifierPrev();
    }).then(function () {
      prevEnCours = false;
    });
  }

  /* La grille suit la vue : si le centre sort de sa moitie centrale, on
     redemande. Un appel pese 145 Ko, donc jamais a chaque glissement. */
  function prevCouvreLaVue() {
    if (!prev) return false;
    var c = map.getCenter(), b = map.getBounds();
    var mLat = (prev.lat1 - prev.lat0) * 0.25, mLon = (prev.lon1 - prev.lon0) * 0.25;
    var centreDedans = c.lat > prev.lat0 + mLat && c.lat < prev.lat1 - mLat &&
                       c.lng > prev.lon0 + mLon && c.lng < prev.lon1 - mLon;
    if (!centreDedans) return false;
    /* la grille a une taille maximale : une vue plus large qu elle n est
       jamais couverte, on s en contente tant que le centre y est */
    var auPlafond = (prev.lon1 - prev.lon0) >= 59 || (prev.lat1 - prev.lat0) >= 39;
    if (auPlafond) return true;
    return b.getSouth() >= prev.lat0 && b.getNorth() <= prev.lat1 &&
           b.getWest() >= prev.lon0 && b.getEast() <= prev.lon1;
  }

  /* ------------------------------------------------------------------
     Animation
     ------------------------------------------------------------------ */
  function schedule(ms) { clearTimeout(timer); timer = setTimeout(tick, ms); }

  /* Fondu d une image a la suivante : la nouvelle monte par-dessus
     pendant que l ancienne s efface. La courbe de la nouvelle est choisie
     pour que, la ou les deux ont de la pluie, l opacite totale reste
     constante : sans ca, l image « respire » a chaque pas. */
  var fonduId = 0;
  function annulerFondu() {
    if (fonduId) { cancelAnimationFrame(fonduId); fonduId = 0; }
  }
  function fondu(a, b, ms, fin) {
    var fa = frames[a], fb = frames[b];
    if (!fa || !fb || !fa.layers || !fb.layers || a === b) { fin(); return; }
    annulerFondu();
    fb.layers.forEach(function (l) { if (l.bringToFront) l.bringToFront(); });
    var o = Math.min(opa, 0.96), t0 = 0;
    function pas(now) {
      if (!t0) t0 = now;
      var t = Math.min(1, (now - t0) / ms);
      var oa = o * (1 - t);
      var ob = o * t / (1 - o * (1 - t));
      fa.layers.forEach(function (l) { l.setOpacity(oa); });
      fb.layers.forEach(function (l) { l.setOpacity(ob); });
      if (t < 1) { fonduId = requestAnimationFrame(pas); return; }
      fonduId = 0;
      fin();
    }
    fonduId = requestAnimationFrame(pas);
  }

  function tick() {
    if (!playing || !frames.length) return;
    if (pending < 0) {
      pending = (cur + 1) % frames.length;
      pendingSince = Date.now();
      mount(pending);
    }
    if (!ready(pending) && Date.now() - pendingSince < WAIT_MAX) {
      el.btnPlay.classList.add('is-wait');
      schedule(110);
      return;
    }
    el.btnPlay.classList.remove('is-wait');
    var i = pending;
    pending = -1;
    var pause = i === frames.length - 1 ? HOLD : STEP;
    /* retour au debut : une coupure franche, pas un fondu a rebours */
    if (i === 0 || cur < 0 || !ready(i)) { render(i); schedule(pause); return; }
    mount(i + 1);                 /* la suivante charge pendant le fondu */
    fondu(cur, i, Math.min(FONDU, pause), function () {
      render(i);
      schedule(Math.max(60, pause - FONDU));
    });
  }

  function setPlaying(on) {
    playing = on;
    /* Attention : la propriete .hidden n existe pas sur un element SVG,
       lui affecter une valeur ne fait rien. On bascule une classe. */
    el.icoPlay.classList.toggle('is-off', on);
    el.icoPause.classList.toggle('is-off', !on);
    el.btnPlay.setAttribute('aria-label', on ? 'Pause' : 'Lecture');
    clearTimeout(timer);
    annulerFondu();
    if (cur >= 0) render(cur);
    pending = -1;
    el.btnPlay.classList.remove('is-wait');
    if (on) schedule(cur === frames.length - 1 ? HOLD : STEP);
  }

  /* ------------------------------------------------------------------
     Bandeau d etat
     ------------------------------------------------------------------ */
  function paintHud() {
    var f = frames[cur];
    if (!f) return;
    el.hudLocal.textContent = fmtLocal(f.t);
    el.hudZulu.textContent  = fmtZulu(f.t);

    if (f.kind === 'fc') {
      /* une prevision se lit depuis maintenant, pas depuis la derniere image */
      el.hudRel.textContent = '+' + Math.max(1, heuresDepuisMaintenant(f.t)) +
                              ' h (prévision)';
    } else {
      var d = lastObs ? minutesFrom(f.t, lastObs) : 0;
      el.hudRel.textContent = d === 0 ? 'dernière image' : ecartTexte(d);
    }

    if (lastObs) {
      var age = Math.round((Date.now() - lastObs.getTime()) / 60000);
      var cls = 'hud-age', txt;
      if (age <= 1)       txt = 'à jour';
      else if (age <= 15) txt = 'il y a ' + age + ' min';
      else if (age <= 45) { txt = 'retard ' + age + ' min'; cls += ' is-old'; }
      else                { txt = 'données de ' + age + ' min'; cls += ' is-dead'; }
      el.hudAge.className = cls;
      el.hudAge.textContent = txt;
    }
  }

  /* Un ecart se dit en minutes tant qu'il reste lisible, en heures ensuite. */
  function ecartTexte(d) {
    var signe = d > 0 ? '+' : '-';
    var m = Math.abs(d);
    if (m < 90) return signe + m + ' min';
    var h = m / 60;
    var t = (h < 10 && Math.abs(h - Math.round(h)) > 0.05)
            ? h.toFixed(1).replace('.', ',') : String(Math.round(h));
    return signe + t + ' h';
  }

  function heuresDepuisMaintenant(t) {
    return Math.round((t.getTime() - Date.now()) / 3600000);
  }

  function paintScale() {
    if (!frames.length) return;
    var repere = lastObs || new Date();
    var a = minutesFrom(frames[0].t, repere);
    var dernier = frames[frames.length - 1];
    el.scaleStart.textContent = ecartTexte(a);
    el.scaleEnd.textContent   = dernier.kind === 'fc'
      ? '+' + Math.max(1, heuresDepuisMaintenant(dernier.t)) + ' h'
      : 'maintenant';
    el.scaleMid.textContent   = frames.length + ' images';
  }

  /* ------------------------------------------------------------------
     Chargement d une source
     ------------------------------------------------------------------ */
  function load(id, silent, choisi) {
    if (busy) return;
    busy = true;
    el.btnRefresh.classList.add('is-busy');
    var next = id || srcId;

    SOURCES[next].load().then(function (list) {
      var changeSrc = (next !== srcId);
      if (changeSrc || !frames.length) {
        unmountAll();
        frames = list;
      } else {
        /* meme source : on garde les couches deja chargees */
        var byKey = {};
        frames.forEach(function (f) { byKey[f.t.getTime()] = f; });
        frames = list.map(function (f) {
          var old = byKey[f.t.getTime()];
          if (old && old.layers) { f.layers = old.layers; delete byKey[f.t.getTime()]; }
          return f;
        });
        Object.keys(byKey).forEach(function (k) {
          var f = byKey[k];
          if (f.layers) f.layers.forEach(function (l) { map.removeLayer(l); });
        });
      }
      srcId = next;
      /* seul un clic enregistre la source : un repli automatique n'est pas
         une preference, et il ne doit pas survivre a la panne qui l'a cause */
      if (choisi) remember('src', srcId);

      lastObs = null;
      frames.forEach(function (f) {
        if (f.kind === 'obs' && (!lastObs || f.t > lastObs)) lastObs = f.t;
      });

      el.hudSource.textContent = SOURCES[srcId].short;
      peindreCredit();
      listeRadar = frames;
      frames = listeRadar.concat(framesPrev);
      el.scrub.max = frames.length - 1;
      paintScale();
      SOURCES[srcId].legend();
      measureDock();
      document.querySelectorAll('.seg-b[data-src]').forEach(function (b) {
        b.classList.toggle('is-on', b.dataset.src === srcId);
      });

      cur = -1;
      render(Math.max(0, listeRadar.length - 1));
      lastFetchOk = Date.now();
      prechauffer();
      if (!silent) toast(SOURCES[srcId].short + ' - ' + frames.length + ' images chargées');
      setPlaying(playing);
    }).catch(function (e) {
      var pourquoi = (e && e.message) ? e.message : 'erreur réseau';
      toast('Radar indisponible : ' + pourquoi);
      /* on juge sur les images RADAR : la prevision en remplit deja la frise */
      if (!listeRadar.length) {
        el.hudSource.textContent = 'Radar indisponible';
        el.hudAge.className = 'hud-age is-dead';
        el.hudAge.textContent = pourquoi;
        if (next !== 'monde') {
          busy = false;
          el.btnRefresh.classList.remove('is-busy');
          load('monde');
          return;
        }
        /* les deux sources ont echoue : on retente une fois, plus tard */
        clearTimeout(repriseRadar);
        repriseRadar = setTimeout(function () { load(recall('src', 'canada'), true); }, 25000);
      }
    }).then(function () {
      busy = false;
      el.btnRefresh.classList.remove('is-busy');
    });
  }
  var lastFetchOk = 0;

  /* ------------------------------------------------------------------
     Position
     ------------------------------------------------------------------ */
  function locate() {
    if (!navigator.geolocation) { toast('Position non disponible sur cet appareil'); return; }
    el.btnLocate.classList.add('is-busy');
    navigator.geolocation.getCurrentPosition(function (pos) {
      el.btnLocate.classList.remove('is-busy');
      var ll = [pos.coords.latitude, pos.coords.longitude];
      if (meMarker) { map.removeLayer(meMarker); map.removeLayer(meCircle); }
      meCircle = L.circle(ll, {
        radius: Math.max(pos.coords.accuracy || 0, 60),
        color: '#36c3ff', weight: 1, fillColor: '#36c3ff', fillOpacity: 0.1
      }).addTo(map);
      meMarker = L.marker(ll, {
        icon: L.divIcon({ className: '', html: '<div class="me-dot"></div>', iconSize: [14, 14] }),
        interactive: false
      }).addTo(map);
      map.setView(ll, Math.max(map.getZoom(), 9));
    }, function () {
      el.btnLocate.classList.remove('is-busy');
      toast('Position refusée ou indisponible');
    }, { enableHighAccuracy: false, timeout: 9000, maximumAge: 120000 });
  }

  /* ------------------------------------------------------------------
     Message passager
     ------------------------------------------------------------------ */
  function measureDock() {
    var d = document.getElementById('dock');
    if (d) document.documentElement.style.setProperty('--dock-h', d.offsetHeight + 'px');
  }

  var toastTimer = null;
  function toast(msg) {
    el.toast.textContent = msg;
    el.toast.classList.add('is-up');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.toast.classList.remove('is-up'); }, 2600);
  }

  /* ------------------------------------------------------------------
     Meteo du lieu : conditions du moment et trois jours
     ------------------------------------------------------------------ */
  function chargerMeteo() {
    if (!window.METEO) return;
    var c = map.getCenter();
    el.btnMeteo.classList.add('is-busy');
    window.METEO.charger(c.lat, c.lng).then(function (j) {
      el.meteoBody.innerHTML = window.METEO.fiche(j, lieuTexte());
    }).catch(function (e) {
      el.meteoBody.innerHTML = '<div class="mo-vide">Météo indisponible : ' +
        ((e && e.message) || 'erreur réseau') + '</div>';
    }).then(function () {
      el.btnMeteo.classList.remove('is-busy');
    });
  }
  function fermerMeteo() {
    el.meteo.hidden = true;
    el.btnMeteo.classList.remove('is-on');
  }
  /* On nomme le lieu par l aerodrome le plus proche du centre : c est
     le seul repere dont on dispose sans appeler un service de plus. */
  function lieuTexte() {
    if (typeof AERODROMES === 'undefined' || !window.AVIONS) return null;
    var c = map.getCenter(), best = null, bd = Infinity;
    AERODROMES.forEach(function (a) {
      var d = window.AVIONS.distanceNM(c.lat, c.lng, a.y, a.x);
      if (d < bd) { bd = d; best = a; }
    });
    if (!best || bd > 60) return 'Au centre de la carte';
    return bd < 6 ? best.n + ' (' + best.c + ')'
                  : 'Près de ' + best.n + ' (' + best.c + ', ' + Math.round(bd) + ' NM)';
  }

  function peindreCredit() {
    if (!srcId) return;
    var t = SOURCES[srcId].credit;
    if (window.AVIATION && window.AVIONS && window.AVIATION.carteActive()) {
      t += ' ' + window.AVIONS.CREDIT;
    }
    el.credit.textContent = t + ' Version ' + VERSION + '.';
  }

  /* ------------------------------------------------------------------
     Commandes
     ------------------------------------------------------------------ */
  function wire() {
    el.btnPlay.addEventListener('click', function () { setPlaying(!playing); });

    el.scrub.addEventListener('input', function () {
      scrubbing = true;
      setPlaying(false);
      render(parseInt(el.scrub.value, 10));
    });
    el.scrub.addEventListener('change', function () { scrubbing = false; });

    el.opacity.addEventListener('input', function () {
      opa = parseInt(el.opacity.value, 10) / 100;
      remember('opa', opa);
      var f = frames[cur];
      if (f && f.layers) f.layers.forEach(function (l) { l.setOpacity(opa); });
    });

    document.querySelectorAll('.seg-b[data-src]').forEach(function (b) {
      b.addEventListener('click', function () {
        if (b.dataset.src === srcId || busy) return;
        load(b.dataset.src, false, true);
      });
    });
    document.querySelectorAll('.seg-b[data-vitesse]').forEach(function (b) {
      b.addEventListener('click', function () {
        reglerVitesse(parseInt(b.dataset.vitesse, 10), true);
      });
    });

    el.btnLegend.addEventListener('click', function () {
      var open = el.legend.hidden;
      if (open) fermerMeteo();
      el.legend.hidden = !open;
      el.btnLegend.classList.toggle('is-on', open);
    });
    el.legendClose.addEventListener('click', function () {
      el.legend.hidden = true;
      el.btnLegend.classList.remove('is-on');
    });

    el.btnAero.addEventListener('click', function () {
      aeroOn = !aeroOn;
      remember('aero', aeroOn);
      el.btnAero.classList.toggle('is-on', aeroOn);
      if (!aeroLayer) return;
      if (aeroOn) { aeroLayer.addTo(map); refreshAeroLabels(); }
      else map.removeLayer(aeroLayer);
    });

    window.addEventListener('resize', function () {
      measureDock();
      if (aeroLayer) refreshAeroLabels();
    });
    window.addEventListener('orientationchange', function () { setTimeout(measureDock, 300); });

    el.btnMet.addEventListener('click', basculerMet);
    el.btnLocate.addEventListener('click', locate);
    el.btnRefresh.addEventListener('click', function () {
      load(srcId);
      if (metOn) chargerMetars(true);
      chargerPrevision(true);
    });

    /* ---- aviation : le scope, les avions sur la carte ---- */
    el.btnScope.addEventListener('click', function () {
      if (!window.AVIATION) return;
      fermerMeteo();
      el.legend.hidden = true;
      el.btnLegend.classList.remove('is-on');
      window.AVIATION.ouvrirScope();
    });
    el.btnAvions.addEventListener('click', function () {
      if (!window.AVIATION) return;
      var on = window.AVIATION.basculerCarte();
      el.btnAvions.classList.toggle('is-on', on);
      peindreCredit();
    });

    /* ---- meteo du lieu ---- */
    el.btnMeteo.addEventListener('click', function () {
      if (!el.meteo.hidden) { fermerMeteo(); return; }
      el.legend.hidden = true;
      el.btnLegend.classList.remove('is-on');
      el.meteo.hidden = false;
      el.btnMeteo.classList.add('is-on');
      chargerMeteo();
    });
    el.meteoClose.addEventListener('click', fermerMeteo);

    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && window.AVIATION && window.AVIATION.estScope()) {
        window.AVIATION.fermerScope(); return;
      }
      if (e.key === ' ') { e.preventDefault(); setPlaying(!playing); }
      if (e.key === 'ArrowLeft')  { setPlaying(false); render(Math.max(0, cur - 1)); }
      if (e.key === 'ArrowRight') { setPlaying(false); render(Math.min(frames.length - 1, cur + 1)); }
    });

    /* Retour a l ecran : si la donnee a vieilli, on la recharge. */
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState !== 'visible') return;
      if (Date.now() - lastFetchOk > 3 * 60 * 1000) load(srcId, true);
      if (metOn && Date.now() - metAt > 8 * 60 * 1000) chargerMetars(true);
      if (Date.now() - prevAt > 30 * 60 * 1000) chargerPrevision(true);
      paintHud();
    });

    refreshTimer = setInterval(function () {
      if (document.visibilityState === 'visible') {
        var voulue = recall('src', 'canada');
        load(SOURCES[voulue] ? voulue : srcId, true);
        if (metOn) chargerMetars(true);
        if (Date.now() - prevAt > 30 * 60 * 1000) chargerPrevision(true);
      }
      paintHud();
    }, REFRESH);

    setInterval(paintHud, 30000);
  }

  /* ------------------------------------------------------------------
     Depart
     ------------------------------------------------------------------ */
  function start() {
    srcId  = recall('src', 'canada');
    if (!SOURCES[srcId]) srcId = 'canada';
    opa    = recall('opa', 0.8);
    aeroOn = recall('aero', true);
    metOn  = recall('met', false);
    el.opacity.value = Math.round(opa * 100);
    el.btnMet.classList.toggle('is-on', metOn);
    reglerVitesse(parseInt(recall('vitesse2', 2), 10), false);

    buildMap();
    buildAero();
    wire();
    if (window.LISSAGE) {
      /* un navigateur qui refuse la lecture des pixels : tuiles brutes */
      window.LISSAGE.surPanne(function () {
        unmountAll();
        if (cur >= 0) render(cur);
      });
    }
    if (window.AVIATION) {
      window.AVIATION.init(map, {
        toast: toast,
        surFermetureScope: function () {
          /* le zoom du scope est fractionnaire ; la carte reprend un cran
             entier pour que les tuiles redeviennent nettes */
          map.setZoom(Math.round(map.getZoom()), { animate: false });
          measureDock();
          paintHud();
        }
      });
      if (window.AVIATION.rappel('carte', false)) {
        window.AVIATION.basculerCarte();
        el.btnAvions.classList.add('is-on');
      }
    }
    measureDock();
    setPlaying(true);

    var first = srcId;
    srcId = null;           /* force le montage complet au premier chargement */
    load(first);
    if (metOn) chargerMetars(true);
    chargerPrevision(true);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start);
  } else {
    start();
  }
})();
