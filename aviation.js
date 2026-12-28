/* =====================================================================
   AVIATION - les deux facons de regarder le trafic

   1. LE SCOPE. Un ecran de radar rond, comme celui de l objet qui a
      servi de modele : balayage tournant, cercles de distance en milles
      nautiques, rose des vents, et chaque appareil avec son indicatif,
      son altitude et son cap.

      Ce qu il a de plus que l objet : sous les avions, ce n est pas une
      carte morte, c est le radar meteo en direct. On voit l appareil ET
      la cellule qu il contourne. Les cercles sont a l echelle reelle,
      le rayon se change, et toucher un avion ouvre sa fiche complete.

   2. LA CARTE. Les memes avions poses sur la carte des precipitations
      telle qu elle est, a cote des aerodromes et des METAR.

      Les deux vues partagent le meme dessin et la meme flotte : un seul
      jeu de donnees, deux lectures.

   Entre deux appels au reseau -- six par minute au plus, voir avions.js
   -- chaque avion avance a l estime. L ecran tourne a la cadence de
   l appareil ; le reseau, lui, dort.
   ===================================================================== */
window.AVIATION = (function () {
  'use strict';

  var PERIODE_BALAI = 4000;    /* ms par tour de balayage */
  var REMANENCE     = 2600;    /* ms de persistance du blip apres le balai */
  var CADENCE_LISTE = 500;     /* ms entre deux reecritures de la liste */
  var RAYONS        = [10, 25, 50, 100];
  var VECTEUR_MIN   = 1;       /* minutes projetees devant l appareil */
  var PROCHE_NM     = 1.5;     /* « au-dessus de moi » */

  var map = null, hote = null;
  var cv = null, ctx = null, dpr = 1;
  var cvCarte = null, ctxCarte = null;

  var ouvert = false, surCarte = false;
  var anim = null, listeTimer = null, sondeTimer = null;
  var cote = 0, cx = 0, cy = 0, rayonPx = 0;
  var choisi = null;              /* hex de l avion selectionne */
  var maPos = null, veilleGPS = null;
  var balaiAngle = 0, peintA = {}, dernierCadre = 0;
  var cibles = [];                /* ce qui est dessine, pour le toucher */
  var derniereListe = 0, dernierSon = 0;
  var balaiOn = true, meteoSousScope = true;
  var zoomAvant = null;

  var el = {};

  /* ------------------------------------------------------------------
     Reglages gardes dans le navigateur (preferences seulement)
     ------------------------------------------------------------------ */
  function garde(k, v) {
    try { localStorage.setItem('radar.av.' + k, JSON.stringify(v)); } catch (e) {}
  }
  function rappel(k, d) {
    try {
      var v = localStorage.getItem('radar.av.' + k);
      return v === null ? d : JSON.parse(v);
    } catch (e) { return d; }
  }

  /* ------------------------------------------------------------------
     Mise en place
     ------------------------------------------------------------------ */
  function init(leafletMap, services) {
    map = leafletMap;
    hote = services || {};
    ['scope', 'scope-cv', 'scope-head', 'scope-rayon', 'scope-liste',
     'scope-fiche', 'scope-nb', 'scope-etat', 'scope-range', 'scope-dessus',
     'scope-fermer', 'scope-moi', 'scope-balai', 'scope-meteo', 'scope-horloge',
     'av-cv'
    ].forEach(function (id) {
      el[id.replace(/-(\w)/g, function (m, c) { return c.toUpperCase(); })] =
        document.getElementById(id);
    });

    cv = el.scopeCv; ctx = cv.getContext('2d');
    cvCarte = el.avCv; ctxCarte = cvCarte.getContext('2d');

    balaiOn = rappel('balai', true);
    meteoSousScope = rappel('meteoScope', true);

    cabler();
  }

  function cabler() {
    el.scopeFermer.addEventListener('click', fermerScope);
    el.scopeMoi.addEventListener('click', recentrer);

    el.scopeBalai.addEventListener('click', function () {
      balaiOn = !balaiOn;
      garde('balai', balaiOn);
      el.scopeBalai.classList.toggle('is-on', balaiOn);
    });
    el.scopeMeteo.addEventListener('click', function () {
      meteoSousScope = !meteoSousScope;
      garde('meteoScope', meteoSousScope);
      el.scopeMeteo.classList.toggle('is-on', meteoSousScope);
      appliquerMeteo();
    });

    el.scopeRange.addEventListener('click', function (e) {
      var b = e.target.closest('[data-nm]');
      if (!b) return;
      reglerRayon(parseInt(b.dataset.nm, 10));
    });

    el.scopeListe.addEventListener('click', function (e) {
      var r = e.target.closest('[data-hex]');
      if (!r) return;
      selectionner(r.dataset.hex, true);
    });

    /* Aucun des deux canevas ne prend le toucher : ils recouvrent la
       carte, et la carte doit rester glissable. Le clic arrive par
       Leaflet, en coordonnees du conteneur -- les memes que le canevas. */
    map.on('click', function (e) {
      if (!ouvert && !surCarte) return;
      toucher(e.containerPoint.x, e.containerPoint.y);
    });
    map.on('move zoom', function () {
      if (surCarte && !ouvert) dessinerSurCarte();
    });

    window.addEventListener('resize', function () {
      if (ouvert) poser(); else if (surCarte) dimensionnerCarte();
    });
    window.addEventListener('orientationchange', function () {
      if (ouvert) setTimeout(poser, 320);
    });
    document.addEventListener('visibilitychange', function () {
      /* Rien ne sert d appeler le reseau pour un ecran que personne ne
         regarde, et le budget du jour est de cent appels. */
      if (document.visibilityState === 'visible') { sonder(true); boucler(); }
      else arreterBoucle();
    });
  }

  /* ------------------------------------------------------------------
     Les avions sur la carte des precipitations
     ------------------------------------------------------------------ */
  function basculerCarte() {
    surCarte = !surCarte;
    garde('carte', surCarte);
    cvCarte.classList.toggle('is-on', surCarte);
    if (surCarte) {
      dimensionnerCarte();
      sonder(false);
      boucler();
      if (hote.toast) hote.toast('Trafic aérien en direct');
    } else {
      effacerCarte();
      if (!ouvert) arreterBoucle();
    }
    return surCarte;
  }
  function carteActive() { return surCarte; }

  function dimensionnerCarte() {
    var w = window.innerWidth, h = window.innerHeight;
    dpr = Math.min(window.devicePixelRatio || 1, 2.5);
    cvCarte.width = Math.round(w * dpr);
    cvCarte.height = Math.round(h * dpr);
    cvCarte.style.width = w + 'px';
    cvCarte.style.height = h + 'px';
  }
  function effacerCarte() {
    ctxCarte.setTransform(1, 0, 0, 1, 0, 0);
    ctxCarte.clearRect(0, 0, cvCarte.width, cvCarte.height);
  }

  /* ------------------------------------------------------------------
     Le scope
     ------------------------------------------------------------------ */
  function ouvrirScope() {
    if (ouvert) return;
    ouvert = true;
    el.scope.hidden = false;
    document.body.classList.add('is-scope');
    el.scopeBalai.classList.toggle('is-on', balaiOn);
    el.scopeMeteo.classList.toggle('is-on', meteoSousScope);
    /* Les avions de la carte plate s effacent : sinon leur dernier dessin
       reste fige sous le scope et chaque appareil apparait deux fois. */
    effacerCarte();

    /* Le zoom doit pouvoir tomber juste entre deux crans, sinon le
       cercle exterieur ne vaut jamais exactement le rayon affiche. */
    zoomAvant = { snap: map.options.zoomSnap, delta: map.options.zoomDelta };
    map.options.zoomSnap = 0;
    map.options.zoomDelta = 0.5;

    poser();
    appliquerMeteo();
    if (maPos) map.setView(maPos, map.getZoom(), { animate: false });
    reglerRayon(rappel('rayon', 50));
    suivreGPS();
    sonder(false);
    boucler();
  }

  function fermerScope() {
    if (!ouvert) return;
    ouvert = false;
    el.scope.hidden = true;
    document.body.classList.remove('is-scope');
    choisi = null;
    el.scopeFiche.hidden = true;

    if (zoomAvant) {
      map.options.zoomSnap = zoomAvant.snap;
      map.options.zoomDelta = zoomAvant.delta;
      zoomAvant = null;
    }
    var m = document.getElementById('map');
    m.classList.remove('scope-rond');
    m.style.cssText = '';
    map.invalidateSize({ animate: false });
    retablirMeteo();
    if (!surCarte) arreterBoucle();
    else dimensionnerCarte();
    if (hote.surFermetureScope) hote.surFermetureScope();
  }

  function estScope() { return ouvert; }

  /* Place le carre du scope et y recadre la carte. Le centre du cercle
     est le centre de la carte : c est ce qui rend les cercles justes. */
  function poser() {
    var w = window.innerWidth, h = window.innerHeight;
    var cs = getComputedStyle(document.documentElement);
    var sTop = parseFloat(cs.getPropertyValue('--safe-t')) || 0;
    var sBot = parseFloat(cs.getPropertyValue('--safe-b')) || 0;

    var hautUtile = el.scopeHead.offsetHeight + 8;
    var basUtile  = el.scopeRayon.offsetHeight + 8;
    var listeMin  = w < 420 ? 128 : 150;
    var dispo = h - sTop - sBot - hautUtile - basUtile - listeMin - 16;

    cote = Math.max(220, Math.min(w - 16, dispo));
    var gauche = Math.round((w - cote) / 2);
    var haut = Math.round(sTop + hautUtile + 8);

    var m = document.getElementById('map');
    m.classList.add('scope-rond');
    /* « inset:auto » doit venir AVANT left et top : ecrit apres, il les
       remet a zero (constate dans Chrome le 2026-12-28). */
    m.style.cssText = 'position:fixed;inset:auto;left:' + gauche + 'px;top:' + haut +
      'px;width:' + cote + 'px;height:' + cote + 'px;' +
      'border-radius:50%;overflow:hidden';
    map.invalidateSize({ animate: false });

    dpr = Math.min(window.devicePixelRatio || 1, 2.5);
    cv.width = Math.round(cote * dpr);
    cv.height = Math.round(cote * dpr);
    cv.style.cssText = 'left:' + gauche + 'px;top:' + haut + 'px;width:' +
      cote + 'px;height:' + cote + 'px';

    cx = cote / 2; cy = cote / 2;
    rayonPx = cote / 2 - 2;

    el.scopeListe.style.top = (haut + cote + el.scopeRayon.offsetHeight + 16) + 'px';
    el.scopeRayon.style.top = (haut + cote + 8) + 'px';
  }

  /* ------------------------------------------------------------------
     Rayon : on regle le zoom pour que le cercle vaille le rayon demande
     ------------------------------------------------------------------ */
  function metresParPixel(zoom, lat) {
    return 40075016.686 * Math.cos(lat * Math.PI / 180) / (256 * Math.pow(2, zoom));
  }

  /* Rayon reellement couvert par le cercle, quel que soit le zoom.
     C est lui qui fait foi : si on pince, l affichage suit. */
  function rayonActuel() {
    if (!map || !rayonPx) return 50;
    var mpp = metresParPixel(map.getZoom(), map.getCenter().lat);
    return rayonPx * mpp / 1852;
  }

  function reglerRayon(nm) {
    var lat = map.getCenter().lat;
    var mppVoulu = nm * 1852 / rayonPx;
    var z = Math.log2(40075016.686 * Math.cos(lat * Math.PI / 180) / (256 * mppVoulu));
    z = Math.max(map.getMinZoom(), Math.min(map.getMaxZoom(), z));
    map.setZoom(z, { animate: false });
    garde('rayon', nm);
    marquerRayon();
  }

  function marquerRayon() {
    var r = rayonActuel();
    var proche = RAYONS[0], ecart = Infinity;
    RAYONS.forEach(function (n) {
      var e = Math.abs(n - r);
      if (e < ecart) { ecart = e; proche = n; }
    });
    el.scopeRange.querySelectorAll('[data-nm]').forEach(function (b) {
      b.classList.toggle('is-on', parseInt(b.dataset.nm, 10) === proche && ecart < proche * 0.12);
    });
  }

  function recentrer() {
    if (!maPos) { suivreGPS(true); return; }
    map.setView(maPos, map.getZoom(), { animate: true });
  }

  function suivreGPS(bruyant) {
    if (veilleGPS !== null || !navigator.geolocation) {
      if (bruyant && hote.toast) hote.toast('Position non disponible');
      return;
    }
    veilleGPS = navigator.geolocation.watchPosition(function (p) {
      var neuf = !maPos;
      maPos = [p.coords.latitude, p.coords.longitude];
      if (neuf && ouvert) map.setView(maPos, map.getZoom(), { animate: false });
    }, function () {
      if (bruyant && hote.toast) hote.toast('Position refusée');
    }, { enableHighAccuracy: false, timeout: 12000, maximumAge: 60000 });
  }

  /* ------------------------------------------------------------------
     Meteo sous le scope
     ------------------------------------------------------------------ */
  function appliquerMeteo() {
    var m = document.getElementById('map');
    m.classList.toggle('sans-radar', !meteoSousScope);
  }
  function retablirMeteo() {
    document.getElementById('map').classList.remove('sans-radar');
  }

  /* ------------------------------------------------------------------
     Appel au reseau : rare, et seulement si quelqu un regarde
     ------------------------------------------------------------------ */
  function sonder(silencieux) {
    if (document.visibilityState !== 'visible') return;
    if (!ouvert && !surCarte) return;
    if (!window.AVIONS.pret()) return;

    var c = map.getCenter();
    var nm = ouvert ? Math.min(window.AVIONS.RAYON_MAX, Math.ceil(rayonActuel() * 1.15))
                    : rayonVue();

    window.AVIONS.charger(c.lat, c.lng, nm).then(function (r) {
      dernierSon = Date.now();
      if (r && !silencieux && hote.toast) {
        hote.toast(r.nombre + (r.nombre > 1 ? ' appareils' : ' appareil') +
                   ' dans ' + Math.round(nm) + ' NM');
      }
      peindreEtat();
    }).catch(function () { peindreEtat(); });
  }

  /* Sur la carte, on demande ce que la vue montre, plafonne a 100 NM. */
  function rayonVue() {
    var b = map.getBounds(), c = map.getCenter();
    var d = window.AVIONS.distanceNM(c.lat, c.lng, b.getNorth(), b.getEast());
    return Math.max(10, Math.min(window.AVIONS.RAYON_MAX, Math.ceil(d)));
  }

  function peindreEtat() {
    var s = window.AVIONS.sante();
    var txt, cls = 'sr-etat';
    if (s.erreur) { txt = s.erreur; cls += ' is-bad'; }
    else if (s.repos) { txt = 'au repos'; cls += ' is-warn'; }
    else if (s.reste !== null && s.reste <= 12) {
      txt = s.reste + ' appels restants'; cls += ' is-warn';
    } else if (s.dernier) {
      var age = Math.round((Date.now() - s.dernier) / 1000);
      txt = age < 12 ? 'en direct' : 'il y a ' + age + ' s';
      if (age > 45) cls += ' is-warn';
    } else txt = 'connexion';
    if (el.scopeEtat) { el.scopeEtat.className = cls; el.scopeEtat.textContent = txt; }
  }

  /* ------------------------------------------------------------------
     La boucle : dessin a la cadence de l ecran, reseau aux 11 secondes
     ------------------------------------------------------------------ */
  function boucler() {
    if (anim) return;
    clearInterval(sondeTimer);
    sondeTimer = setInterval(function () { sonder(true); }, 3000);
    var pas = function (t) {
      anim = requestAnimationFrame(pas);
      cadre(t);
    };
    anim = requestAnimationFrame(pas);
  }
  function arreterBoucle() {
    if (anim) cancelAnimationFrame(anim);
    anim = null;
    clearInterval(sondeTimer);
    sondeTimer = null;
  }

  function cadre(t) {
    var dt = dernierCadre ? t - dernierCadre : 16;
    dernierCadre = t;
    if (balaiOn) balaiAngle = (balaiAngle + 360 * dt / PERIODE_BALAI) % 360;

    if (ouvert) dessinerScope();
    if (surCarte && !ouvert) dessinerSurCarte();

    if (Date.now() - derniereListe > CADENCE_LISTE) {
      derniereListe = Date.now();
      if (ouvert) { ecrireListe(); peindreEtat(); marquerRayon(); horloge(); }
      majFiche();
    }
  }

  /* L heure reste sous les yeux meme quand le bandeau de la carte est
     masque par le scope : locale et Zulu, comme en vol. */
  function horloge() {
    if (!el.scopeHorloge) return;
    var d = new Date();
    function p2(n) { return (n < 10 ? '0' : '') + n; }
    el.scopeHorloge.textContent = p2(d.getHours()) + ':' + p2(d.getMinutes()) +
      ' / ' + p2(d.getUTCHours()) + p2(d.getUTCMinutes()) + 'Z';
  }

  /* ------------------------------------------------------------------
     Dessin du scope
     ------------------------------------------------------------------ */
  function dessinerScope() {
    var c = map.getCenter();
    var rNM = rayonActuel();
    var t = Date.now();
    var liste = window.AVIONS.etat(c.lat, c.lng, rNM * 1.05, t);

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cote, cote);

    fondScope();
    cerclesEtRose(rNM);
    if (balaiOn) balayage();

    cibles = [];
    liste.forEach(function (o) { avionScope(o, t); });
    etiquettes();
    marqueMoi();
    centreCroix();
    annoncerDessus(liste);
  }

  function fondScope() {
    /* Un voile tres leger qui assombrit les bords : l oeil va au centre
       sans que la carte en dessous devienne illisible. */
    var g = ctx.createRadialGradient(cx, cy, rayonPx * 0.55, cx, cy, rayonPx);
    g.addColorStop(0, 'rgba(4,10,14,0)');
    g.addColorStop(1, 'rgba(4,10,14,0.5)');
    ctx.fillStyle = g;
    ctx.beginPath(); ctx.arc(cx, cy, rayonPx, 0, 6.2832); ctx.fill();
  }

  function cerclesEtRose(rNM) {
    ctx.save();
    ctx.strokeStyle = 'rgba(110,235,180,0.26)';
    ctx.lineWidth = 1;
    ctx.font = '600 9.5px ui-monospace,Menlo,Consolas,monospace';
    ctx.textAlign = 'center';

    for (var i = 1; i <= 4; i++) {
      var r = rayonPx * i / 4;
      ctx.beginPath(); ctx.arc(cx, cy, r, 0, 6.2832);
      ctx.globalAlpha = i === 4 ? 1 : 0.62;
      ctx.stroke();
      if (i < 4 || true) {
        var nm = rNM * i / 4;
        var txt = (nm < 10 ? (Math.round(nm * 10) / 10).toFixed(1).replace('.', ',')
                           : String(Math.round(nm)));
        ctx.globalAlpha = 0.72;
        ctx.fillStyle = 'rgba(150,245,200,0.75)';
        ctx.fillText(txt, cx, cy - r + 11);
      }
    }
    ctx.globalAlpha = 1;

    /* graduations tous les 10 degres, marquees tous les 30 */
    ctx.strokeStyle = 'rgba(110,235,180,0.3)';
    for (var a = 0; a < 360; a += 10) {
      var gros = (a % 30 === 0);
      var L = gros ? 9 : 5;
      var rr = (a - 90) * Math.PI / 180;
      ctx.globalAlpha = gros ? 0.75 : 0.4;
      ctx.beginPath();
      ctx.moveTo(cx + Math.cos(rr) * (rayonPx - L), cy + Math.sin(rr) * (rayonPx - L));
      ctx.lineTo(cx + Math.cos(rr) * rayonPx, cy + Math.sin(rr) * rayonPx);
      ctx.stroke();
    }
    ctx.globalAlpha = 1;

    /* reticule nord-sud et est-ouest, discret */
    ctx.strokeStyle = 'rgba(110,235,180,0.16)';
    ctx.beginPath();
    ctx.moveTo(cx - rayonPx, cy); ctx.lineTo(cx + rayonPx, cy);
    ctx.moveTo(cx, cy - rayonPx); ctx.lineTo(cx, cy + rayonPx);
    ctx.stroke();

    /* les quatre points cardinaux */
    var lettres = [['N', 0], ['E', 90], ['S', 180], ['O', 270]];
    ctx.font = '700 12px ui-monospace,Menlo,Consolas,monospace';
    ctx.fillStyle = 'rgba(170,250,215,0.92)';
    ctx.textBaseline = 'middle';
    lettres.forEach(function (p) {
      var rr = (p[1] - 90) * Math.PI / 180;
      var x = cx + Math.cos(rr) * (rayonPx - 19);
      var y = cy + Math.sin(rr) * (rayonPx - 19);
      ctx.fillText(p[0], x, y);
    });
    ctx.restore();
  }

  function balayage() {
    ctx.save();
    ctx.globalCompositeOperation = 'lighter';
    var tranches = 46, large = 2.1;
    for (var i = 0; i < tranches; i++) {
      var a0 = balaiAngle - i * large;
      var alpha = 0.21 * Math.pow(1 - i / tranches, 2.1);
      if (alpha < 0.004) break;
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.arc(cx, cy, rayonPx,
              (a0 - large - 90) * Math.PI / 180, (a0 - 90) * Math.PI / 180);
      ctx.closePath();
      ctx.fillStyle = 'rgba(80,255,170,' + alpha.toFixed(4) + ')';
      ctx.fill();
    }
    /* l arete vive du balai */
    var rr = (balaiAngle - 90) * Math.PI / 180;
    var g = ctx.createLinearGradient(cx, cy, cx + Math.cos(rr) * rayonPx, cy + Math.sin(rr) * rayonPx);
    g.addColorStop(0, 'rgba(140,255,200,0.05)');
    g.addColorStop(1, 'rgba(190,255,225,0.55)');
    ctx.strokeStyle = g;
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.moveTo(cx, cy);
    ctx.lineTo(cx + Math.cos(rr) * rayonPx, cy + Math.sin(rr) * rayonPx);
    ctx.stroke();
    ctx.restore();
  }

  /* Un blip s allume au passage du balai puis s eteint doucement -- mais
     jamais au point de devenir illisible : on lit un ecran, on ne joue
     pas a l ancien. */
  function eclat(hex, relevementDeg) {
    if (!balaiOn) return 1;
    var ecart = ((balaiAngle - relevementDeg) % 360 + 360) % 360;
    if (ecart < 6) peintA[hex] = Date.now();
    var p = peintA[hex];
    if (!p) return 0.72;
    var age = Date.now() - p;
    if (age > REMANENCE) return 0.72;
    return 0.72 + 0.28 * (1 - age / REMANENCE);
  }

  function projeterScope(lat, lon) {
    var p = map.latLngToContainerPoint([lat, lon]);
    return [p.x, p.y];
  }

  function avionScope(o, t) {
    var p = projeterScope(o.lat, o.lon);
    var dx = p[0] - cx, dy = p[1] - cy;
    if (dx * dx + dy * dy > rayonPx * rayonPx) return;

    var a = o.a;
    var sel = (choisi === a.hex);
    var e = eclat(a.hex, o.rel);
    dessinerUn(ctx, p[0], p[1], o, e, sel, true);
    cibles.push({ hex: a.hex, x: p[0], y: p[1], o: o });
  }

  /* Le dessin d un appareil, partage par le scope et la carte. */
  function dessinerUn(g, x, y, o, eclatv, sel, avecTrace) {
    var a = o.a;
    var col = o.bande.c;
    var alerte = window.AVIONS.alerte(a);
    if (alerte) col = '#ff4d4d';
    if (sel) col = '#ffe14d';

    /* trace des dernieres minutes */
    if (avecTrace && a.trace && a.trace.length > 1 && (sel || a.trace.length > 2)) {
      g.save();
      g.strokeStyle = col;
      g.globalAlpha = sel ? 0.6 : 0.22;
      g.lineWidth = sel ? 1.6 : 1;
      g.beginPath();
      for (var i = 0; i < a.trace.length; i++) {
        var q = map.latLngToContainerPoint([a.trace[i][0], a.trace[i][1]]);
        if (i === 0) g.moveTo(q.x, q.y); else g.lineTo(q.x, q.y);
      }
      g.lineTo(x, y);
      g.stroke();
      g.restore();
    }

    /* vecteur : ou il sera dans une minute */
    if (!a.sol && typeof a.gs === 'number' && typeof a.route === 'number') {
      var dNM = a.gs * VECTEUR_MIN / 60;
      var av = window.AVIONS.avancer(o.lat, o.lon, a.route, dNM);
      var q2 = map.latLngToContainerPoint([av[0], av[1]]);
      g.save();
      g.strokeStyle = col;
      g.globalAlpha = 0.45 * eclatv;
      g.lineWidth = sel ? 1.8 : 1.2;
      g.beginPath(); g.moveTo(x, y); g.lineTo(q2.x, q2.y); g.stroke();
      g.restore();
    }

    g.save();
    g.translate(x, y);
    g.rotate((typeof a.route === 'number' ? a.route : 0) * Math.PI / 180);
    var s = sel ? 1.15 : 1;
    if (a.sol) s *= 0.78;
    g.scale(s, s);

    g.globalAlpha = eclatv;
    g.shadowColor = col;
    g.shadowBlur = sel ? 12 : (eclatv > 0.9 ? 9 : 4);
    g.fillStyle = col;
    g.strokeStyle = 'rgba(0,0,0,0.75)';
    g.lineWidth = 1.1;
    silhouette(g);
    g.stroke();
    g.fill();
    g.restore();

    if (sel) {
      g.save();
      g.strokeStyle = '#ffe14d';
      g.globalAlpha = 0.85;
      g.lineWidth = 1.2;
      g.beginPath(); g.arc(x, y, 17, 0, 6.2832); g.stroke();
      g.restore();
    }

    attente.push({ x: x, y: y, o: o, col: col, eclat: eclatv, sel: sel, alerte: alerte });
  }

  /* Silhouette vue de dessus, nez vers le haut. */
  function silhouette(g) {
    g.beginPath();
    g.moveTo(0, -8.4);
    g.lineTo(1.5, -3.6); g.lineTo(1.9, 0.4);
    g.lineTo(8.6, 3.0); g.lineTo(8.6, 4.4); g.lineTo(1.9, 2.9);
    g.lineTo(1.6, 6.2); g.lineTo(3.9, 8.0); g.lineTo(3.9, 9.0);
    g.lineTo(0, 7.9);
    g.lineTo(-3.9, 9.0); g.lineTo(-3.9, 8.0); g.lineTo(-1.6, 6.2);
    g.lineTo(-1.9, 2.9); g.lineTo(-8.6, 4.4); g.lineTo(-8.6, 3.0);
    g.lineTo(-1.9, 0.4); g.lineTo(-1.5, -3.6);
    g.closePath();
  }

  /* ------------------------------------------------------------------
     Les etiquettes passent en dernier, pour qu aucune ne soit recouverte
     ------------------------------------------------------------------ */
  var attente = [];
  function etiquettes() {
    var pris = [];
    var g = ctx;
    g.save();
    g.font = '700 10.5px ui-monospace,Menlo,Consolas,monospace';
    g.textBaseline = 'top';

    /* le selectionne d abord, puis les plus bas : ce sont les plus proches */
    attente.sort(function (p, q) {
      if (p.sel !== q.sel) return p.sel ? -1 : 1;
      return (p.o.a.alt || 99999) - (q.o.a.alt || 99999);
    });

    attente.forEach(function (p) {
      var a = p.o.a;
      var l1 = a.nom;
      var l2 = window.AVIONS.altCourt(a) + window.AVIONS.vsFleche(a) +
               (typeof a.gs === 'number' ? '  ' + Math.round(a.gs) : '');
      var w = Math.max(g.measureText(l1).width, g.measureText(l2).width) + 7;
      var h = 24;

      var essais = [
        [p.x + 13, p.y - 11], [p.x - 13 - w, p.y - 11],
        [p.x + 13, p.y + 6], [p.x - 13 - w, p.y + 6],
        [p.x - w / 2, p.y - 30], [p.x - w / 2, p.y + 15]
      ];
      var pos = null;
      for (var i = 0; i < essais.length && !pos; i++) {
        var r = { x: essais[i][0], y: essais[i][1], w: w, h: h };
        if (ouvert) {
          var ddx = r.x + w / 2 - cx, ddy = r.y + h / 2 - cy;
          if (ddx * ddx + ddy * ddy > (rayonPx - 4) * (rayonPx - 4)) continue;
        }
        var libre = true;
        for (var j = 0; j < pris.length; j++) {
          var q = pris[j];
          if (r.x < q.x + q.w && r.x + r.w > q.x && r.y < q.y + q.h && r.y + r.h > q.y) {
            libre = false; break;
          }
        }
        if (libre) pos = r;
      }
      if (!pos) return;
      pris.push(pos);

      g.globalAlpha = p.sel ? 1 : 0.55 + 0.45 * p.eclat;
      g.fillStyle = 'rgba(3,9,13,0.62)';
      arrondi(g, pos.x - 3, pos.y - 2, pos.w, pos.h, 3);
      g.fill();

      g.fillStyle = p.sel ? '#ffe14d' : '#dff5ea';
      g.fillText(l1, pos.x, pos.y);
      g.fillStyle = p.col;
      g.font = '500 9.5px ui-monospace,Menlo,Consolas,monospace';
      g.fillText(l2, pos.x, pos.y + 12);
      g.font = '700 10.5px ui-monospace,Menlo,Consolas,monospace';
    });
    g.restore();
    attente = [];
  }

  function arrondi(g, x, y, w, h, r) {
    g.beginPath();
    g.moveTo(x + r, y);
    g.lineTo(x + w - r, y); g.quadraticCurveTo(x + w, y, x + w, y + r);
    g.lineTo(x + w, y + h - r); g.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
    g.lineTo(x + r, y + h); g.quadraticCurveTo(x, y + h, x, y + h - r);
    g.lineTo(x, y + r); g.quadraticCurveTo(x, y, x + r, y);
    g.closePath();
  }

  function centreCroix() {
    ctx.save();
    ctx.strokeStyle = 'rgba(170,250,215,0.5)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(cx - 6, cy); ctx.lineTo(cx + 6, cy);
    ctx.moveTo(cx, cy - 6); ctx.lineTo(cx, cy + 6);
    ctx.stroke();
    ctx.restore();
  }

  function marqueMoi() {
    if (!maPos) return;
    var p = map.latLngToContainerPoint(maPos);
    var dx = p.x - cx, dy = p.y - cy;
    if (dx * dx + dy * dy > rayonPx * rayonPx) return;
    ctx.save();
    ctx.fillStyle = '#36c3ff';
    ctx.strokeStyle = '#fff';
    ctx.lineWidth = 2;
    ctx.shadowColor = 'rgba(54,195,255,0.9)';
    ctx.shadowBlur = 12;
    ctx.beginPath(); ctx.arc(p.x, p.y, 5, 0, 6.2832); ctx.fill(); ctx.stroke();
    ctx.restore();
  }

  /* ------------------------------------------------------------------
     Les avions sur la carte plate
     ------------------------------------------------------------------ */
  function dessinerSurCarte() {
    var b = map.getBounds(), c = map.getCenter();
    var t = Date.now();
    var liste = window.AVIONS.etat(c.lat, c.lng, 0, t);

    ctxCarte.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctxCarte.clearRect(0, 0, cvCarte.width, cvCarte.height);

    cibles = [];
    var g = ctxCarte;
    var sauve = ctx;
    liste.forEach(function (o) {
      if (!b.contains([o.lat, o.lon])) return;
      var p = map.latLngToContainerPoint([o.lat, o.lon]);
      dessinerUn(g, p.x, p.y, o, 1, choisi === o.a.hex, true);
      cibles.push({ hex: o.a.hex, x: p.x, y: p.y, o: o });
    });
    ctx = g; etiquettes(); ctx = sauve;
  }

  /* ------------------------------------------------------------------
     Toucher
     ------------------------------------------------------------------ */
  function plusProche(x, y, seuil) {
    var best = null, bd = seuil * seuil;
    cibles.forEach(function (c) {
      var dx = c.x - x, dy = c.y - y;
      var d = dx * dx + dy * dy;
      if (d < bd) { bd = d; best = c; }
    });
    return best;
  }

  function toucher(x, y) {
    var c = plusProche(x, y, 26);
    if (c) selectionner(c.hex, false);
    else { choisi = null; el.scopeFiche.hidden = true; }
  }

  function selectionner(hex, recadrer) {
    choisi = hex;
    var a = window.AVIONS.parHex(hex);
    if (!a) return;
    el.scopeFiche.hidden = false;
    majFiche();
    if (!a.complement) {
      window.AVIONS.complement(a).then(function () { majFiche(); });
    }
    if (recadrer && ouvert) {
      /* on ne deplace pas la carte : le scope est centre sur SA position
         a lui, pas sur l avion. On se contente de l allumer. */
      peintA[hex] = Date.now();
    }
  }

  /* ------------------------------------------------------------------
     La fiche de l appareil choisi
     ------------------------------------------------------------------ */
  function ligne(t, v) {
    if (v === null || v === undefined || v === '') return '';
    return '<tr><td>' + t + '</td><td>' + v + '</td></tr>';
  }

  function majFiche() {
    if (!choisi || el.scopeFiche.hidden) return;
    var a = window.AVIONS.parHex(choisi);
    if (!a) { el.scopeFiche.hidden = true; choisi = null; return; }

    var c = map.getCenter();
    var et = window.AVIONS.etat(c.lat, c.lng, 0, Date.now())
               .filter(function (o) { return o.a.hex === choisi; })[0];

    var A = window.AVIONS;
    var alerte = A.alerte(a);
    var k = a.complement || null;

    var titre = '<div class="fi-h"><b>' + a.nom + '</b>' +
      (a.vol && a.imm ? '<span>' + a.imm + '</span>' : '') +
      '<button class="fi-x" id="fi-x" aria-label="Fermer">&times;</button></div>';

    var sous = [];
    if (k && k.compagnie) sous.push(k.compagnie);
    else if (a.exploitant) sous.push(a.exploitant);
    if (a.modele) sous.push(a.modele);
    else if (a.type) sous.push(a.type);

    var route = '';
    if (k && (k.depart || k.arrivee)) {
      route = '<div class="fi-route">' +
        '<span>' + (k.depart ? (k.depart.code || '?') : '?') + '</span>' +
        '<i>' + (k.escale ? '→ ' + (k.escale.code || '') + ' ' : '') + '→</i>' +
        '<span>' + (k.arrivee ? (k.arrivee.code || '?') : '?') + '</span>' +
        '</div><div class="fi-villes">' +
        (k.depart && k.depart.ville ? k.depart.ville : '') +
        (k.arrivee && k.arrivee.ville ? ' · ' + k.arrivee.ville : '') +
        '</div>';
    }

    var t = '<table class="fi-t">';
    t += ligne('Altitude', A.altTexte(a) + (a.alt !== null && !a.sol ? '  <i>' + A.vsTexte(a) + '</i>' : ''));
    if (a.altSel !== null) t += ligne('Visée', A.milliers(a.altSel) + ' pi');
    t += ligne('Vitesse sol', A.vitesseTexte(a) +
      (a.mach ? '  <i>Mach ' + a.mach.toFixed(2).replace('.', ',') + '</i>' : ''));
    if (a.ias !== null) t += ligne('Vitesse indiquée', Math.round(a.ias) + ' kt');
    t += ligne('Route', A.capTexte(a.route) +
      (a.cap !== null && Math.abs(((a.cap - a.route) % 360 + 540) % 360 - 180) > 4
        ? '  <i>cap ' + A.capTexte(a.cap) + '</i>' : ''));
    if (et) {
      t += ligne('Distance', A.distTexte(et.dist) + '  <i>' + A.relAu(et.rel) +
        ', ' + A.capTexte(et.rel) + '</i>');
    }
    if (a.ventKt !== null) {
      t += ligne('Vent en vol', Math.round(a.ventKt) + ' kt du ' + A.capTexte(a.ventDir));
    }
    if (a.oat !== null) t += ligne('Air extérieur', Math.round(a.oat) + ' °C');
    if (a.squawk) t += ligne('Transpondeur', a.squawk);
    var cat = A.categorieTexte(a);
    if (cat) t += ligne('Catégorie', cat);
    if (a.annee) t += ligne('Année', a.annee);
    if (a.imm) t += ligne('Immatriculation', a.imm);
    t += ligne('Adresse OACI', a.hex.toUpperCase() + (a.mlat ? '  <i>multilatération</i>' : ''));
    t += '</table>';

    var age = et ? Math.round(et.age) : null;
    var pied = '<div class="fi-pied">' +
      (age !== null ? (age <= 3 ? 'position à l’instant'
        : 'position vue il y a ' + age + ' s, position estimée') : '') +
      '</div>';

    el.scopeFiche.innerHTML = titre +
      (sous.length ? '<div class="fi-sous">' + sous.join(' · ') + '</div>' : '') +
      (alerte ? '<div class="fi-alerte">' + alerte + '</div>' : '') +
      route + t + pied;

    var x = document.getElementById('fi-x');
    if (x) x.addEventListener('click', function () {
      el.scopeFiche.hidden = true; choisi = null;
    });
  }

  /* ------------------------------------------------------------------
     La liste des cibles, du plus proche au plus loin
     ------------------------------------------------------------------ */
  function ecrireListe() {
    var c = map.getCenter();
    var rNM = rayonActuel();
    var liste = window.AVIONS.etat(c.lat, c.lng, rNM, Date.now());
    var A = window.AVIONS;

    el.scopeNb.textContent = liste.length + (liste.length > 1 ? ' appareils' : ' appareil');

    if (!liste.length) {
      el.scopeListe.innerHTML = '<div class="sl-vide">Aucun appareil dans ' +
        Math.round(rNM) + ' NM. Le réseau est communautaire : la couverture ' +
        'est excellente près des grands axes, plus mince ailleurs.</div>';
      return;
    }

    var h = '<div class="sl-t"><span>Appareil</span><span>Alt</span>' +
            '<span>Vit</span><span>Dist</span></div>';
    liste.slice(0, 40).forEach(function (o) {
      var a = o.a;
      var al = A.alerte(a);
      h += '<div class="sl-r' + (choisi === a.hex ? ' is-on' : '') +
        (al ? ' is-alerte' : '') + '" data-hex="' + a.hex + '">' +
        '<span class="sl-n"><i style="background:' + o.bande.c + '"></i>' +
        '<b>' + a.nom + '</b>' + (a.type ? '<em>' + a.type + '</em>' : '') + '</span>' +
        '<span class="sl-a">' + A.altCourt(a) + A.vsFleche(a) + '</span>' +
        '<span class="sl-v">' + (typeof a.gs === 'number' ? Math.round(a.gs) : '--') + '</span>' +
        '<span class="sl-d">' + A.distTexte(o.dist) + '</span>' +
        '</div>';
    });
    el.scopeListe.innerHTML = h;
  }

  /* ------------------------------------------------------------------
     « Au-dessus de moi » : ce qu on voit en levant les yeux
     ------------------------------------------------------------------ */
  function annoncerDessus(liste) {
    if (!el.scopeDessus) return;
    if (!maPos) { el.scopeDessus.textContent = ''; return; }
    var A = window.AVIONS;
    var best = null;
    liste.forEach(function (o) {
      if (o.a.sol) return;
      var d = A.distanceNM(maPos[0], maPos[1], o.lat, o.lon);
      if (d <= PROCHE_NM && (!best || d < best.d)) best = { o: o, d: d };
    });
    if (!best) { el.scopeDessus.textContent = ''; el.scopeDessus.classList.remove('is-on'); return; }
    var a = best.o.a;
    el.scopeDessus.classList.add('is-on');
    el.scopeDessus.textContent = 'Au-dessus : ' + a.nom +
      (a.type ? ' (' + a.type + ')' : '') + ', ' + A.altTexte(a) +
      ', ' + A.relVers(a.route);
  }

  return {
    init: init,
    ouvrirScope: ouvrirScope, fermerScope: fermerScope, estScope: estScope,
    basculerCarte: basculerCarte, carteActive: carteActive,
    dimensionnerCarte: dimensionnerCarte,
    redessiner: function () { if (surCarte && !ouvert) dessinerSurCarte(); },
    rappel: rappel
  };
})();
