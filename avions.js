/* =====================================================================
   AVIONS - trafic aerien en direct (ADS-B)

   Source : AvioADSB (avioadsb.org), reseau communautaire de recepteurs.
   Libre, sans cle, et -- c est la raison du choix -- le SEUL service de
   positions en direct qui autorise l appel depuis un navigateur.
   Mesure le 2026-12-28 : adsb.fi, adsb.lol et OpenSky repondent bien en
   ligne de commande mais n envoient aucun en-tete CORS ; airplanes.live
   et adsb.one exigent desormais une cle. Les relais publics essayes
   (allorigins, codetabs) ont rendu 500, 521 et 522 au premier essai.

   Ce que ca impose, et qui dicte tout le module :
     - rayon maximal 100 NM sur le palier anonyme ;
     - un appel toutes les 10 secondes au plus ;
     - 100 appels par jour, comptes PAR RESEAU et non par appareil.

   D ou le parti pris : on appelle peu, et on calcule beaucoup. Entre
   deux appels, chaque avion avance seul a sa vitesse sol et sur sa
   route -- c est l estime, le meme calcul qu un navigateur aerien fait
   a la main. L ecran bouge a 60 images par seconde avec six appels par
   minute, et le budget du jour tient.

   Donnees sous licence CC BY-NC 4.0, attribution a avioadsb.org.
   Aucune donnee personnelle ne sort d ici : seules des coordonnees.
   ===================================================================== */
window.AVIONS = (function () {
  'use strict';

  var API        = 'https://avioadsb.org/v1/point/';
  var DB         = 'https://api.adsbdb.com/v0/';
  var RAYON_MAX  = 100;            /* NM, palier anonyme */
  var ENTRE_DEUX = 10500;          /* ms minimum entre deux appels */
  var DELAI      = 15000;          /* ms avant d abandonner un appel */
  var OUBLI      = 90000;          /* ms avant d oublier un avion disparu */
  var TRACE_MAX  = 60;             /* points de trace gardes par avion */
  var TRACE_MS   = 6 * 60 * 1000;  /* duree de la trace */

  /* Couleurs par tranche d altitude. Convention de lecture : plus c est
     chaud, plus c est bas -- donc plus c est pres de vous. */
  var BANDES = [
    { max: 0,      c: '#8b99ab', nom: 'au sol' },
    { max: 3000,   c: '#ff7a3d', nom: 'moins de 3 000 pi' },
    { max: 10000,  c: '#ffc53d', nom: '3 000 a 10 000 pi' },
    { max: 20000,  c: '#5fe07a', nom: '10 000 a 20 000 pi' },
    { max: 30000,  c: '#36c3ff', nom: '20 000 a 30 000 pi' },
    { max: 99999,  c: '#a88cff', nom: 'plus de 30 000 pi' }
  ];

  /* Categorie d emetteur ADS-B, telle que definie par l OACI. */
  var CATEGORIES = {
    A0: 'aucune information', A1: 'avion léger', A2: 'avion de moins de 34 t',
    A3: 'avion de ligne', A4: 'gros porteur à forte turbulence de sillage',
    A5: 'très gros porteur', A6: 'avion à hautes performances',
    A7: 'hélicoptère',
    B0: 'aucune information', B1: 'planeur', B2: 'ballon ou dirigeable',
    B3: 'parachutiste', B4: 'ultraléger', B6: 'drone',
    B7: 'fusée ou engin spatial',
    C0: 'véhicule au sol', C1: 'véhicule d’urgence au sol',
    C2: 'véhicule de service au sol', C3: 'obstacle fixe'
  };

  /* Codes transpondeur qui veulent dire quelque chose de grave. */
  var SQUAWKS = {
    '7500': 'Détournement',
    '7600': 'Panne de radio',
    '7700': 'Urgence à bord'
  };
  var URGENCES = {
    general: 'urgence générale', lifeguard: 'vol sanitaire',
    minfuel: 'carburant minimal', nordo: 'sans radio',
    unlawful: 'intervention illicite', downed: 'aéronef accidenté'
  };

  /* ------------------------------------------------------------------
     Etat du module
     ------------------------------------------------------------------ */
  var flotte   = {};      /* hex -> avion, avec sa trace */
  /* Le dernier appel survit au rechargement de la page : la limite du
     service est d un appel par dix secondes, et un rechargement n y
     change rien (429 constate au premier essai, 2026-12-28). */
  var dernier  = 0;
  try { dernier = parseInt(localStorage.getItem('radar.av.dernierAppel') || '0', 10) || 0; }
  catch (e) {}
  var enCours  = false;
  var reste    = null;    /* appels restants aujourd hui, lus dans l en-tete */
  var repos    = 0;       /* ms : mise au repos demandee par le service */
  var derniereErreur = null;
  var cacheFiche = {};    /* hex ou indicatif -> complement adsbdb */

  /* ------------------------------------------------------------------
     Petits calculs de navigation
     ------------------------------------------------------------------ */
  var R_TERRE_NM = 3440.065;
  function rad(d) { return d * Math.PI / 180; }
  function deg(r) { return r * 180 / Math.PI; }

  /* Distance en milles nautiques entre deux points (haversine). */
  function distanceNM(lat1, lon1, lat2, lon2) {
    var dLat = rad(lat2 - lat1), dLon = rad(lon2 - lon1);
    var a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
            Math.cos(rad(lat1)) * Math.cos(rad(lat2)) *
            Math.sin(dLon / 2) * Math.sin(dLon / 2);
    return 2 * R_TERRE_NM * Math.asin(Math.min(1, Math.sqrt(a)));
  }

  /* Relevement vrai, en degres depuis le nord. */
  function relevement(lat1, lon1, lat2, lon2) {
    var dLon = rad(lon2 - lon1);
    var y = Math.sin(dLon) * Math.cos(rad(lat2));
    var x = Math.cos(rad(lat1)) * Math.sin(rad(lat2)) -
            Math.sin(rad(lat1)) * Math.cos(rad(lat2)) * Math.cos(dLon);
    return (deg(Math.atan2(y, x)) + 360) % 360;
  }

  /* Avance un point de d milles nautiques sur une route donnee.
     Approximation plane : a moins de 100 NM, l ecart est sous le metre. */
  function avancer(lat, lon, routeDeg, d) {
    var r = rad(routeDeg);
    var dLat = d * Math.cos(r) / 60;
    var cosLat = Math.cos(rad(lat));
    var dLon = Math.abs(cosLat) < 1e-6 ? 0 : d * Math.sin(r) / 60 / cosLat;
    return [lat + dLat, lon + dLon];
  }

  function nb(x) { return typeof x === 'number' && !isNaN(x); }

  /* ------------------------------------------------------------------
     Lecture d un enregistrement brut
     ------------------------------------------------------------------ */
  function altitude(a) {
    if (a.alt_baro === 'ground') return 0;
    if (nb(a.alt_baro)) return a.alt_baro;
    if (nb(a.alt_geom)) return a.alt_geom;
    return null;
  }
  function auSol(a) {
    return a.alt_baro === 'ground' || (nb(a.alt_baro) && a.alt_baro < 75);
  }

  function bande(alt, sol) {
    if (sol) return BANDES[0];
    if (!nb(alt)) return BANDES[0];
    for (var i = 1; i < BANDES.length; i++) if (alt < BANDES[i].max) return BANDES[i];
    return BANDES[BANDES.length - 1];
  }

  /* Un indicatif ADS-B arrive complete d espaces : "ACA302  ". */
  function indicatif(a) {
    var f = (a.flight || '').trim();
    return f || null;
  }

  /* Le nom le plus parlant dont on dispose, dans cet ordre :
     l indicatif de vol, sinon l immatriculation, sinon l adresse OACI. */
  function nom(a) {
    return indicatif(a) || (a.r || '').trim() || (a.hex || '').toUpperCase();
  }

  function normaliser(a, recuAt, nowApi) {
    if (!nb(a.lat) || !nb(a.lon)) return null;

    var sol = auSol(a);
    var alt = altitude(a);
    /* seen_pos : age de la position, en secondes, au moment ou le service
       a compose sa reponse. On repart de la pour l estime. */
    var agePos = nb(a.seen_pos) ? a.seen_pos : (nb(a.seen) ? a.seen : 0);

    return {
      hex:     (a.hex || '').toLowerCase(),
      nom:     nom(a),
      vol:     indicatif(a),
      imm:     (a.r || '').trim() || null,
      type:    (a.t || '').trim() || null,
      modele:  (a.desc || '').trim() || null,
      exploitant: (a.ownOp || '').trim() || null,
      annee:   (a.year || '').trim() || null,
      categorie: a.category || null,
      sol:     sol,
      alt:     alt,
      altGeo:  nb(a.alt_geom) ? a.alt_geom : null,
      altSel:  nb(a.nav_altitude_mcp) ? a.nav_altitude_mcp : null,
      qnh:     nb(a.nav_qnh) ? a.nav_qnh : null,
      vs:      nb(a.baro_rate) ? a.baro_rate : (nb(a.geom_rate) ? a.geom_rate : null),
      gs:      nb(a.gs) ? a.gs : null,
      ias:     nb(a.ias) ? a.ias : null,
      tas:     nb(a.tas) ? a.tas : null,
      mach:    nb(a.mach) ? a.mach : null,
      route:   nb(a.track) ? a.track : null,
      cap:     nb(a.true_heading) ? a.true_heading
               : (nb(a.mag_heading) ? a.mag_heading : null),
      roulis:  nb(a.roll) ? a.roll : null,
      ventDir: nb(a.wd) ? a.wd : null,
      ventKt:  nb(a.ws) ? a.ws : null,
      oat:     nb(a.oat) ? a.oat : null,
      squawk:  a.squawk || null,
      urgence: (a.emergency && a.emergency !== 'none') ? a.emergency : null,
      mlat:    !!(a.mlat && a.mlat.length),
      /* position de reference et instant exact auquel elle valait */
      lat0: a.lat, lon0: a.lon,
      t0:   recuAt - agePos * 1000,
      vu:   recuAt
    };
  }

  /* ------------------------------------------------------------------
     Appel au service
     ------------------------------------------------------------------ */
  function pret() {
    if (enCours) return false;
    if (repos && Date.now() < repos) return false;
    return Date.now() - dernier >= ENTRE_DEUX;
  }

  function charger(lat, lon, rayonNM) {
    if (enCours) return Promise.resolve(null);
    if (repos && Date.now() < repos) {
      return Promise.reject(new Error('service au repos'));
    }
    enCours = true;

    var r = Math.max(5, Math.min(RAYON_MAX, Math.ceil(rayonNM)));
    var url = API + lat.toFixed(4) + '/' + lon.toFixed(4) + '/' + r;

    var ctl = (typeof AbortController === 'function') ? new AbortController() : null;
    var minuteur = ctl ? setTimeout(function () { ctl.abort(); }, DELAI) : null;
    var opts = ctl ? { cache: 'no-store', signal: ctl.signal } : { cache: 'no-store' };

    return fetch(url, opts).then(function (rep) {
      if (minuteur) clearTimeout(minuteur);

      /* Le service expose son compteur : on le lit pour savoir quand
         lever le pied, plutot que d attendre le refus. */
      var rl = rep.headers.get('X-RateLimit-Remaining');
      if (rl !== null && rl !== '') reste = parseInt(rl, 10);

      if (rep.status === 429) {
        var ra = parseInt(rep.headers.get('Retry-After') || '30', 10);
        repos = Date.now() + (isNaN(ra) ? 30 : ra) * 1000;
        throw new Error('trop d’appels, reprise dans ' + Math.ceil((repos - Date.now()) / 1000) + ' s');
      }
      if (!rep.ok) throw new Error('AvioADSB ' + rep.status);
      return rep.json();
    }, function (e) {
      if (minuteur) clearTimeout(minuteur);
      throw new Error(e && e.name === 'AbortError' ? 'délai dépassé' : 'réseau');
    }).then(function (j) {
      var recuAt = Date.now();
      var liste = (j && j.ac) || [];
      var vus = {};

      liste.forEach(function (brut) {
        var a = normaliser(brut, recuAt, j.now);
        if (!a) return;
        vus[a.hex] = true;
        var old = flotte[a.hex];
        if (old) {
          a.trace = old.trace || [];
          a.complement = old.complement;
        } else {
          a.trace = [];
        }
        /* la trace garde la position RECUE, jamais la position estimee */
        var der = a.trace[a.trace.length - 1];
        if (!der || der[2] !== a.t0) {
          a.trace.push([a.lat0, a.lon0, a.t0]);
          while (a.trace.length > TRACE_MAX ||
                 (a.trace.length > 2 && recuAt - a.trace[0][2] > TRACE_MS)) {
            a.trace.shift();
          }
        }
        flotte[a.hex] = a;
      });

      /* Un avion qui sort du rayon ou qui se tait disparait de l ecran,
         mais pas tout de suite : une reponse incomplete ne doit pas
         faire clignoter la flotte entiere. */
      Object.keys(flotte).forEach(function (h) {
        if (!vus[h] && recuAt - flotte[h].vu > OUBLI) delete flotte[h];
      });

      dernier = recuAt;
      try { localStorage.setItem('radar.av.dernierAppel', String(recuAt)); } catch (e) {}
      repos = 0;
      derniereErreur = null;
      return { nombre: liste.length, recuAt: recuAt };
    }).catch(function (e) {
      derniereErreur = e && e.message ? e.message : 'erreur';
      throw e;
    }).then(function (v) {
      enCours = false;
      return v;
    }, function (e) {
      enCours = false;
      throw e;
    });
  }

  /* ------------------------------------------------------------------
     Estime : ou chaque avion se trouve MAINTENANT
     ------------------------------------------------------------------ */
  function positionA(a, t) {
    var dt = (t - a.t0) / 1000;                  /* secondes */
    if (!nb(a.gs) || !nb(a.route) || dt <= 0 || a.sol) {
      return [a.lat0, a.lon0, 0];
    }
    /* Au-dela d une minute sans nouvelle, l estime ne vaut plus rien :
       on la plafonne pour ne pas dessiner une fiction. */
    var dtMax = Math.min(dt, 75);
    var d = a.gs * dtMax / 3600;
    var p = avancer(a.lat0, a.lon0, a.route, d);
    return [p[0], p[1], dt];
  }

  /* La flotte telle qu elle est a l instant t, centree sur un point.
     Rend une liste triee du plus proche au plus loin. */
  function etat(centreLat, centreLon, rayonNM, t) {
    t = t || Date.now();
    var out = [];
    Object.keys(flotte).forEach(function (h) {
      var a = flotte[h];
      var p = positionA(a, t);
      var d = distanceNM(centreLat, centreLon, p[0], p[1]);
      if (rayonNM && d > rayonNM * 1.08) return;
      out.push({
        a: a, lat: p[0], lon: p[1], estime: p[2],
        dist: d, rel: relevement(centreLat, centreLon, p[0], p[1]),
        bande: bande(a.alt, a.sol),
        age: (t - a.t0) / 1000
      });
    });
    out.sort(function (x, y) { return x.dist - y.dist; });
    return out;
  }

  function parHex(h) { return flotte[h] || null; }
  function combien() { return Object.keys(flotte).length; }
  function vider() { flotte = {}; }

  /* ------------------------------------------------------------------
     Complement : compagnie, route et appareil
     adsbdb.com, libre, sans cle, et il autorise le navigateur.
     Interroge seulement quand on touche un avion : jamais en masse.
     ------------------------------------------------------------------ */
  function complement(a) {
    var cle = a.vol || a.hex;
    if (cacheFiche[cle]) return Promise.resolve(cacheFiche[cle]);
    if (!a.vol) return Promise.resolve(null);

    return fetch(DB + 'callsign/' + encodeURIComponent(a.vol), { cache: 'default' })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (j) {
        var fr = j && j.response && j.response.flightroute;
        if (!fr) { cacheFiche[cle] = null; return null; }
        var c = {
          compagnie: fr.airline && fr.airline.name || null,
          paysCompagnie: fr.airline && fr.airline.country || null,
          numero: fr.callsign_iata || null,
          depart: aeroport(fr.origin),
          arrivee: aeroport(fr.destination),
          escale: aeroport(fr.midpoint)
        };
        cacheFiche[cle] = c;
        if (flotte[a.hex]) flotte[a.hex].complement = c;
        return c;
      })
      .catch(function () { cacheFiche[cle] = null; return null; });
  }

  function aeroport(o) {
    if (!o) return null;
    return {
      code: o.iata_code || o.icao_code || null,
      oaci: o.icao_code || null,
      nom: o.name || null,
      ville: o.municipality || null,
      pays: o.country_name || null
    };
  }

  /* ------------------------------------------------------------------
     Mise en mots -- tout en francais, rien en jargon seul
     ------------------------------------------------------------------ */
  function altTexte(a) {
    if (a.sol) return 'au sol';
    if (!nb(a.alt)) return 'altitude inconnue';
    if (a.alt >= 18000) return 'FL' + Math.round(a.alt / 100);
    return milliers(Math.round(a.alt)) + ' pi';
  }

  function altCourt(a) {
    if (a.sol) return 'SOL';
    if (!nb(a.alt)) return '--';
    if (a.alt >= 18000) return 'FL' + Math.round(a.alt / 100);
    return String(Math.round(a.alt / 100) * 100 / 1000).replace('.', ',') + 'k';
  }

  function milliers(n) {
    return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
  }

  function vsTexte(a) {
    if (!nb(a.vs) || Math.abs(a.vs) < 100) return 'en palier';
    return (a.vs > 0 ? 'monte ' : 'descend ') + milliers(Math.abs(Math.round(a.vs / 50) * 50)) +
           ' pi/min';
  }
  function vsFleche(a) {
    if (!nb(a.vs) || Math.abs(a.vs) < 192) return '';
    return a.vs > 0 ? '↑' : '↓';
  }

  function capTexte(d) {
    if (!nb(d)) return '--';
    return ('00' + Math.round(d % 360)).slice(-3) + '°';
  }

  /* Le relevement dit en mots, parce que « au nord-est » se comprend
     plus vite que « 042 » quand on leve les yeux. */
  var ROSE = ['nord', 'nord-est', 'est', 'sud-est', 'sud', 'sud-ouest',
              'ouest', 'nord-ouest'];
  function relTexte(d) {
    if (!nb(d)) return '';
    return ROSE[Math.round(((d % 360) + 360) % 360 / 45) % 8];
  }
  /* « au nord », mais « à l est » : la preposition suit la voyelle. */
  function relAu(d) {
    var m = relTexte(d);
    if (!m) return '';
    return (/^[eo]/.test(m) ? 'à l’' : 'au ') + m;
  }
  function relVers(d) {
    var m = relTexte(d);
    if (!m) return '';
    return (/^[eo]/.test(m) ? 'vers l’' : 'vers le ') + m;
  }

  function distTexte(d) {
    if (d < 1) return (Math.round(d * 10) / 10).toFixed(1).replace('.', ',') + ' NM';
    if (d < 10) return (Math.round(d * 10) / 10).toFixed(1).replace('.', ',') + ' NM';
    return Math.round(d) + ' NM';
  }

  function vitesseTexte(a) {
    if (!nb(a.gs)) return '--';
    return Math.round(a.gs) + ' kt';
  }

  function categorieTexte(a) {
    return a.categorie ? (CATEGORIES[a.categorie] || null) : null;
  }

  function alerte(a) {
    if (a.urgence) return URGENCES[a.urgence] || a.urgence;
    if (a.squawk && SQUAWKS[a.squawk]) return SQUAWKS[a.squawk];
    return null;
  }

  /* ------------------------------------------------------------------
     Etat du service, pour le dire honnetement a l ecran
     ------------------------------------------------------------------ */
  function sante() {
    return {
      reste: reste,
      dernier: dernier,
      enCours: enCours,
      repos: repos > Date.now() ? repos : 0,
      erreur: derniereErreur,
      pret: pret()
    };
  }

  return {
    charger: charger, etat: etat, parHex: parHex, combien: combien,
    vider: vider, pret: pret, sante: sante, complement: complement,
    distanceNM: distanceNM, relevement: relevement, avancer: avancer,
    altTexte: altTexte, altCourt: altCourt, vsTexte: vsTexte,
    vsFleche: vsFleche, capTexte: capTexte, relTexte: relTexte,
    relAu: relAu, relVers: relVers,
    distTexte: distTexte, vitesseTexte: vitesseTexte,
    categorieTexte: categorieTexte, alerte: alerte, milliers: milliers,
    BANDES: BANDES, RAYON_MAX: RAYON_MAX,
    CREDIT: 'Trafic aérien : AvioADSB (avioadsb.org), réseau communautaire ' +
            'ADS-B, licence CC BY-NC 4.0. Compagnie et route : adsbdb.com.'
  };
})();
