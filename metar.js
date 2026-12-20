/* =====================================================================
   METAR - observations d aerodrome
   Lecture et decodage des observations officielles, en francais.
   Source : NOAA, relayees par metar.vatsim.net (libre, sans cle, et le
   seul relais qui autorise l appel depuis un navigateur : les services
   d aviationweather.gov et de NAV CANADA le refusent).
   Le texte brut est toujours montre a cote du decodage : c est lui qui
   fait foi, le decodage n est qu une commodite.
   ===================================================================== */
window.METAR = (function () {
  'use strict';

  var URL_BASE = 'https://metar.vatsim.net/metar.php?id=';

  /* ---- vocabulaire officiel, traduit ---- */
  var TEMPS = {
    RA: 'pluie', SN: 'neige', DZ: 'bruine', SG: 'neige en grains',
    PL: 'granules de glace', GR: 'grêle', GS: 'grésil', IC: 'cristaux de glace',
    UP: 'précipitation indéterminée', FG: 'brouillard', BR: 'brume',
    HZ: 'brume sèche', FU: 'fumée', VA: 'cendres volcaniques',
    DU: 'poussière', SA: 'sable', PY: 'embruns', SQ: 'grain',
    FC: 'trombe', SS: 'tempête de sable', DS: 'tempête de poussière',
    PO: 'tourbillons de poussière'
  };
  var DESCRIPTEURS = {
    MI: 'mince', BC: 'bancs de', PR: 'partiel', DR: 'chasse basse',
    BL: 'chasse élevée', SH: 'averse de', TS: 'orage avec', FZ: 'verglaçante'
  };
  var COUVERTURE = {
    FEW: 'quelques nuages', SCT: 'nuages épars', BKN: 'nuages fragmentés',
    OVC: 'ciel couvert', VV: 'ciel invisible'
  };
  var CIEL_CLAIR = { SKC: 'ciel clair', CLR: 'ciel clair', NCD: 'ciel clair',
                     NSC: 'aucun nuage significatif' };

  /* ---- categories de conditions (seuils OACI/NAV CANADA) ---- */
  var CATS = {
    VFR:  { mot: 'Dégagé',      couleur: '#47d16c' },
    MVFR: { mot: 'Plafond bas', couleur: '#36c3ff' },
    IFR:  { mot: 'Bouché',      couleur: '#ff5a5a' },
    LIFR: { mot: 'Très bouché', couleur: '#d36bff' },
    NA:   { mot: 'Indéterminé', couleur: '#8b99ab' }
  };

  function nb(x) { return typeof x === 'number' && !isNaN(x); }

  /* ------------------------------------------------------------------
     Decodage
     ------------------------------------------------------------------ */
  function parse(brut) {
    var m = { brut: brut, nuages: [], temps: [] };
    var t = brut.replace(/=\s*$/, '').trim().split(/\s+/);
    var i = 0;
    if (/^(METAR|SPECI)$/.test(t[0])) { m.type = t[0]; i++; }
    m.station = t[i++];

    if (/^\d{6}Z$/.test(t[i])) {
      m.jour = +t[i].slice(0, 2);
      m.heureZ = t[i].slice(2, 6);
      m.date = dateDepuis(+t[i].slice(0, 2), +t[i].slice(2, 4), +t[i].slice(4, 6));
      i++;
    }

    var rmk = t.indexOf('RMK');
    var corps = t.slice(i, rmk < 0 ? t.length : rmk);

    for (var k = 0; k < corps.length; k++) {
      var j = corps[k];

      if (j === 'AUTO') { m.auto = true; continue; }
      if (j === 'COR')  { m.corrige = true; continue; }
      if (j === 'NIL' || j === 'CNL') { m.vide = true; continue; }

      var v = j.match(/^(\d{3}|VRB)(\d{2,3})(?:G(\d{2,3}))?(KT|MPS|KMH)$/);
      if (v) {
        var mult = v[4] === 'KT' ? 1 : (v[4] === 'MPS' ? 1.94384 : 0.539957);
        m.ventDir = v[1] === 'VRB' ? 'VRB' : +v[1];
        m.ventKt = Math.round(+v[2] * mult);
        if (v[3]) m.rafaleKt = Math.round(+v[3] * mult);
        continue;
      }
      if (/^\d{3}V\d{3}$/.test(j)) { m.ventVariable = j.replace('V', ' a '); continue; }

      if (j === 'CAVOK') { m.cavok = true; m.visSM = 10; continue; }

      /* visibilite en milles terrestres, forme "1 1/2SM" ou "6SM" ou "M1/4SM" */
      if (/^\d{1,2}$/.test(j) && k + 1 < corps.length && /^\d\/\dSM$/.test(corps[k + 1])) {
        var f = corps[k + 1].match(/^(\d)\/(\d)SM$/);
        m.visSM = +j + (+f[1] / +f[2]);
        m.visTexte = j + ' ' + corps[k + 1].replace('SM', '') + ' SM';
        k++; continue;
      }
      var s = j.match(/^(M)?(\d{1,2})(?:\/(\d))?SM$/) || j.match(/^(M)?(\d)\/(\d)SM$/);
      if (/SM$/.test(j) && s) {
        var val;
        if (s[3] && /^\d\/\d/.test(j.replace('M', ''))) val = +s[2] / +s[3];
        else if (s[3]) val = +s[2] + 1 / +s[3];
        else val = +s[2];
        m.visSM = val;
        m.visTexte = (s[1] ? 'moins de ' : '') + j.replace('SM', '') + ' SM';
        continue;
      }
      if (/^\d{4}$/.test(j)) {
        m.visM = +j;
        m.visSM = +j >= 9999 ? 10 : +j / 1609.34;
        continue;
      }

      var c = j.match(/^(FEW|SCT|BKN|OVC|VV)(\d{3}|\/{3})(CB|TCU)?$/);
      if (c) {
        m.nuages.push({
          type: c[1],
          pieds: c[2] === '///' ? null : +c[2] * 100,
          gros: c[3] || null
        });
        continue;
      }
      if (CIEL_CLAIR[j]) { m.cielClair = CIEL_CLAIR[j]; continue; }

      var tt = j.match(/^(M?\d{1,2})\/(M?\d{1,2})$/);
      if (tt) {
        m.temp = +tt[1].replace('M', '-');
        m.rosee = +tt[2].replace('M', '-');
        continue;
      }
      var a = j.match(/^A(\d{4})$/);
      if (a) { m.altimPo = +a[1] / 100; continue; }
      var q = j.match(/^Q(\d{3,4})$/);
      if (q) { m.altimHpa = +q[1]; continue; }

      var w = j.match(/^([-+]|VC)?((?:MI|BC|PR|DR|BL|SH|TS|FZ)?)((?:RA|SN|DZ|SG|PL|GR|GS|IC|UP|FG|BR|HZ|FU|VA|DU|SA|PY|SQ|FC|SS|DS|PO){1,3})$/);
      if (w) { m.temps.push(mot(w[1], w[2], w[3])); continue; }
      if (/^(TS|SH|FZ|BR|FG|HZ)$/.test(j)) { m.temps.push(TEMPS[j] || DESCRIPTEURS[j] || j); continue; }
    }

    /* plafond : la plus basse couche fragmentee, couverte ou invisible */
    var plaf = null;
    m.nuages.forEach(function (n) {
      if (['BKN', 'OVC', 'VV'].indexOf(n.type) >= 0 && nb(n.pieds)) {
        if (plaf === null || n.pieds < plaf) plaf = n.pieds;
      }
    });
    m.plafondPieds = plaf;
    m.cat = categorie(m);
    return m;
  }

  function mot(intensite, descripteur, phenos) {
    var bouts = [];
    if (intensite === '-') bouts.push('faible');
    if (intensite === '+') bouts.push('forte');
    if (descripteur && DESCRIPTEURS[descripteur]) bouts.push(DESCRIPTEURS[descripteur]);
    var liste = phenos.match(/.{2}/g) || [];
    liste.forEach(function (p) { bouts.push(TEMPS[p] || p); });
    if (intensite === 'VC') bouts.push('à proximité');
    return bouts.join(' ');
  }

  function dateDepuis(jour, h, min) {
    var now = new Date();
    var d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), jour, h, min));
    /* si l observation tombe dans le futur, elle vient du mois precedent */
    if (d.getTime() - now.getTime() > 6 * 3600 * 1000) d.setUTCMonth(d.getUTCMonth() - 1);
    return d;
  }

  function categorie(m) {
    var vis = nb(m.visSM) ? m.visSM : null;
    var plaf = nb(m.plafondPieds) ? m.plafondPieds : null;
    if (vis === null && plaf === null) return 'NA';
    var v = vis === null ? 99 : vis;
    var p = plaf === null ? 99999 : plaf;
    if (p < 500 || v < 1) return 'LIFR';
    if (p < 1000 || v < 3) return 'IFR';
    if (p <= 3000 || v <= 5) return 'MVFR';
    return 'VFR';
  }

  /* ------------------------------------------------------------------
     Mise en mots
     ------------------------------------------------------------------ */
  function p2(n) { return (n < 10 ? '0' : '') + n; }

  function vent(m) {
    if (!nb(m.ventKt) && m.ventDir !== 'VRB') return null;
    if (m.ventKt === 0) return 'calme';
    var s = (m.ventDir === 'VRB' ? 'variable' : p2(m.ventDir) + '°') +
            ', ' + m.ventKt + ' nd (' + Math.round(m.ventKt * 1.852) + ' km/h)';
    if (nb(m.rafaleKt)) s += ', rafales à ' + m.rafaleKt + ' nd (' +
                             Math.round(m.rafaleKt * 1.852) + ' km/h)';
    return s;
  }

  function visibilite(m) {
    if (m.cavok) return '10 km et plus, aucun nuage gênant';
    if (nb(m.visM)) return m.visM >= 9999 ? '10 km et plus' : m.visM + ' m';
    if (!nb(m.visSM)) return null;
    var km = m.visSM * 1.609;
    var t = m.visTexte || (Math.round(m.visSM * 100) / 100 + ' SM');
    return t + ' (environ ' + (km >= 10 ? '10 km et plus' : (Math.round(km * 10) / 10) + ' km') + ')';
  }

  function ciel(m) {
    if (m.cielClair) return m.cielClair;
    if (!m.nuages.length) return null;
    return m.nuages.map(function (n) {
      var base = nb(n.pieds) ? ' à ' + n.pieds.toLocaleString('fr-CA') + ' pi (' +
                 Math.round(n.pieds * 0.3048) + ' m)' : '';
      return (COUVERTURE[n.type] || n.type) + base + (n.gros === 'CB' ? ', cumulonimbus' : '');
    }).join(' ; ');
  }

  /* ------------------------------------------------------------------
     Fiche affichee au clic
     ------------------------------------------------------------------ */
  function fiche(code, nom, m) {
    if (!m) {
      return '<div class="mt"><div class="mt-h"><b>' + code + '</b> ' + nom + '</div>' +
             '<div class="mt-vide">Pas d\'observation publiée pour cet aérodrome.</div></div>';
    }
    var c = CATS[m.cat] || CATS.NA;
    var lignes = [];
    function ajoute(cle, val) { if (val) lignes.push('<tr><td>' + cle + '</td><td>' + val + '</td></tr>'); }

    ajoute('Vent', vent(m));
    ajoute('Visibilité', visibilite(m));
    ajoute('Temps', m.temps.length ? m.temps.join(', ') : null);
    ajoute('Ciel', ciel(m));
    if (nb(m.plafondPieds)) ajoute('Plafond', m.plafondPieds.toLocaleString('fr-CA') + ' pi (' +
                                   Math.round(m.plafondPieds * 0.3048) + ' m)');
    if (nb(m.temp)) ajoute('Température', m.temp + ' °C' +
                                   (nb(m.rosee) ? ', rosée ' + m.rosee + ' °C' : ''));
    if (nb(m.altimPo)) ajoute('Pression', m.altimPo.toFixed(2) + ' po Hg (' +
                              Math.round(m.altimPo * 33.8639) + ' hPa)');
    else if (nb(m.altimHpa)) ajoute('Pression', m.altimHpa + ' hPa');

    var quand = '';
    if (m.date) {
      var age = Math.round((Date.now() - m.date.getTime()) / 60000);
      quand = p2(m.date.getHours()) + ':' + p2(m.date.getMinutes()) +
              ' / ' + m.heureZ + 'Z, il y a ' + (age < 1 ? 'moins d\'une minute' : age + ' min');
    }

    return '<div class="mt">' +
      '<div class="mt-h"><b>' + code + '</b> ' + nom + '</div>' +
      '<div class="mt-cat"><i style="background:' + c.couleur + '"></i>' + c.mot +
      ' <span>' + m.cat + '</span></div>' +
      (quand ? '<div class="mt-q">' + quand + (m.auto ? ' — station automatique' : '') + '</div>' : '') +
      '<table class="mt-t">' + lignes.join('') + '</table>' +
      '<div class="mt-brut">' + m.brut + '</div>' +
      '</div>';
  }

  /* ------------------------------------------------------------------
     Chargement
     ------------------------------------------------------------------ */
  function charger(codes) {
    var ctl = typeof AbortController === 'function' ? new AbortController() : null;
    var t = ctl ? setTimeout(function () { ctl.abort(); }, 20000) : null;
    return fetch(URL_BASE + codes.join(','),
                 ctl ? { cache: 'no-store', signal: ctl.signal } : { cache: 'no-store' })
      .then(function (r) { if (t) clearTimeout(t); return r; },
            function (e) { if (t) clearTimeout(t); throw e; })
      .then(function (r) {
        if (!r.ok) throw new Error('METAR ' + r.status);
        return r.text();
      })
      .then(function (txt) {
        var par = {};
        (txt || '').split('\n').forEach(function (l) {
          l = l.trim();
          if (l.length < 10) return;
          try {
            var m = parse(l);
            if (m.station) par[m.station] = m;
          } catch (e) { /* une ligne illisible ne doit pas tout faire tomber */ }
        });
        return par;
      });
  }

  return { charger: charger, parse: parse, fiche: fiche, CATS: CATS };
})();
