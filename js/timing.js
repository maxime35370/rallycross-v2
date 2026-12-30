/* ═══════════════════════════════════════════════
   TIMING.JS — Interface chronométrage terrain
   EC : meilleur tour (1 champ temps)
   MQ / DF / FIN : temps total session (min | sec | ms)
   Statuts : DNS, DNF, DSQ, DSQ_RACE
   Navigation Entrée entre les champs
═══════════════════════════════════════════════ */

import { db } from './firebase.js';
import { toast } from './app.js';
import { logAudit } from './audit.js';
import { requireAuth, isAdmin } from './auth.js';
import { msToDisplay, inputToMs, msToFields, escHtml, parseTimeString, timecodeKey, buildYoutubeUrl, dedupeParticipants } from './utils.js';
import { seasonYears } from './seasons.js';
import { getActiveChampionship, getActiveChampionshipId } from './context.js';
import { mqPoints, qfPoints, dfPoints, finPoints, ecBonusPoints, calcStatusPoints, compareInterimTiebreaker, computeSeriesSizes, finalGridOrder } from './calc.js';
import { getChampionshipConfig } from './settings.js';
import { refreshSessionCache } from './sessionCache.js';
import { mirrorResult, mirrorClearResult } from './rtdb.js';
import { getCategoryGroups, getMeetingGroups, scopeSessions, sortByGroup, loadGroupChoices, groupOf } from './groups.js';
import { compareSessionResult, positionsFromResults, orderPilots } from './timingOrder.js';

// ─────────────────────────────────────────────────────────
// ÉTAT LOCAL
// ─────────────────────────────────────────────────────────

let allMeetings    = [];
let allSessions    = [];
let participants   = [];
let results        = {};
let unsubMeetings  = null;
let unsubSessions  = null;

// Reglement actif + resultats des AUTRES MQ du meeting/categorie courant.
// Sert a calculer les points en direct sur la page Chronometrage : badge
// "+50 pts" pour la session en cours, "(125)" pour le cumul du meeting,
// et la position au classement intermediaire.
let _activeRegulation = null;
let _otherMqResults   = {}; // sessionId -> { driverId -> result }
let _ecResults        = {}; // driverId -> result (session EC du meeting)
let unsubResults   = null;

// Ordre de la liste « À chronométrer » (préférence propre à l'appareil).
let untimedSort     = localStorage.getItem('rx_timing_sort') || 'auto';
let untimedReversed = localStorage.getItem('rx_timing_sort_reversed') === '1';
// Pilote dont le champ « mm » vient de recevoir le focus automatiquement.
let _autoFocused = null;

// Classement intermédiaire après les manches, pour QF/DF/Finale :
// driverId -> { pos, points }.
let _phaseInterim = {};
// Championnats partageant les manches : choix des engagés (cf. groups.js).
let _groupChoices = { groupByDriver: {}, driverIds: [] };

// Finale : places sur la grille et en demi-finale (cf. finalGridOrder).
let _finalGrid = null;

let selectedYear      = new Date().getFullYear();
let selectedMeetingId = '';
let selectedCategory  = '';
let selectedSessionId = '';

const CATEGORIES = ['Supercar', 'Super1600', 'Division 5', 'Féminines', 'D3', 'D4'];
const SESSION_LABELS = { EC: 'Essais chronométrés', MQ: 'Manche qualificative', QF: 'Quart de finale', DF: 'Demi-finale', FIN: 'Finale' };

function getChampCategories() {
  const champ = getActiveChampionship();
  if (champ?.categories?.length) return champ.categories.map(c => c.id || c.name);
  return CATEGORIES;
}
const SPECIAL_STATUSES = ['DNS', 'DNF', 'DSQ', 'DSQ_RACE'];

// ─────────────────────────────────────────────────────────
// SÉRIES MQ — structure & validation
// (même algorithme que computeSeries() utilisé par la grille)
// ─────────────────────────────────────────────────────────

// computeSeriesSizes() vit desormais dans calc.js (source unique, testee) —
// utilisee ici par getSeriesStructure() et par le module d'analyse des departs.

function getSeriesDistributionMode() {
  const champ = getActiveChampionship();
  return champ?.seriesDistributionMode || 'ffsa';
}

function getCategoryMaxPerSeries() {
  const champ = getActiveChampionship();
  if (!champ?.categories?.length || !selectedCategory) return 5;
  const cat = champ.categories.find(c => (c.id || c.name) === selectedCategory);
  return cat?.maxPerSeries || 5;
}

function getSeriesStructure(nbParticipants) {
  const max = getCategoryMaxPerSeries();
  const mode = getSeriesDistributionMode();
  const sizes = computeSeriesSizes(nbParticipants, max, mode);
  return {
    nbSeries: sizes.length,
    sizes,
    maxCouloir: sizes.length ? Math.max(...sizes) : 0,
  };
}

// Vérifie qu'une nouvelle combinaison série/couloir est valide pour un pilote.
function validateMeta(driverId, newSerie, newCouloir) {
  // Valeurs à vide (0/null) : toujours OK
  const { nbSeries, sizes } = getSeriesStructure(participants.length);
  if (newSerie) {
    if (newSerie > nbSeries) return { ok: false, msg: `Ce meeting ne compte que ${nbSeries} série${nbSeries>1?'s':''}` };
    const cap = sizes[newSerie - 1];
    const countInSerie = Object.entries(results).filter(([dId, r]) =>
      dId !== driverId && r.serie === newSerie
    ).length;
    if (countInSerie >= cap) return { ok: false, msg: `Série ${newSerie} déjà complète (${cap} pilotes max)` };
  }
  if (newSerie && newCouloir) {
    const cap = sizes[newSerie - 1];
    if (newCouloir > cap) return { ok: false, msg: `Série ${newSerie} : couloir max = ${cap}` };
    const conflict = Object.entries(results).find(([dId, r]) =>
      dId !== driverId && r.serie === newSerie && r.couloir === newCouloir
    );
    if (conflict) return { ok: false, msg: `Couloir ${newCouloir} déjà pris dans la série ${newSerie}` };
  }
  return { ok: true };
}

// ─────────────────────────────────────────────────────────
// FIRESTORE — CHARGEMENT
// ─────────────────────────────────────────────────────────

async function loadMeetings() {
  if (!db) return;
  const { collection, query, where, orderBy, onSnapshot } = await import(
    'https://www.gstatic.com/firebasejs/10.12.0/firebase-firestore.js'
  );
  if (unsubMeetings) unsubMeetings();
  const q = query(
    collection(db, 'meetings'),
    where('year', '==', selectedYear),
    orderBy('date', 'asc')
  );
  unsubMeetings = onSnapshot(q, snap => {
    const all = snap.docs.map(d => ({ id: d.id, ...d.data() }));
    const champId = getActiveChampionshipId();
    allMeetings = champId ? all.filter(m => m.championshipId === champId || !m.championshipId) : all;
    refreshMeetingSelect();
  });
}

async function loadSessions() {
  if (!db || !selectedMeetingId || !selectedCategory) { allSessions = []; renderSessionSelect(); return; }
  const { collection, query, where, orderBy, onSnapshot } = await import(
    'https://www.gstatic.com/firebasejs/10.12.0/firebase-firestore.js'
  );
  if (unsubSessions) unsubSessions();
  const q = query(
    collection(db, 'sessions'),
    where('meetingId', '==', selectedMeetingId),
    where('category',  '==', selectedCategory),
    orderBy('order', 'asc')
  );
  unsubSessions = onSnapshot(q, async snap => {
    allSessions = snap.docs.map(d => ({ id: d.id, ...d.data() }));
    renderSessionSelect();
    // Quand `allSessions` change (typiquement la 1ere fois apres
    // l'abonnement), on (re)charge les autres MQ pour le calcul des
    // points cumules en direct, puis on re-rend la table. Sans ce
    // retrigger, viewchange peut appeler loadOtherMqResults trop tot
    // (avant que le snapshot n'ait fire) et `_otherMqResults` reste
    // vide → cumul affiche = points de la session courante seulement.
    if (selectedSessionId && allSessions.length > 0) {
      await loadOtherMqResults();
      await loadEcResults();
      await loadGroups();
      await loadPhaseInterim();
      renderTimingTable();
    }
  });
}

async function loadParticipants() {
  if (!db || !selectedSessionId) { participants = []; renderTimingTable(); return; }
  const { collection, query, where, getDocs, deleteDoc } = await import(
    'https://www.gstatic.com/firebasejs/10.12.0/firebase-firestore.js'
  );
  const q = query(
    collection(db, 'sessionParticipants'),
    where('sessionId', '==', selectedSessionId)
  );
  const snap = await getDocs(q);
  let raw = snap.docs.map(d => ({ id: d.id, _ref: d.ref, ...d.data() }));

  // Dedupe : nettoie les doublons crees par l'ancienne version de
  // addParticipant (addDoc + verification non atomique -> race condition).
  // La logique de selection vit dans utils.dedupeParticipants, partagee avec
  // les lectures de calc.js / standings.js / championship.js pour qu'un
  // doublon donne partout le meme resultat.
  const { participants: kept, duplicates: toDelete } = dedupeParticipants(raw, selectedSessionId);
  if (toDelete.length > 0) {
    console.warn(`[timing] ${toDelete.length} doublon(s) sessionParticipants detecte(s) sur la session ${selectedSessionId}, nettoyage en arriere-plan`);
    Promise.all(toDelete.map(d => deleteDoc(d._ref).catch(err =>
      console.warn('[timing] deleteDoc duplicate failed', err)
    )));
  }
  raw = kept.map(({ _ref, ...rest }) => rest);

  const session = allSessions.find(s => s.id === selectedSessionId);
  participants = await sortParticipantsForTiming(raw, session);
  renderTimingTable();
}

// ─────────────────────────────────────────────────────────
// TRI INTELLIGENT DES PARTICIPANTS
// ─────────────────────────────────────────────────────────

async function sortParticipantsForTiming(raw, session) {
  if (!session) return raw.sort((a, b) => b.carNumber - a.carNumber);

  const { collection, query, where, getDocs } = await import(
    'https://www.gstatic.com/firebasejs/10.12.0/firebase-firestore.js'
  );

  // ── Essais chronométrés ────────────────────────────────
  if (session.type === 'EC') {
    try {
      const { calcInterimStandings } = await import('./calc.js');
      const DF_PTS  = [0, 10, 8, 6, 5, 4, 3, 2, 1];
      const FIN_PTS = [0, 15, 12, 9, 7, 6, 5, 4, 3];

      const allMeetingsSnap = await getDocs(query(
        collection(db, 'meetings'),
        where('year', '==', selectedYear)
      ));
      const pastMeetings = allMeetingsSnap.docs
        .map(d => ({ id: d.id, ...d.data() }))
        .filter(m =>
          m.id !== selectedMeetingId &&
          m.date < (allMeetings.find(x => x.id === selectedMeetingId)?.date || '9999')
        );

      if (pastMeetings.length === 0) {
        return raw.sort((a, b) => b.carNumber - a.carNumber);
      }

      const pointsMap = {};

      for (const meeting of pastMeetings) {
        const sessSnap = await getDocs(query(
          collection(db, 'sessions'),
          where('meetingId', '==', meeting.id),
          where('category',  '==', selectedCategory)
        ));
        const meetingSessions = sessSnap.docs.map(d => ({ id: d.id, ...d.data() }));
        if (!meetingSessions.length) continue;

        const interim = await calcInterimStandings(db, meetingSessions, _activeRegulation);
        interim.forEach(r => {
          if (!pointsMap[r.driverId]) pointsMap[r.driverId] = 0;
          pointsMap[r.driverId] += r.interimPoints ?? 0;
        });

        const dfSessions = meetingSessions.filter(s => s.type === 'DF');
        for (const df of dfSessions) {
          const resSnap = await getDocs(query(
            collection(db, 'results'),
            where('sessionId', '==', df.id)
          ));
          const finished = resSnap.docs
            .map(d => d.data())
            .filter(r => r.ms && !r.status)
            .sort((a, b) => a.ms - b.ms);
          finished.forEach((r, i) => {
            if (!pointsMap[r.driverId]) pointsMap[r.driverId] = 0;
            pointsMap[r.driverId] += DF_PTS[i + 1] ?? 0;
          });
        }

        const finSession = meetingSessions.find(s => s.type === 'FIN');
        if (finSession) {
          const resSnap = await getDocs(query(
            collection(db, 'results'),
            where('sessionId', '==', finSession.id)
          ));
          const finished = resSnap.docs
            .map(d => d.data())
            .filter(r => r.ms && !r.status)
            .sort((a, b) => a.ms - b.ms);
          finished.forEach((r, i) => {
            if (!pointsMap[r.driverId]) pointsMap[r.driverId] = 0;
            pointsMap[r.driverId] += FIN_PTS[i + 1] ?? 0;
          });
        }
      }

      const notRanked = raw
        .filter(p => !pointsMap[p.driverId])
        .sort((a, b) => b.carNumber - a.carNumber);
      const ranked = raw
        .filter(p => pointsMap[p.driverId])
        .sort((a, b) => pointsMap[a.driverId] - pointsMap[b.driverId]);

      return [...notRanked, ...ranked];

    } catch (e) {
      console.warn('Tri EC :', e);
    }
    return raw.sort((a, b) => b.carNumber - a.carNumber);
  }

  // ── MQ1 → inverse classement EC ────────────────────────
  if (session.type === 'MQ' && session.num === 1) {
    const ecSession = allSessions.find(s => s.type === 'EC');
    if (ecSession) {
      const ecResults = await getSessionResultsSorted(ecSession.id);
      if (ecResults.length > 0) return sortByReferenceInverse(raw, ecResults);
    }
    return raw.sort((a, b) => b.carNumber - a.carNumber);
  }

  // ── MQ2/3/4 → inverse MQ précédente ────────────────────
  if (session.type === 'MQ' && session.num > 1) {
    const prevMQ = allSessions.find(s => s.type === 'MQ' && s.num === session.num - 1);
    if (prevMQ) {
      const prevResults = await getSessionResultsSorted(prevMQ.id);
      if (prevResults.length > 0) return sortByReferenceInverse(raw, prevResults);
    }
    return raw.sort((a, b) => b.carNumber - a.carNumber);
  }

  // ── DF / FIN → numéros décroissants ────────────────────
  return raw.sort((a, b) => b.carNumber - a.carNumber);
}

async function getSessionResultsSorted(sessionId) {
  const { collection, query, where, getDocs } = await import(
    'https://www.gstatic.com/firebasejs/10.12.0/firebase-firestore.js'
  );
  try {
    const snap = await getDocs(query(
      collection(db, 'results'),
      where('sessionId', '==', sessionId)
    ));
    return snap.docs.map(d => d.data()).sort(compareSessionResult);
  } catch { return []; }
}

function sortByReferenceInverse(raw, reference) {
  const posMap = {};
  reference.forEach((r, i) => { posMap[r.driverId] = i; });
  const notInRef = raw.filter(p => posMap[p.driverId] === undefined)
    .sort((a, b) => b.carNumber - a.carNumber);
  const inRef = raw.filter(p => posMap[p.driverId] !== undefined)
    .sort((a, b) => posMap[b.driverId] - posMap[a.driverId]);
  return [...notInRef, ...inRef];
}

async function loadResults() {
  if (!db || !selectedSessionId) { results = {}; return; }
  const { collection, query, where, onSnapshot } = await import(
    'https://www.gstatic.com/firebasejs/10.12.0/firebase-firestore.js'
  );
  if (unsubResults) unsubResults();
  const q = query(
    collection(db, 'results'),
    where('sessionId', '==', selectedSessionId)
  );
  unsubResults = onSnapshot(q, snap => {
    results = {};
    snap.docs.forEach(d => {
      const data = d.data();
      results[data.driverId] = {
        docId: d.id,
        ms: data.ms,
        status: data.status,
        createdAt: data.createdAt,
        manualPosition: data.manualPosition ?? null,
        serie: data.serie ?? null,
        couloir: data.couloir ?? null,
      };
    });
    // Filet de sécurité pour le miroir RTDB : la régie (authentifiée, donc
    // seule à pouvoir écrire sur RTDB) voit ici TOUS les temps de la
    // session, y compris ceux saisis avant l'activation du miroir ou
    // modifiés par un autre onglet — comble tout trou sans script dédié.
    // `docChanges()` (et non `snap.docs`) pour ne mirrorer que ce qui a
    // réellement changé — y compris tout sur le tout premier snapshot.
    snap.docChanges().forEach(c => {
      const data = c.doc.data();
      if (c.type === 'removed') { mirrorClearResult(selectedSessionId, data.driverId); return; }
      mirrorResult(selectedSessionId, data.driverId, {
        ...data,
        updatedAt: toMillis(data.updatedAt),
        createdAt: toMillis(data.createdAt),
      });
    });
    renderTimingTable();
  });
}

// ─────────────────────────────────────────────────────────
// POINTS EN DIRECT — chargement reglement + autres MQ du meeting
// ─────────────────────────────────────────────────────────

async function loadActiveRegulation() {
  try {
    const champId = getActiveChampionshipId();
    _activeRegulation = champId ? await getChampionshipConfig(champId) : null;
  } catch {
    _activeRegulation = null;
  }
}

/**
 * Charge les resultats des manches MQ PRECEDENTES (num strictement
 * inferieur a la manche courante) du meeting + categorie courants. Sert
 * a calculer le cumul intermediaire en direct : a la manche N, le cumul
 * affiche = EC + MQ1..MQN.
 *
 * On exclut volontairement les manches suivantes (num superieur) : meme
 * si leurs resultats existent deja (consultation a posteriori d'une
 * manche apres avoir saisi les suivantes), ils ne doivent pas entrer
 * dans le cumul intermediaire de la manche courante — sinon on verrait
 * directement le total final au lieu de l'evolution manche par manche.
 */
async function loadOtherMqResults() {
  _otherMqResults = {};
  if (!db || !selectedSessionId) return;
  const currentSession = allSessions.find(s => s.id === selectedSessionId);
  const currentNum = currentSession?.num;
  const otherMq = allSessions.filter(s =>
    s.type === 'MQ' && s.id !== selectedSessionId &&
    currentNum != null && s.num != null && s.num < currentNum
  );
  if (otherMq.length === 0) return;

  const { collection, query, where, getDocs } = await import(
    'https://www.gstatic.com/firebasejs/10.12.0/firebase-firestore.js'
  );
  for (const s of otherMq) {
    try {
      const snap = await getDocs(query(
        collection(db, 'results'),
        where('sessionId', '==', s.id)
      ));
      const byDriver = {};
      snap.docs.forEach(d => {
        const data = d.data();
        byDriver[data.driverId] = data;
      });
      _otherMqResults[s.id] = byDriver;
    } catch (err) {
      console.warn('[timing] loadOtherMqResults failed for', s.id, err);
    }
  }
}

/**
 * Charge les resultats de la session EC (essais chronometres) du meeting +
 * categorie courants. Sert a inclure le bonus EC dans le cumul affiche sur
 * la page Chronometrage des manches qualificatives : le classement
 * intermediaire officiel compte points MQ + bonus EC. S'il n'y a pas d'EC
 * dans ce championnat, _ecResults reste vide → aucun bonus ajoute.
 */
async function loadEcResults() {
  _ecResults = {};
  if (!db) return;
  const ecSession = allSessions.find(s => s.type === 'EC');
  if (!ecSession) return;
  const { collection, query, where, getDocs } = await import(
    'https://www.gstatic.com/firebasejs/10.12.0/firebase-firestore.js'
  );
  try {
    const snap = await getDocs(query(
      collection(db, 'results'),
      where('sessionId', '==', ecSession.id)
    ));
    snap.docs.forEach(d => {
      const data = d.data();
      _ecResults[data.driverId] = data;
    });
  } catch (err) {
    console.warn('[timing] loadEcResults failed', err);
  }
}

/**
 * Calcule le bonus EC par pilote depuis _ecResults : tri par meilleur chrono
 * croissant (statuts speciaux exclus), puis ecBonusPoints() applique le
 * bareme EC_BONUS du reglement (defaut FFSA top 5 : 5/4/3/2/1).
 * Retourne { driverId -> bonus }. Vide s'il n'y a pas de session EC.
 */
function computeEcBonusMap() {
  const out = {};
  if (!_activeRegulation) return out;
  const finished = Object.entries(_ecResults)
    .map(([driverId, r]) => ({ driverId, ms: r.ms ?? null, status: r.status ?? null }))
    .filter(r => r.ms != null && !SPECIAL_STATUSES.includes(r.status))
    .sort((a, b) => a.ms - b.ms);
  finished.forEach((r, i) => {
    const pts = ecBonusPoints(i + 1, _activeRegulation);
    if (pts > 0) out[r.driverId] = pts;
  });
  return out;
}

/**
 * Calcule la position d'un pilote dans une session MQ depuis le sort
 * par ms. Retourne null si le pilote n'a pas de chrono valide.
 */
function positionFromResult(driverId, sessionResults) {
  const r = sessionResults[driverId];
  if (!r || r.ms == null || SPECIAL_STATUSES.includes(r.status)) return null;
  const ranked = Object.entries(sessionResults)
    .filter(([, rr]) => rr.ms != null && !SPECIAL_STATUSES.includes(rr.status))
    .sort((a, b) => (a[1].ms || Infinity) - (b[1].ms || Infinity));
  const idx = ranked.findIndex(([dId]) => dId === driverId);
  return idx >= 0 ? idx + 1 : null;
}

/**
 * Calcule les points obtenus par un pilote dans une session MQ donnee,
 * depuis ses resultats (ms ou status) et le classement de la session.
 */
function pointsFromResult(result, sessionResults) {
  if (!result || !_activeRegulation) return 0;
  const totalEngaged = Object.keys(sessionResults).length;
  if (result.status) {
    return calcStatusPoints(result.status, 'MQ', totalEngaged, _activeRegulation);
  }
  if (result.ms == null) return 0;
  const position = positionFromResult(result.driverId, sessionResults);
  if (!position) return 0;
  return mqPoints(position, _activeRegulation);
}

/**
 * Calcule pour chaque pilote :
 *  - prePoints     : cumul des points sur les autres MQ deja terminees
 *  - currentPoints : points en direct sur la session selectionnee
 *  - totalPoints   : prePoints + currentPoints
 *  - interimPos    : position au classement intermediaire en direct
 *
 * Retourne un objet indexe par driverId.
 */
function computeLivePointsMap(currentResults = results) {
  const out = {};
  if (!_activeRegulation) return out;
  const session = allSessions.find(s => s.id === selectedSessionId);
  if (!session) return out;

  // Phases finales (QF/DF/FIN) : calcul simple "points de la session en cours"
  // sans cumul ni position intermediaire (chaque phase est independante).
  // Tous les points proviennent du reglement actif :
  //   - finishers et DNF-avec-position : phasePoints(rang) qui lit
  //     regulation.pointsScale.[QF|DF|FIN] (formule + overrides)
  //   - autres statuts (DNF sans pos, DNS, DSQ, DSQ_RACE) :
  //     calcStatusPoints qui lit regulation.statusRules
  if (['QF', 'DF', 'FIN'].includes(session.type)) {
    const ptsFn = session.type === 'QF' ? qfPoints
                 : session.type === 'DF' ? dfPoints
                 : finPoints;
    const totalEngaged = participants.length;
    const finished = participants
      .map(p => ({
        driverId: p.driverId,
        ms: results[p.driverId]?.ms ?? null,
        status: results[p.driverId]?.status ?? null,
      }))
      .filter(r => r.ms && !r.status)
      .sort((a, b) => a.ms - b.ms);
    let pos = 1;
    finished.forEach(r => {
      out[r.driverId] = { currentPoints: ptsFn(pos, _activeRegulation) };
      pos++;
    });
    participants.forEach(p => {
      const r = results[p.driverId];
      if (!r?.status) return;
      if (r.status === 'DNF' && r.manualPosition) {
        out[p.driverId] = { currentPoints: ptsFn(r.manualPosition, _activeRegulation) };
      } else {
        out[p.driverId] = {
          currentPoints: calcStatusPoints(r.status, session.type, totalEngaged, _activeRegulation),
        };
      }
    });
    return out;
  }

  // Essais chronometres : bonus top 5 sur le meilleur temps.
  // Seuls les pilotes avec un chrono (et sans statut special) sont classes,
  // tries du plus rapide au plus lent. ecBonusPoints applique le bareme
  // EC_BONUS du reglement, ou par defaut FFSA (5/4/3/2/1 pour le top 5).
  if (session.type === 'EC') {
    const finished = participants
      .map(p => ({
        driverId: p.driverId,
        ms: results[p.driverId]?.ms ?? null,
        status: results[p.driverId]?.status ?? null,
      }))
      .filter(r => r.ms != null && !SPECIAL_STATUSES.includes(r.status))
      .sort((a, b) => a.ms - b.ms);
    finished.forEach((r, i) => {
      const pts = ecBonusPoints(i + 1, _activeRegulation);
      if (pts > 0) out[r.driverId] = { currentPoints: pts };
    });
    return out;
  }

  if (session.type !== 'MQ') return out;

  // Pre-points : cumul depuis _otherMqResults (sessions deja terminees).
  // On collecte aussi les positions et chronos par num de manche pour
  // le tiebreaker du classement intermediaire.
  for (const p of participants) {
    out[p.driverId] = {
      prePoints: 0, currentPoints: 0, ecPoints: 0, totalPoints: 0, interimPos: null,
      hasMq: false, // a au moins un resultat MQ (manche courante ou anterieure)
      mqMs:  {}, // num de manche → ms (chrono finisseur)
      mqPos: {}, // num de manche → position (1, 2, ...) si finisseur
    };
  }

  // Bonus EC : si le meeting a une session EC, le bonus compte dans le cumul
  // affiche (le classement intermediaire officiel = points MQ + bonus EC).
  // Cf. calcInterimStandings() dans calc.js.
  const ecBonusMap = computeEcBonusMap();
  for (const driverId of Object.keys(out)) {
    out[driverId].ecPoints = ecBonusMap[driverId] ?? 0;
  }

  for (const [sessionId, sessionResults] of Object.entries(_otherMqResults)) {
    const otherSession = allSessions.find(s => s.id === sessionId);
    const mqNum = otherSession?.num;
    for (const [driverId, r] of Object.entries(sessionResults)) {
      if (!out[driverId]) continue; // pilote pas dans la session courante
      const pts = pointsFromResult({ ...r, driverId }, sessionResults);
      out[driverId].prePoints += pts;
      out[driverId].hasMq = true;
      if (mqNum != null && r.ms != null && !SPECIAL_STATUSES.includes(r.status)) {
        out[driverId].mqMs[mqNum] = r.ms;
        const pos = positionFromResult(driverId, sessionResults);
        if (pos != null) out[driverId].mqPos[mqNum] = pos;
      }
    }
  }

  // Current points : depuis le `results` en cours (live).
  const currentSessionResults = {};
  for (const [driverId, r] of Object.entries(currentResults)) {
    currentSessionResults[driverId] = { ...r, driverId };
  }
  const currentMqNum = session.num;
  for (const [driverId] of Object.entries(currentSessionResults)) {
    if (!out[driverId]) continue;
    const r = currentSessionResults[driverId];
    const pts = pointsFromResult(r, currentSessionResults);
    out[driverId].currentPoints = pts;
    out[driverId].hasMq = true;
    if (r.ms != null && !SPECIAL_STATUSES.includes(r.status) && currentMqNum != null) {
      out[driverId].mqMs[currentMqNum] = r.ms;
      const pos = positionFromResult(driverId, currentSessionResults);
      if (pos != null) out[driverId].mqPos[currentMqNum] = pos;
    }
  }

  // Total = points MQ anterieurs + MQ courante + bonus EC. Le bonus EC n'est
  // ajoute que si le pilote a deja un resultat MQ : un pilote qui n'aurait
  // que ses essais chrono ne doit pas etre classe a l'intermediaire.
  for (const driverId of Object.keys(out)) {
    const v = out[driverId];
    v.totalPoints = v.prePoints + v.currentPoints + (v.hasMq ? v.ecPoints : 0);
  }

  // Position au classement intermediaire : tri par totalPoints desc + tiebreaker.
  // Reutilise compareInterimTiebreaker (calc.js) pour rester coherent avec
  // la page Classement.
  const tiebreakerMode    = _activeRegulation.interimTiebreaker;
  const allMqNumsDesc     = allSessions
    .filter(s => s.type === 'MQ')
    .map(s => s.num)
    .sort((a, b) => b - a);

  const ranked = Object.entries(out)
    .map(([driverId, v]) => ({ driverId, ...v }))
    .sort((a, b) => {
      if (b.totalPoints !== a.totalPoints) return b.totalPoints - a.totalPoints;
      return compareInterimTiebreaker(a, b, _activeRegulation, allMqNumsDesc);
    });

  // Avec plusieurs championnats, la place se compte dans le sien.
  const groups = categoryGroups();
  const lists = groups.length
    ? groups.map(g => ranked.filter(d => groupOf(d.driverId, _groupChoices.groupByDriver, groups) === g))
    : [ranked];

  lists.forEach(list => {
    let lastDriver = null;
    let lastPos = 0;
    list.forEach((d, i) => {
      if (d.totalPoints === 0) return; // pas encore classé
      let sameAsPrev = lastDriver != null && d.totalPoints === lastDriver.totalPoints;
      if (sameAsPrev && tiebreakerMode
          && compareInterimTiebreaker(d, lastDriver, _activeRegulation, allMqNumsDesc) !== 0) {
        sameAsPrev = false;
      }
      const pos = sameAsPrev ? lastPos : i + 1;
      out[d.driverId].interimPos = pos;
      lastDriver = d;
      lastPos = pos;
    });
  });

  return out;
}

// ─────────────────────────────────────────────────────────
// FIRESTORE — SAUVEGARDE
// ← FIX OPTION 1 : setDoc avec ID déterministe pour éviter les doublons
// ─────────────────────────────────────────────────────────

// `createdAt` peut être soit un `new Date()` tout frais (1re saisie), soit
// un Timestamp Firestore relu depuis `existing` (saisie déjà présente) —
// RTDB ne sait sérialiser ni l'un ni l'autre tel quel, il lui faut un
// nombre. `.getTime`/`.toMillis` selon le type réel, jamais appelé en dur.
function toMillis(v) {
  if (v?.toMillis) return v.toMillis();
  if (v?.getTime) return v.getTime();
  return v ?? null;
}

async function saveResult(driverId, ms, status, manualPosition = null) {
  if (!db || !selectedSessionId) return;
  if (!requireAuth()) return;
  const { doc, setDoc } = await import(
    'https://www.gstatic.com/firebasejs/10.12.0/firebase-firestore.js'
  );

  const session = allSessions.find(s => s.id === selectedSessionId);
  const participant = participants.find(p => p.driverId === driverId);
  if (!participant) return;

  const existing = results[driverId] || {};
  const data = {
    sessionId:      selectedSessionId,
    meetingId:      selectedMeetingId,
    category:       selectedCategory,
    year:           selectedYear,
    sessionType:    session?.type || '',
    driverId,
    carNumber:      participant.carNumber,
    firstName:      participant.firstName,
    lastName:       participant.lastName,
    ms:             ms ?? null,
    status:         status || null,
    manualPosition: manualPosition ?? null,
    // Métadonnées MQ (série / couloir de départ) — préservées si déjà définies
    serie:          existing.serie ?? null,
    couloir:        existing.couloir ?? null,
    updatedAt:      new Date(),
    // Conserver la date de création si le document existe déjà
    createdAt:      existing.createdAt ?? new Date(),
  };

  // ID déterministe = sessionId_driverId → impossible d'avoir un doublon
  const docId = `${selectedSessionId}_${driverId}`;

  try {
    await setDoc(doc(db, 'results', docId), data, { merge: true });
    logAudit('update', 'result', docId, { label: `#${participant.carNumber} ${participant.firstName} ${participant.lastName}`, ms, status: status || null });
    refreshSessionCache(db, session); // best-effort, ne bloque pas la saisie
    mirrorResult(selectedSessionId, driverId, { ...data, updatedAt: toMillis(data.updatedAt), createdAt: toMillis(data.createdAt) });
  } catch (err) {
    console.error(err);
    toast('Erreur lors de la sauvegarde', 'error');
  }
}

// Sauvegarde seule des métadonnées série/couloir (MQ) — ne touche pas au temps
async function saveMeta(driverId, serie, couloir) {
  if (!db || !selectedSessionId) return;
  if (!requireAuth()) return;
  const { doc, setDoc } = await import(
    'https://www.gstatic.com/firebasejs/10.12.0/firebase-firestore.js'
  );

  const session = allSessions.find(s => s.id === selectedSessionId);
  const participant = participants.find(p => p.driverId === driverId);
  if (!participant) return;

  const existing = results[driverId] || {};
  // On écrit un doc complet (même forme que saveResult) pour rester
  // compatible avec les règles de sécurité Firestore qui peuvent exiger
  // la présence de certains champs.
  const data = {
    sessionId:      selectedSessionId,
    meetingId:      selectedMeetingId,
    category:       selectedCategory,
    year:           selectedYear,
    sessionType:    session?.type || '',
    driverId,
    carNumber:      participant.carNumber,
    firstName:      participant.firstName,
    lastName:       participant.lastName,
    ms:             existing.ms ?? null,
    status:         existing.status ?? null,
    manualPosition: existing.manualPosition ?? null,
    serie:          serie ?? null,
    couloir:        couloir ?? null,
    updatedAt:      new Date(),
    createdAt:      existing.createdAt ?? new Date(),
  };

  const docId = `${selectedSessionId}_${driverId}`;
  try {
    await setDoc(doc(db, 'results', docId), data, { merge: true });
    refreshSessionCache(db, session); // best-effort, ne bloque pas la saisie
    mirrorResult(selectedSessionId, driverId, { ...data, updatedAt: toMillis(data.updatedAt), createdAt: toMillis(data.createdAt) });
  } catch (err) {
    console.error(err);
    toast('Erreur lors de la sauvegarde série/couloir', 'error');
  }
}

async function clearResult(driverId) {
  if (!db) return;
  if (!requireAuth()) return;
  const existing = results[driverId];
  if (!existing?.docId) return;
  const { doc, deleteDoc } = await import(
    'https://www.gstatic.com/firebasejs/10.12.0/firebase-firestore.js'
  );
  const p = participants.find(x => x.driverId === driverId);
  const pLabel = p ? `#${p.carNumber} ${p.firstName} ${p.lastName}` : driverId;
  logAudit('delete', 'result', existing.docId, { label: `Temps efface pour ${pLabel}` });
  await deleteDoc(doc(db, 'results', existing.docId));
  const session = allSessions.find(s => s.id === selectedSessionId);
  refreshSessionCache(db, session); // best-effort, ne bloque pas la saisie
  mirrorClearResult(selectedSessionId, driverId); // best-effort, ne bloque pas la saisie
}

// ─────────────────────────────────────────────────────────
// RENDU PRINCIPAL
// ─────────────────────────────────────────────────────────

function renderView() {
  const currentYear = new Date().getFullYear();
  const years = seasonYears();

  document.getElementById('view-timing').innerHTML = `
    <div class="section-header">
      <h2 class="section-title">⏱️ <span>Chronométrage</span></h2>
    </div>

    <div class="toolbar" style="flex-wrap:wrap;gap:var(--sp-sm);margin-bottom:var(--sp-md)">
      <select class="toolbar-select" id="tim-year">
        ${years.map(y => `<option value="${y}" ${y===selectedYear?'selected':''}>${y}</option>`).join('')}
      </select>
      <select class="toolbar-select" id="tim-meeting" style="flex:1;min-width:180px">
        <option value="">— Meeting —</option>
      </select>
      <select class="toolbar-select" id="tim-category">
        <option value="">— Catégorie —</option>
        ${getChampCategories().map(c => `<option value="${c}" ${c===selectedCategory?'selected':''}>${escHtml(c)}</option>`).join('')}
      </select>
      <select class="toolbar-select" id="tim-session" style="min-width:180px">
        <option value="">— Session —</option>
      </select>
    </div>

    <div id="tim-session-info" style="display:none" class="tim-session-banner">
      <span id="tim-session-badge"></span>
      <span id="tim-session-name"></span>
      <span id="tim-session-tours" class="text-muted"></span>
    </div>

    <div id="tim-content">
      <div class="tim-placeholder">
        <div class="placeholder-icon">⏱️</div>
        <div class="placeholder-title">Sélectionnez un meeting, une catégorie et une session</div>
      </div>
    </div>
  `;

  bindEvents();
  refreshMeetingSelect();
}

function refreshMeetingSelect() {
  const sel = document.getElementById('tim-meeting');
  if (!sel) return;
  sel.innerHTML = `<option value="">— Meeting —</option>`;
  allMeetings.forEach(m => {
    const d = m.date ? new Date(m.date).toLocaleDateString('fr-FR') : '?';
    const opt = document.createElement('option');
    opt.value = m.id;
    opt.textContent = `${d} — ${m.location || '?'}`;
    if (m.id === selectedMeetingId) opt.selected = true;
    sel.appendChild(opt);
  });
}

function renderSessionSelect() {
  const sel = document.getElementById('tim-session');
  if (!sel) return;
  sel.innerHTML = `<option value="">— Session —</option>`;
  sortByGroup(allSessions, getCategoryGroups(getActiveChampionship(), selectedCategory)).forEach(s => {
    const label = s.type === 'MQ' ? `MQ${s.num}`
      : s.type === 'DF' ? `DF${s.num}`
      : s.type;
    const opt = document.createElement('option');
    opt.value = s.id;
    opt.textContent = `${label} — ${s.label}`;
    if (s.id === selectedSessionId) opt.selected = true;
    sel.appendChild(opt);
  });
}

// ─────────────────────────────────────────────────────────
// CHAMPIONNATS SÉPARÉS APRÈS LES MANCHES
// ─────────────────────────────────────────────────────────

function categoryGroups() {
  return getMeetingGroups(getActiveChampionship(), allMeetings.find(m => m.id === selectedMeetingId), selectedCategory);
}

async function loadGroups() {
  _groupChoices = categoryGroups().length
    ? await loadGroupChoices(db, selectedMeetingId, selectedCategory)
    : { groupByDriver: {}, driverIds: [] };
}

/** Sessions à utiliser pour les classements et grilles de `session`. */
function scopedSessions(session) {
  return scopeSessions(allSessions, categoryGroups(), session?.group,
    _groupChoices.groupByDriver, _groupChoices.driverIds);
}

// ─────────────────────────────────────────────────────────
// ORDRE DE LA LISTE « À CHRONOMÉTRER »
// ─────────────────────────────────────────────────────────

async function loadPhaseInterim() {
  _phaseInterim = {};
  _finalGrid = null;
  const session = allSessions.find(s => s.id === selectedSessionId);
  if (!db || !['QF', 'DF', 'FIN'].includes(session?.type)) return;
  try {
    const { calcInterimStandings } = await import('./calc.js');
    const interim = await calcInterimStandings(db, scopedSessions(session), _activeRegulation);
    interim.forEach(r => {
      // totalPoints = cumul manches + bonus essais chrono. Ne pas confondre
      // avec interimPoints, le bonus de championnat lié à la place.
      _phaseInterim[r.driverId] = { pos: r.position, points: r.totalPoints };
    });
    _finalGrid = session.type === 'FIN' ? await loadFinalGrid(session, _phaseInterim) : null;
  } catch (err) {
    console.warn('[timing] loadPhaseInterim failed', err);
  }
}

/**
 * Grille de la finale, calculée comme sur la page Sessions.
 * @param {object} interim — { driverId → { pos } }
 * @returns {{ positions: object, dfPos: object }}
 */
async function loadFinalGrid(session, interim) {
  const { collection, query, where, getDocs } = await import(
    'https://www.gstatic.com/firebasejs/10.12.0/firebase-firestore.js'
  );
  const read = async (name, sessionId) => (await getDocs(
    query(collection(db, name), where('sessionId', '==', sessionId))
  )).docs.map(d => d.data());

  const demis = await Promise.all(scopedSessions(session)
    .filter(s => s.type === 'DF')
    .sort((a, b) => a.num - b.num)
    .map(async df => {
      const [engaged, res] = await Promise.all([read('sessionParticipants', df.id), read('results', df.id)]);
      const byDriver = Object.fromEntries(res.map(r => [r.driverId, r]));
      return engaged.map(p => ({
        driverId: p.driverId,
        ms: byDriver[p.driverId]?.ms ?? null,
        status: byDriver[p.driverId]?.status ?? null,
      }));
    }));

  const { order, dfPos } = finalGridOrder({
    demis,
    finalists: participants.map(p => p.driverId),
    interimPos: Object.fromEntries(Object.entries(interim).map(([id, v]) => [id, v.pos])),
    qualPerDF: getActiveChampionship()?.sessionConfig?.DF?.qualifiedPerDF || 4,
  });
  return { positions: Object.fromEntries(order.map((id, i) => [id, i + 1])), dfPos };
}

/**
 * Tris proposés pour la session. Les références (manche précédente,
 * intermédiaire) ne portent que sur ce qui précède la session : une
 * correction faite en fin de week-end ignore les manches suivantes.
 */
function sortOptions(session) {
  const options = [
    // En finale, l'ordre par défaut est celui de la grille.
    { id: 'auto',   label: session.type === 'FIN' ? 'Grille de la finale' : 'Ordre par défaut' },
    { id: 'alpha',  label: 'Alphabétique' },
    { id: 'number', label: 'Numéro' },
  ];
  if (session.type === 'MQ') {
    if (session.num > 1) {
      options.push({ id: 'previous', label: `Classement MQ${session.num - 1}` });
      options.push({ id: 'interim',  label: session.num === 2
        ? 'Intermédiaire après MQ1'
        : `Intermédiaire après MQ1 à MQ${session.num - 1}` });
    } else if (allSessions.some(s => s.type === 'EC')) {
      options.push({ id: 'previous', label: 'Classement essais chrono' });
    }
  } else if (['QF', 'DF'].includes(session.type)) {
    options.push({ id: 'interim', label: 'Intermédiaire des manches' });
  }
  return options;
}

/**
 * Classement intermédiaire avant la session : driverId -> { pos, points }.
 * En MQ, les résultats de la session en cours sont exclus, la liste ne bouge
 * donc pas pendant la saisie.
 */
function interimBeforeSession(session) {
  if (session.type !== 'MQ') return _phaseInterim;
  const out = {};
  Object.entries(computeLivePointsMap({})).forEach(([driverId, v]) => {
    if (v.interimPos != null) out[driverId] = { pos: v.interimPos, points: v.totalPoints };
  });
  return out;
}

function referencePositions(mode, session, interim) {
  if (mode === 'auto') return _finalGrid?.positions ?? {};
  if (mode === 'previous') {
    if (session.num === 1) return positionsFromResults(_ecResults);
    const prev = allSessions.find(s => s.type === 'MQ' && s.num === session.num - 1);
    return positionsFromResults(_otherMqResults[prev?.id]);
  }
  if (mode === 'interim') {
    // Plusieurs championnats : l'un après l'autre, chacun dans son ordre.
    const groups = session.type === 'MQ' ? categoryGroups() : [];
    return Object.fromEntries(Object.entries(interim).map(([driverId, v]) => {
      const g = groups.length ? groups.indexOf(groupOf(driverId, _groupChoices.groupByDriver, groups)) : 0;
      return [driverId, g * 1000 + v.pos];
    }));
  }
  return {};
}

function sortControls(session) {
  const options = sortOptions(session);
  const mode = options.some(o => o.id === untimedSort) ? untimedSort : 'auto';
  return `
    <div class="tim-sort">
      <label class="tim-meta-label" for="tim-sort-select">Ordre</label>
      <select class="toolbar-select tim-sort-select" id="tim-sort-select">
        ${options.map(o => `<option value="${o.id}" ${o.id === mode ? 'selected' : ''}>${o.label}</option>`).join('')}
      </select>
      <button type="button" class="btn btn-sm ${untimedReversed ? 'btn-primary' : 'btn-secondary'}" id="tim-sort-reverse"
        aria-pressed="${untimedReversed}" title="Inverser l'ordre">⇅ Inverser</button>
    </div>`;
}

// ─────────────────────────────────────────────────────────
// TABLE DE CHRONOMÉTRAGE
// ─────────────────────────────────────────────────────────

function renderTimingTable() {
  const content = document.getElementById('tim-content');
  const banner  = document.getElementById('tim-session-info');
  if (!content) return;

  const session = allSessions.find(s => s.id === selectedSessionId);

  if (!session || participants.length === 0) {
    if (banner) banner.style.display = 'none';
    content.innerHTML = `
      <div class="tim-placeholder">
        <div class="placeholder-icon">${!selectedSessionId ? '⏱️' : '👥'}</div>
        <div class="placeholder-title">${!selectedSessionId
          ? 'Sélectionnez une session'
          : 'Aucun pilote assigné à cette session'}</div>
      </div>`;
    return;
  }

  if (banner) {
    banner.style.display = 'flex';
    const badgeEl = document.getElementById('tim-session-badge');
    const nameEl  = document.getElementById('tim-session-name');
    const toursEl = document.getElementById('tim-session-tours');
    const typeLabel = session.type === 'MQ' ? `MQ${session.num}` : session.type === 'DF' ? `DF${session.num}` : session.type;
    if (badgeEl) badgeEl.innerHTML = `<span class="badge badge-${session.type.toLowerCase()}">${typeLabel}</span>`;
    if (nameEl)  nameEl.textContent = session.label;
    if (toursEl) toursEl.textContent = `· ${session.tours} tour${session.tours > 1 ? 's' : ''}`;

    const showGrid = ['MQ','DF','FIN'].includes(session.type);
    let gridBtn = document.getElementById('tim-grid-btn');
    if (!gridBtn && showGrid) {
      gridBtn = document.createElement('button');
      gridBtn.id = 'tim-grid-btn';
      gridBtn.className = 'btn btn-secondary btn-sm';
      gridBtn.textContent = '📋 Grille';
      banner.appendChild(gridBtn);
    } else if (gridBtn && !showGrid) {
      gridBtn.remove();
    }
    if (gridBtn) gridBtn.onclick = () => showStartingGrid(session);

    // Photo et Live importent des temps (écriture) : réservés à l'admin.
    // Un commentateur (lecture seule) qui accède au chronométrage ne doit
    // même pas voir ces boutons, pas seulement en être empêché au clic.
    let photoBtn = document.getElementById('tim-photo-btn');
    if (session.type !== 'EC' && isAdmin()) {
      if (!photoBtn) {
        photoBtn = document.createElement('button');
        photoBtn.id = 'tim-photo-btn';
        photoBtn.className = 'btn btn-primary btn-sm';
        photoBtn.textContent = '📸 Photo';
        banner.appendChild(photoBtn);
      }
      photoBtn.onclick = () => triggerPhotoImport(session);
    } else if (photoBtn) {
      photoBtn.remove();
    }

    let liveBtn = document.getElementById('tim-live-btn');
    if (isAdmin()) {
      if (!liveBtn) {
        liveBtn = document.createElement('button');
        liveBtn.id = 'tim-live-btn';
        liveBtn.className = 'btn btn-secondary btn-sm';
        liveBtn.textContent = '📡 Live';
        liveBtn.title = 'Importer les temps depuis le chronométreur live (ITS, …)';
        banner.appendChild(liveBtn);
      }
      liveBtn.onclick = () => triggerLiveImport(session);
    } else if (liveBtn) {
      liveBtn.remove();
    }

    // « ▶ Voir la course » : ouvre YouTube au bon timecode si défini pour
    // cette combinaison session × catégorie sur le meeting.
    const meeting = allMeetings.find(m => m.id === selectedMeetingId);
    const key = timecodeKey(session.type, session.num, selectedCategory);
    const tc  = meeting?.videoTimecodes?.[key];
    const video = tc?.videoId ? (meeting?.videos || []).find(v => v.id === tc.videoId) : null;
    const watchUrl = video?.url ? buildYoutubeUrl(video.url, tc.seconds) : null;

    // Réservé à l'admin tant que l'association séries ↔ vidéos live des
    // meetings précédents n'est pas terminée (timecodes manquants/incorrects
    // sur une partie des sessions).
    let watchBtn = document.getElementById('tim-watch-btn');
    if (watchUrl && isAdmin()) {
      if (!watchBtn) {
        watchBtn = document.createElement('button');
        watchBtn.id = 'tim-watch-btn';
        watchBtn.className = 'btn btn-secondary btn-sm';
        watchBtn.textContent = '▶ Voir la course';
        watchBtn.title = 'Ouvrir la vidéo YouTube au bon timecode';
        banner.appendChild(watchBtn);
      }
      watchBtn.onclick = () => window.open(watchUrl, '_blank', 'noopener,noreferrer');
    } else if (watchBtn) {
      watchBtn.remove();
    }
  }

  const timed   = participants.filter(p => results[p.driverId]?.ms != null || SPECIAL_STATUSES.includes(results[p.driverId]?.status));
  const sortMode = sortOptions(session).some(o => o.id === untimedSort) ? untimedSort : 'auto';
  const isFinalGrid = sortMode === 'auto' && session.type === 'FIN' && _finalGrid != null;
  const interim = sortMode === 'interim' || isFinalGrid ? interimBeforeSession(session) : {};
  const dfPos = isFinalGrid ? _finalGrid.dfPos : {};
  const untimed = orderPilots(
    participants.filter(p => !results[p.driverId]?.ms && !SPECIAL_STATUSES.includes(results[p.driverId]?.status)),
    isFinalGrid ? 'previous' : sortMode, referencePositions(sortMode, session, interim), untimedReversed,
  );

  const sortedTimed = [...timed].sort((a, b) => {
    const ra = results[a.driverId];
    const rb = results[b.driverId];
    const sortVal = (r) => {
      if (r?.ms) return r.ms;
      if (r?.status === 'DNF' && r?.manualPosition) return r.manualPosition * 1000000;
      return Infinity;
    };
    return sortVal(ra) - sortVal(rb);
  });

  const draft = captureDraft(content, session.id);
  content.dataset.sessionId = session.id;
  content.innerHTML = `
    <div class="tim-mobile-toggle" id="tim-mobile-toggle">
      <button class="tim-toggle-btn is-active" data-panel="untimed">
        ⏱️ À chronométrer <span class="tim-toggle-count">${untimed.length}</span>
      </button>
      <button class="tim-toggle-btn" data-panel="timed">
        🏁 Classement <span class="tim-toggle-count">${timed.length}</span>
      </button>
    </div>

    <div class="tim-layout">
      <div class="tim-panel tim-panel--untimed" id="tim-panel-untimed">
        <div class="tim-panel-header">
          <span class="tim-panel-title">À chronométrer</span>
          <span class="tim-panel-count">${untimed.length}</span>
        </div>
        ${sortControls(session)}
        <div class="tim-list" id="tim-untimed-list">
          ${untimed.length === 0
            ? `<div class="tim-empty">✅ Tous chronométrés</div>`
            : untimed.map(p => pilotRowUntimed(p, session, interim[p.driverId], dfPos[p.driverId])).join('')
          }
        </div>
      </div>

      <div class="tim-panel tim-panel--timed" id="tim-panel-timed">
        <div class="tim-panel-header">
          <span class="tim-panel-title">Classement provisoire</span>
          <span class="tim-panel-count">${timed.length}</span>
        </div>
        <div class="tim-list" id="tim-timed-list">
          ${sortedTimed.length === 0
            ? `<div class="tim-empty">Aucun temps saisi</div>`
            : (() => {
                const livePoints = computeLivePointsMap();
                return sortedTimed.map((p, i) => pilotRowTimed(p, i, session, livePoints)).join('');
              })()
          }
        </div>
      </div>
    </div>
  `;

  bindTimingEvents(session);
  restoreDraft(content, draft);
}

// Chaque enregistrement re-rend la table : on garde les temps en cours de
// frappe et le champ actif, sinon le focus repart en haut de la page.
function captureDraft(content, sessionId) {
  if (content.dataset.sessionId !== sessionId) return null;
  const inputs = [...content.querySelectorAll('.tim-input')];
  const key = el => ({ driverId: el.dataset.driverId, field: el.dataset.field });
  const active = document.activeElement;
  return {
    values: inputs.filter(el => el.value !== '').map(el => ({ ...key(el), value: el.value })),
    focus: inputs.includes(active) ? key(active) : null,
  };
}

function restoreDraft(content, draft) {
  if (!draft) return;
  const find = d => content.querySelector(`.tim-input[data-driver-id="${d.driverId}"][data-field="${d.field}"]`);
  draft.values.forEach(d => { const el = find(d); if (el) el.value = d.value; });
  if (draft.focus) find(draft.focus)?.focus();
}

// ─────────────────────────────────────────────────────────
// ROWS PILOTES
// ─────────────────────────────────────────────────────────

function metaControls(p, session) {
  if (session.type !== 'MQ') return '';
  const r = results[p.driverId] || {};
  const serie   = r.serie   ?? null;
  const couloir = r.couloir ?? null;
  const { nbSeries, maxCouloir, sizes } = getSeriesStructure(participants.length);

  // Boutons Série S1..Sn : sélection unique.
  // Un bouton est désactivé si la série est déjà pleine (sauf pour le pilote
  // actuel qui y est déjà).
  const serieBtns = Array.from({ length: nbSeries }, (_, i) => {
    const s = i + 1;
    const cap = sizes[i];
    const countInSerie = Object.entries(results).filter(([dId, rr]) =>
      dId !== p.driverId && rr.serie === s
    ).length;
    const disabled = countInSerie >= cap && serie !== s;
    const reason = disabled ? `Série ${s} déjà complète (${cap} pilotes max)` : `Série ${s}`;
    const isActive = serie === s;
    return `<button type="button" class="tim-serie-btn ${isActive ? 'is-active' : ''}" data-driver-id="${p.driverId}" data-serie="${s}" ${disabled ? 'disabled' : ''} title="${escHtml(reason)}">S${s}</button>`;
  }).join('');

  // Boutons Couloir C1..Cn : groupe à sélection unique.
  // Un bouton est désactivé si :
  //   - une série est choisie et le couloir dépasse la taille de la série,
  //   - un autre pilote de la même série occupe déjà ce couloir.
  const couloirBtns = Array.from({ length: maxCouloir }, (_, i) => {
    const c = i + 1;
    let disabled = false;
    let reason   = '';
    if (serie && c > sizes[serie - 1]) {
      disabled = true;
      reason = `Série ${serie} : ${sizes[serie - 1]} couloirs max`;
    }
    if (!disabled && serie) {
      const taken = Object.entries(results).find(([dId, rr]) =>
        dId !== p.driverId && rr.serie === serie && rr.couloir === c
      );
      if (taken) {
        disabled = true;
        reason = `Couloir ${c} déjà pris dans la série ${serie}`;
      }
    }
    const isActive = couloir === c;
    return `<button type="button" class="tim-couloir-btn ${isActive ? 'is-active' : ''}" data-driver-id="${p.driverId}" data-couloir="${c}" ${disabled ? 'disabled' : ''} title="${escHtml(reason || `Couloir ${c}`)}">C${c}</button>`;
  }).join('');

  return `
    <div class="tim-meta" data-driver-id="${p.driverId}">
      <div class="tim-meta-item tim-meta-item--serie" title="Série de départ (facultatif)">
        <span class="tim-meta-label">Série</span>
        <div class="tim-serie-btns">${serieBtns}</div>
      </div>
      <div class="tim-meta-item tim-meta-item--couloir" title="Couloir de départ (facultatif)">
        <span class="tim-meta-label">Couloir</span>
        <div class="tim-couloir-btns">${couloirBtns}</div>
      </div>
    </div>
  `;
}

function pilotRowUntimed(p, session, interim, dfPos) {
  // Le selecteur de position DNF s'applique a toute session ou les
  // points dependent du rang d'abandon : DF/FIN (cas historique) +
  // QF (ajoute : selon le bareme, un DNF en 3e position ne rapporte
  // pas le meme nombre de points qu'un DNF en 5e).
  const needsDnfPos = session.type === 'DF' || session.type === 'FIN' || session.type === 'QF';
  const maxPos = participants.length || 8;

  const dnfPositionSelect = needsDnfPos ? `
    <select class="tim-dnf-pos" data-driver-id="${p.driverId}" title="Position à l'abandon (DNF)">
      <option value="">Pos. DNF</option>
      ${Array.from({length: maxPos}, (_, i) => i + 1)
        .map(n => `<option value="${n}">${n}ème</option>`).join('')}
    </select>` : '';

  // Affiché avec le tri « Intermédiaire » et sur la grille de la finale, où
  // la place mise en avant est celle de la demi-finale.
  const ordinal = n => `${n}<sup>${n === 1 ? 'er' : 'e'}</sup>`;
  const groups = session.type === 'MQ' ? categoryGroups() : [];
  const groupName = groups.length ? `&nbsp;${escHtml(groupOf(p.driverId, _groupChoices.groupByDriver, groups))}` : '';
  const chip = dfPos ? `${ordinal(dfPos)}&nbsp;DF` : interim ? ordinal(interim.pos) + groupName : '';
  const interimBadge = chip ? `
    <span class="tim-points" title="${dfPos ? 'Place en demi-finale et points acquis aux manches' : 'Classement intermédiaire et points acquis avant cette session'}">
      <span class="tim-points-interim">${chip}</span>
      ${interim ? `<span class="tim-points-total">${interim.points} pts</span>` : ''}
    </span>` : '';

  return `
    <div class="tim-row tim-row--untimed" data-driver-id="${p.driverId}">
      <span class="tim-num">${escHtml(p.carNumber)}</span>
      <span class="tim-name">${escHtml(p.firstName)} <strong>${escHtml(p.lastName)}</strong>${interimBadge}</span>
      <div class="tim-input-group">
        <input class="tim-input tim-min" type="number" min="0" max="59" placeholder="mm"
          data-driver-id="${p.driverId}" data-field="min" tabindex="0">
        <span class="tim-sep">:</span>
        <input class="tim-input tim-sec" type="number" min="0" max="59" placeholder="ss"
          data-driver-id="${p.driverId}" data-field="sec" tabindex="0">
        <span class="tim-sep">.</span>
        <input class="tim-input tim-ms" type="number" min="0" max="999" placeholder="ms"
          data-driver-id="${p.driverId}" data-field="ms" tabindex="0">
        <button class="btn btn-primary btn-sm tim-save-btn" data-driver-id="${p.driverId}">✓</button>
      </div>
      ${metaControls(p, session)}
      <div class="tim-status-btns">
        <button class="btn btn-ghost btn-sm tim-status-btn" data-driver-id="${p.driverId}" data-status="DNS">DNS</button>
        <div class="tim-dnf-group">
          <button class="btn btn-ghost btn-sm tim-status-btn tim-dnf-btn" data-driver-id="${p.driverId}" data-status="DNF">DNF</button>
          ${dnfPositionSelect}
        </div>
        <button class="btn btn-ghost btn-sm tim-status-btn" data-driver-id="${p.driverId}" data-status="DSQ">DSQ HC</button>
        <button class="btn btn-ghost btn-sm tim-status-btn" data-driver-id="${p.driverId}" data-status="DSQ_RACE">DSQ EC</button>
      </div>
    </div>
  `;
}

function pilotRowTimed(p, index, session, livePoints) {
  const r = results[p.driverId];
  const isSpecial = SPECIAL_STATUSES.includes(r?.status);
  const isDnfWithPos = r?.status === 'DNF' && r?.manualPosition;
  const displayPos = isDnfWithPos ? r.manualPosition : (isSpecial ? null : index + 1);
  const statusLabel = r?.status === 'DSQ_RACE' ? 'DSQ EC' : r?.status === 'DSQ' ? 'DSQ HC' : r?.status;
  const manualPosLabel = isDnfWithPos ? ` (${r.manualPosition}ème)` : '';
  const badgeCls = r?.status === 'DNF' ? 'badge-dnf' : r?.status === 'DNS' ? 'badge-dns' : 'badge-dsq';
  const displayTime = isSpecial
    ? `<span class="badge ${badgeCls}">${statusLabel}${manualPosLabel}</span>`
    : `<span class="tim-time">${msToDisplay(r?.ms)}</span>`;

  // Badges points :
  //  - MQ : "+50 pts (125 cumules) [3e intermediaire]" (cumul + classement live)
  //  - QF/DF/FIN : "+8 pts" seulement (chaque phase est independante,
  //    pas de cumul a faire, pas de classement live a montrer en direct)
  // Pour QF/DF/FIN on affiche le badge des qu'il y a un resultat (chrono OU
  // statut), meme avec 0 point (DSQ, DNS, DNF sans pos) : ca rend explicite
  // pour l'utilisateur que le pilote ne marque rien plutot que de laisser
  // un vide ambigu. Pour MQ on garde l'ancien comportement (cache si rien
  // de marque) parce que le cumul prend deja en charge l'affichage continu.
  const lp = livePoints?.[p.driverId];
  const isPhase = ['QF', 'DF', 'FIN'].includes(session.type);
  const showPoints = lp && (
    (session.type === 'MQ' && (lp.currentPoints > 0 || lp.totalPoints > 0)) ||
    (isPhase && lp.currentPoints != null) ||
    (session.type === 'EC' && lp.currentPoints > 0)
  );
  let pointsBadges = '';
  if (showPoints) {
    if (session.type === 'MQ') {
      // Tooltip : detaille la composition du cumul si un bonus EC s'y ajoute.
      const mqCumul = lp.prePoints + lp.currentPoints;
      const tip = lp.ecPoints > 0
        ? `Cumul intermediaire : ${mqCumul} pts manches + ${lp.ecPoints} bonus essais chrono = ${lp.totalPoints}`
        : 'Points en direct (cumul intermediaire)';
      pointsBadges = `<span class="tim-points" title="${tip}">
         <span class="tim-points-current">+${lp.currentPoints}</span>
         <span class="tim-points-total">(${lp.totalPoints})</span>
         ${lp.interimPos ? `<span class="tim-points-interim">${lp.interimPos}<sup>e</sup>${categoryGroups().length ? '&nbsp;' + escHtml(groupOf(p.driverId, _groupChoices.groupByDriver, categoryGroups())) : ''}</span>` : ''}
       </span>`;
    } else if (session.type === 'EC') {
      pointsBadges = `<span class="tim-points" title="Bonus top 5 des essais chronometres">
         <span class="tim-points-current">+${lp.currentPoints}</span>
       </span>`;
    } else {
      const phaseLabel = session.type === 'QF' ? 'quart de finale'
                       : session.type === 'DF' ? 'demi-finale'
                       : 'finale';
      pointsBadges = `<span class="tim-points" title="Points obtenus dans cette ${phaseLabel}">
         <span class="tim-points-current">+${lp.currentPoints}</span>
       </span>`;
    }
  }

  return `
    <div class="tim-row tim-row--timed" data-driver-id="${p.driverId}">
      <span class="tim-pos">${displayPos ?? '—'}</span>
      <span class="tim-num">${escHtml(p.carNumber)}</span>
      <span class="tim-name">${escHtml(p.firstName)} <strong>${escHtml(p.lastName)}</strong></span>
      <span class="tim-result">${displayTime}${pointsBadges}</span>
      ${metaControls(p, session)}
      <button class="btn btn-ghost btn-sm tim-edit-btn" data-driver-id="${p.driverId}" title="Modifier">✏️</button>
    </div>
  `;
}

// ─────────────────────────────────────────────────────────
// ÉVÉNEMENTS CHRONOMÉTRAGE
// ─────────────────────────────────────────────────────────

function bindTimingEvents(session) {
  const content = document.getElementById('tim-content');
  if (!content) return;

  content.querySelectorAll('.tim-toggle-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      content.querySelectorAll('.tim-toggle-btn').forEach(b => b.classList.remove('is-active'));
      btn.classList.add('is-active');
      const panel = btn.dataset.panel;
      const untimed = content.querySelector('#tim-panel-untimed');
      const timed   = content.querySelector('#tim-panel-timed');
      if (panel === 'untimed') {
        if (untimed) untimed.style.display = '';
        if (timed)   timed.style.display   = window.innerWidth <= 800 ? 'none' : '';
      } else {
        if (untimed) untimed.style.display = window.innerWidth <= 800 ? 'none' : '';
        if (timed)   timed.style.display   = '';
      }
    });
  });

  content.querySelector('#tim-sort-select')?.addEventListener('change', e => {
    untimedSort = e.target.value;
    localStorage.setItem('rx_timing_sort', untimedSort);
    renderTimingTable();
  });
  content.querySelector('#tim-sort-reverse')?.addEventListener('click', () => {
    untimedReversed = !untimedReversed;
    localStorage.setItem('rx_timing_sort_reversed', untimedReversed ? '1' : '0');
    renderTimingTable();
  });

  content.querySelectorAll('.tim-save-btn').forEach(btn => {
    btn.addEventListener('click', () => onSaveTime(btn.dataset.driverId, session));
  });

  content.querySelectorAll('.tim-status-btn').forEach(btn => {
    btn.addEventListener('click', () => onSaveStatus(btn.dataset.driverId, btn.dataset.status));
  });

  content.querySelectorAll('.tim-edit-btn').forEach(btn => {
    btn.addEventListener('click', () => onEditResult(btn.dataset.driverId));
  });

  // ── MQ : boutons Série S1..Sn / Couloir C1..Cn (sélection unique) ─
  if (session.type === 'MQ') {
    const commitMeta = (driverId, newSerie, newCouloir) => {
      const r = results[driverId] || {};
      // Si la nouvelle série ne peut plus contenir le couloir actuel, on le dé-sélectionne
      if (newSerie && newCouloir) {
        const { sizes } = getSeriesStructure(participants.length);
        if (newCouloir > sizes[newSerie - 1]) newCouloir = null;
      }
      // Si on retire la série, le couloir n'a plus de sens
      if (!newSerie) newCouloir = null;

      const check = validateMeta(driverId, newSerie, newCouloir);
      if (!check.ok) { toast(check.msg, 'error'); return; }

      results[driverId] = { ...r, serie: newSerie, couloir: newCouloir };
      saveMeta(driverId, newSerie, newCouloir);
      // Re-render pour mettre à jour les états disabled/is-active des boutons
      renderTimingTable();
    };

    content.querySelectorAll('.tim-serie-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        if (btn.disabled) return;
        const driverId = btn.dataset.driverId;
        const s = parseInt(btn.dataset.serie, 10);
        const r = results[driverId] || {};
        // Re-clic sur le bouton actif → dé-sélection
        const newSerie = r.serie === s ? null : s;
        commitMeta(driverId, newSerie, r.couloir ?? null);
      });
    });

    content.querySelectorAll('.tim-couloir-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        if (btn.disabled) return;
        const driverId = btn.dataset.driverId;
        const c = parseInt(btn.dataset.couloir, 10);
        const r = results[driverId] || {};
        // Re-clic sur le bouton actif → dé-sélection
        const newCouloir = r.couloir === c ? null : c;
        commitMeta(driverId, r.serie ?? null, newCouloir);
      });
    });
  }

  content.querySelectorAll('.tim-input').forEach(input => {
    const driverId = input.dataset.driverId;
    const field    = input.dataset.field;
    let autoSave   = null;

    // Enregistre le temps puis passe au « mm » du pilote suivant. Le focus
    // est déplacé avant l'enregistrement, qui re-rend la table.
    const commit = () => {
      clearTimeout(autoSave);
      if (readTime(driverId) !== null) {
        const rows = [...content.querySelectorAll('.tim-row--untimed')];
        const idx  = rows.findIndex(r => r.dataset.driverId === driverId);
        const next = rows[idx + 1] ?? rows[0];
        if (next && next.dataset.driverId !== driverId) {
          next.querySelector('.tim-min')?.focus();
          _autoFocused = next.dataset.driverId;
        }
      }
      onSaveTime(driverId, session);
    };

    input.addEventListener('keydown', e => {
      const isTab = e.key === 'Tab' && !e.shiftKey;
      // La saisie des 3 chiffres a déjà avancé au pilote suivant : la
      // tabulation tapée par réflexe ne doit pas sauter à « ss ».
      const extraTab = isTab && field === 'min' && !input.value && _autoFocused === driverId;
      _autoFocused = null;
      if (extraTab) { e.preventDefault(); return; }

      if (field === 'ms' && (isTab || e.key === 'Enter')) {
        e.preventDefault();
        commit();
      } else if (e.key === 'Enter') {
        e.preventDefault();
        const nextField = field === 'min' ? 'tim-sec' : 'tim-ms';
        content.querySelector(`.${nextField}[data-driver-id="${driverId}"]`)?.focus();
      }
    });

    if (field === 'ms') {
      input.addEventListener('input', () => {
        clearTimeout(autoSave);
        if (input.value.length >= 3) autoSave = setTimeout(commit, 200);
      });
    }
  });
}

// ─────────────────────────────────────────────────────────
// ACTIONS TEMPS / STATUTS
// ─────────────────────────────────────────────────────────

/** Temps saisi en ms ; undefined si les champs sont vides, null s'il est invalide. */
function readTime(driverId) {
  const content = document.getElementById('tim-content');
  const minEl = content?.querySelector(`.tim-min[data-driver-id="${driverId}"]`);
  const secEl = content?.querySelector(`.tim-sec[data-driver-id="${driverId}"]`);
  const msEl  = content?.querySelector(`.tim-ms[data-driver-id="${driverId}"]`);
  if (!minEl || !secEl || !msEl) return;

  const min = minEl.value.trim();
  const sec = secEl.value.trim();
  const ms  = msEl.value.trim();
  if (!min && !sec && !ms) return;

  const totalMs = inputToMs(min || '0', sec || '0', ms || '0');
  return totalMs > 0 ? totalMs : null;
}

async function onSaveTime(driverId, session) {
  const totalMs = readTime(driverId);
  if (totalMs === undefined) return;
  if (totalMs === null) {
    toast('Temps invalide — vérifiez les secondes (0-59) et les millisecondes (0-999)', 'error');
    return;
  }

  await saveResult(driverId, totalMs, null);
}

async function onSaveStatus(driverId, status) {
  let manualPosition = null;
  if (status === 'DNF') {
    const posEl = document.querySelector(`.tim-dnf-pos[data-driver-id="${driverId}"]`);
    const pos = posEl ? parseInt(posEl.value) : null;
    if (pos && !isNaN(pos)) manualPosition = pos;
  }
  await saveResult(driverId, null, status, manualPosition);
}

async function onEditResult(driverId) {
  const r = results[driverId];
  const ms = r?.ms;

  // Supprimer le resultat pour remettre le pilote dans la liste "a chronometrer"
  await clearResult(driverId);

  // Pre-remplir les champs avec l'ancien temps
  if (ms) {
    const fields = msToFields(ms);
    setTimeout(() => {
      const content = document.getElementById('tim-content');
      if (!content) return;
      const minEl = content.querySelector(`.tim-min[data-driver-id="${driverId}"]`);
      const secEl = content.querySelector(`.tim-sec[data-driver-id="${driverId}"]`);
      const msEl  = content.querySelector(`.tim-ms[data-driver-id="${driverId}"]`);
      if (minEl) minEl.value = fields.min;
      if (secEl) secEl.value = fields.sec;
      if (msEl)  msEl.value  = fields.mil;
    }, 100);
  }
}

// ─────────────────────────────────────────────────────────
// ÉVÉNEMENTS SÉLECTEURS
// ─────────────────────────────────────────────────────────

function bindEvents() {
  document.getElementById('tim-year')?.addEventListener('change', e => {
    selectedYear = parseInt(e.target.value);
    selectedMeetingId = '';
    selectedSessionId = '';
    loadMeetings();
  });
  document.getElementById('tim-meeting')?.addEventListener('change', e => {
    selectedMeetingId = e.target.value;
    selectedSessionId = '';
    loadSessions();
  });
  document.getElementById('tim-category')?.addEventListener('change', e => {
    selectedCategory = e.target.value;
    selectedSessionId = '';
    loadSessions();
  });
  document.getElementById('tim-session')?.addEventListener('change', async e => {
    selectedSessionId = e.target.value;
    if (unsubResults) { unsubResults(); unsubResults = null; }
    results = {};
    // Vider les références de la session précédente : sinon une manche
    // suivante resterait visible le temps du rechargement.
    _otherMqResults = {};
    _ecResults = {};
    _phaseInterim = {};
    _groupChoices = { groupByDriver: {}, driverIds: [] };
    await loadParticipants();
    await loadResults();
    await loadOtherMqResults();
    await loadEcResults();
    await loadGroups();
    await loadPhaseInterim();
    // Re-rendu une fois les manches precedentes + EC charges : sinon, en
    // mode consultation (la MQ a deja tous ses resultats), le seul rendu
    // declenche par le snapshot results aurait pu courir avant la fin de
    // loadOtherMqResults → cumul affiche = points de la manche seule.
    renderTimingTable();
  });
}

// ─────────────────────────────────────────────────────────
// IMPORT LIVE (ITS, …)
// ─────────────────────────────────────────────────────────

async function triggerLiveImport(session) {
  if (!session || !selectedMeetingId || !selectedCategory) {
    toast('Sélectionnez un meeting, une catégorie et une session', 'error');
    return;
  }
  if (participants.length === 0) {
    toast('Aucun pilote n\'est assigné à cette session', 'warning');
    return;
  }
  const { startImport } = await import('./importTimes.js');
  await startImport({
    session,
    participants,
    meetingId:      selectedMeetingId,
    championshipId: getActiveChampionshipId(),
    category:       selectedCategory,
    saveResult:     (driverId, ms, status) => saveResult(driverId, ms, status),
    saveMeta:       (driverId, serie, couloir) => saveMeta(driverId, serie, couloir),
  });
}

// ─────────────────────────────────────────────────────────
// RECONNAISSANCE PHOTO
// ─────────────────────────────────────────────────────────

function triggerPhotoImport(session) {
  const apiKey = localStorage.getItem('rx_anthropic_key');
  if (!apiKey) {
    toast('Clé API Anthropic non configurée — allez dans ⚙️ Configuration', 'error', 5000);
    return;
  }

  let fileInput = document.getElementById('tim-photo-input');
  if (!fileInput) {
    fileInput = document.createElement('input');
    fileInput.type = 'file';
    fileInput.id = 'tim-photo-input';
    fileInput.accept = 'image/*,application/pdf';
    fileInput.capture = 'environment';
    fileInput.style.display = 'none';
    document.body.appendChild(fileInput);
  }

  fileInput.onchange = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    fileInput.value = '';
    await processPhotoImport(file, session, apiKey);
  };

  fileInput.click();
}

async function processPhotoImport(file, session, apiKey) {
  showPhotoModal(`
    <div class="loading-state">
      <div class="spinner"></div>
      <span>Analyse de la photo en cours…</span>
    </div>
  `, 'Reconnaissance en cours…', false);

  try {
    const isPdf = file.type === 'application/pdf' || file.name?.endsWith('.pdf');
    if (isPdf) {
      showPhotoModal(`<div class="loading-state"><div class="spinner"></div><span>Conversion du PDF en cours…</span></div>`, 'Préparation…', false);
    }
    const base64 = await fileToBase64(file);
    const mediaType = isPdf ? 'image/jpeg'
      : (file.type && file.type.startsWith('image/') ? file.type : 'image/jpeg');

    const pilotsList = participants.map(p =>
      `N°${p.carNumber} - ${p.firstName} ${p.lastName}`
    ).join(', ');

    const sessionLabel = session.type === 'MQ' ? `Manche qualificative ${session.num}`
      : session.type === 'DF' ? `Demi-finale ${session.num}`
      : 'Finale';

    const prompt = `Tu es un assistant de chronométrage pour une compétition de rallycross.

Analyse cette feuille de chronométrage officielle pour la session : ${sessionLabel}

Pilotes engagés dans cette session :
${pilotsList}

Extrais pour chaque pilote visible sur la feuille :
- Le numéro de voiture (N°)
- Le temps total au format mm:ss.mmm (ex: 1:23.456) ou ss.mmm (ex: 45.123)
- Le statut si applicable : DNS (non partant), DNF (abandon), DSQ (disqualifié)

Réponds UNIQUEMENT en JSON valide, sans texte avant ou après, avec ce format exact :
{
  "results": [
    {"carNumber": 12, "time": "1:23.456", "status": null},
    {"carNumber": 8, "time": null, "status": "DNF"},
    {"carNumber": 15, "time": null, "status": "DNS"}
  ],
  "confidence": "high|medium|low",
  "notes": "remarques éventuelles"
}

Si tu ne peux pas lire un temps clairement, mets null pour ce pilote.
Ne fabrique pas de temps — s'il n'est pas lisible, laisse null.`;

    const response = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
        'anthropic-dangerous-direct-browser-access': 'true',
      },
      body: JSON.stringify({
        model: 'claude-opus-4-6',
        max_tokens: 1024,
        messages: [{
          role: 'user',
          content: [
            { type: 'image', source: { type: 'base64', media_type: mediaType, data: base64 } },
            { type: 'text', text: prompt }
          ]
        }]
      })
    });

    if (!response.ok) {
      const err = await response.json();
      throw new Error(err.error?.message || `HTTP ${response.status}`);
    }

    const data = await response.json();
    const text = data.content?.[0]?.text || '';
    const clean = text.replace(/```json|```/g, '').trim();
    const parsed = JSON.parse(clean);
    showValidationModal(parsed.results || [], session, parsed.confidence, parsed.notes);

  } catch (err) {
    console.error('Photo import error:', err);
    showPhotoModal(`
      <div class="config-test-error">
        <span>❌</span>
        <span>Erreur : ${escHtml(err.message)}</span>
      </div>
    `, 'Erreur de reconnaissance', true);
  }
}

async function fileToBase64(file) {
  if (file.type === 'application/pdf' || file.name?.endsWith('.pdf')) {
    return await pdfPageToBase64(file);
  }
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload  = () => resolve(reader.result.split(',')[1]);
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

async function pdfPageToBase64(file) {
  if (!window.pdfjsLib) {
    await new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js';
      script.onload = resolve;
      script.onerror = reject;
      document.head.appendChild(script);
    });
    window.pdfjsLib.GlobalWorkerOptions.workerSrc =
      'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
  }

  const arrayBuffer = await file.arrayBuffer();
  const pdf = await window.pdfjsLib.getDocument({ data: arrayBuffer }).promise;
  const page = await pdf.getPage(1);
  const scale = 2.5;
  const viewport = page.getViewport({ scale });

  const canvas = document.createElement('canvas');
  canvas.width  = viewport.width;
  canvas.height = viewport.height;
  const ctx = canvas.getContext('2d');
  await page.render({ canvasContext: ctx, viewport }).promise;

  const dataUrl = canvas.toDataURL('image/jpeg', 0.92);
  return dataUrl.split(',')[1];
}

function showPhotoModal(bodyHtml, title, showClose) {
  let modal = document.getElementById('tim-photo-modal');
  if (!modal) {
    modal = document.createElement('div');
    modal.id = 'tim-photo-modal';
    modal.className = 'modal-backdrop';
    modal.innerHTML = `
      <div class="modal" style="max-width:560px">
        <div class="modal-header">
          <span class="modal-title" id="tim-photo-modal-title"></span>
          <button class="modal-close" id="tim-photo-modal-close" style="display:none">✕</button>
        </div>
        <div class="modal-body" id="tim-photo-modal-body"></div>
        <div class="modal-footer" id="tim-photo-modal-footer"></div>
      </div>`;
    document.body.appendChild(modal);
    document.getElementById('tim-photo-modal-close')?.addEventListener('click', () => modal.classList.remove('is-open'));
    modal.addEventListener('click', e => { if (e.target === modal) modal.classList.remove('is-open'); });
  }
  document.getElementById('tim-photo-modal-title').textContent = title;
  document.getElementById('tim-photo-modal-body').innerHTML = bodyHtml;
  document.getElementById('tim-photo-modal-footer').innerHTML = '';
  const closeBtn = document.getElementById('tim-photo-modal-close');
  if (closeBtn) closeBtn.style.display = showClose ? '' : 'none';
  modal.classList.add('is-open');
}

function showValidationModal(results, session, confidence, notes) {
  const confidenceLabel = { high: '🟢 Haute', medium: '🟡 Moyenne', low: '🔴 Faible' }[confidence] || '?';

  const rows = results.map(r => {
    const p = participants.find(p => p.carNumber == r.carNumber);
    const name = p ? `${p.firstName} ${p.lastName}` : '⚠️ Non trouvé';
    const timeDisplay = r.time || (r.status ? `<span class="badge badge-${r.status === 'DNF' ? 'dnf' : 'dns'}">${r.status}</span>` : '—');
    return { ...r, name, timeDisplay, found: !!p };
  });

  const bodyHtml = `
    <div class="photo-confidence">
      Confiance : ${confidenceLabel}
      ${notes ? `<span class="text-muted" style="font-size:0.78rem"> — ${escHtml(notes)}</span>` : ''}
    </div>
    <div class="table-wrap" style="margin-top:var(--sp-md)">
      <table>
        <thead><tr>
          <th class="center">N°</th>
          <th>Pilote</th>
          <th class="right">Temps extrait</th>
          <th class="center">Importer</th>
        </tr></thead>
        <tbody>
          ${rows.map((r, i) => `
            <tr class="${!r.found ? 'photo-row-notfound' : ''}">
              <td class="center"><span class="tim-num">${escHtml(r.carNumber)}</span></td>
              <td>${escHtml(r.name)}</td>
              <td class="right">${r.timeDisplay}</td>
              <td class="center">
                ${r.found && (r.time || r.status)
                  ? `<input type="checkbox" class="photo-check" data-idx="${i}" checked style="width:18px;height:18px;accent-color:var(--clr-accent)">`
                  : '<span class="text-muted">—</span>'}
              </td>
            </tr>`).join('')}
        </tbody>
      </table>
    </div>
    <div style="font-size:0.8rem;color:var(--clr-text-3);margin-top:var(--sp-sm)">
      Décochez les lignes à ne pas importer. Les temps existants seront écrasés.
    </div>
  `;

  showPhotoModal(bodyHtml, `📸 Résultats reconnus — ${rows.length} pilote(s)`, true);

  const footer = document.getElementById('tim-photo-modal-footer');
  footer.innerHTML = `
    <button class="btn btn-secondary" id="tim-photo-cancel">Annuler</button>
    <button class="btn btn-primary" id="tim-photo-confirm">✅ Importer les résultats cochés</button>
  `;

  document.getElementById('tim-photo-cancel')?.addEventListener('click', () => {
    document.getElementById('tim-photo-modal').classList.remove('is-open');
  });

  document.getElementById('tim-photo-confirm')?.addEventListener('click', async () => {
    const checked = [...document.querySelectorAll('.photo-check:checked')]
      .map(cb => rows[parseInt(cb.dataset.idx)])
      .filter(r => r.found);

    const btn = document.getElementById('tim-photo-confirm');
    btn.disabled = true;
    btn.textContent = '⏳ Import…';

    let count = 0;
    for (const r of checked) {
      const p = participants.find(p => p.carNumber == r.carNumber);
      if (!p) continue;
      if (r.status) {
        await saveResult(p.driverId, null, r.status);
      } else if (r.time) {
        const ms = parseTimeString(r.time);
        if (ms && ms > 0) {
          await saveResult(p.driverId, ms, null);
          count++;
        }
      }
    }

    document.getElementById('tim-photo-modal').classList.remove('is-open');
    toast(`${count} temps importé(s) depuis la photo ✓`, 'success', 4000);
  });
}

// ─────────────────────────────────────────────────────────
// GRILLES DE DÉPART
// ← FIX OPTION 2 : bloc DF utilise calcInterimStandings au lieu de lire interimStandings Firestore
// ← FIX OPTION 2 : bloc FIN utilise calcInterimStandings au lieu de lire interimStandings Firestore
// ─────────────────────────────────────────────────────────

async function showStartingGrid(session) {
  const { collection, query, where, getDocs } = await import(
    'https://www.gstatic.com/firebasejs/10.12.0/firebase-firestore.js'
  );
  const { calcInterimStandings } = await import('./calc.js');
  await loadGroups();
  // Sessions du championnat de cette phase (toutes sans championnats séparés).
  const sessions = scopedSessions(session);

  let gridHtml = '';
  const label = session.type === 'MQ' ? `Manche qualificative ${session.num}`
    : session.type === 'DF' ? `Demi-finale ${session.num}`
    : 'Finale';

  // ── MQ : séries FFSA ───────────────────────────────────
  if (session.type === 'MQ') {
    const total = participants.length;

    const catMax = getCategoryMaxPerSeries();
    const mode   = getSeriesDistributionMode();
    const seriesSizes = computeSeriesSizes(total, catMax, mode);
    const series = [];
    let cursor = 0;
    for (const size of seriesSizes) {
      series.push(participants.slice(cursor, cursor + size));
      cursor += size;
    }

    gridHtml = series.map((serie, si) => {
      const serieDisplayed = [...serie].reverse();
      return `
        <div class="grid-serie">
          <div class="grid-serie-title">
            Série ${si + 1}${si === series.length - 1 ? ' — <span class="text-accent">Meilleurs qualifiés</span>' : ''}
          </div>
          ${serieDisplayed.map((p, pi) => `
            <div class="grid-row">
              <span class="grid-pos">${pi + 1}</span>
              <span class="grid-num">${escHtml(p.carNumber)}</span>
              <span class="grid-name">${escHtml(p.firstName)} <strong>${escHtml(p.lastName)}</strong></span>
              ${pi === 0 ? '<span class="grid-pole">POLE</span>' : ''}
            </div>
          `).join('')}
        </div>
      `;
    }).join('');
  }

  // ── DF et Finale : grille 3 lignes (3-2-3) ────────────
  if (session.type === 'DF' || session.type === 'FIN') {
    let orderedPilots = [...participants];

    if (session.type === 'DF') {
      const champ0 = getActiveChampionship();
      const qfEnabled = champ0?.sessionConfig?.QF?.enabled;

      if (qfEnabled) {
        // Mode QF→DF : trier par position QF (qualifies d'abord, remplacants en dernier)
        const qualPerQF = champ0?.sessionConfig?.QF?.qualifiedPerQF || 3;
        const dfSessions0 = sessions.filter(s => s.type === 'DF').sort((a, b) => a.num - b.num);
        const qfSessions0 = sessions.filter(s => s.type === 'QF').sort((a, b) => a.num - b.num);
        const dfIdx0 = dfSessions0.findIndex(d => d.id === session.id);

        // QFs qui alimentent cette DF
        const feedQfResults = [];
        for (let q = dfIdx0; q < qfSessions0.length; q += dfSessions0.length) {
          const qf = qfSessions0[q];
          if (!qf) continue;
          const pSnap = await getDocs(query(collection(db, 'sessionParticipants'), where('sessionId', '==', qf.id)));
          const rSnap = await getDocs(query(collection(db, 'results'), where('sessionId', '==', qf.id)));
          const rMap = {};
          rSnap.docs.forEach(d => { rMap[d.data().driverId] = d.data(); });
          const rows0 = pSnap.docs.map(d => d.data()).map(p => ({
            driverId: p.driverId, ms: rMap[p.driverId]?.ms ?? null,
            status: rMap[p.driverId]?.status ?? null,
          }));
          const order0 = r => r.ms ? r.ms : r.status === 'DNF' ? 9e6 : 9e9;
          rows0.sort((a, b) => order0(a) - order0(b));
          let pos0 = 1;
          rows0.forEach(r => { r.qfPosition = (r.ms || r.status === 'DNF') ? pos0++ : null; });
          feedQfResults.push(rows0);
        }

        // Qualified by QF position level
        const qfOrder = {};
        let ord = 0;
        for (let posLevel = 1; posLevel <= qualPerQF; posLevel++) {
          for (const qfRes of feedQfResults) {
            const d = qfRes.find(r => r.qfPosition === posLevel);
            if (d) qfOrder[d.driverId] = ord++;
          }
        }

        // Qualified first, then replacements (anyone not in qfOrder) at the end
        orderedPilots.sort((a, b) => (qfOrder[a.driverId] ?? 9999) - (qfOrder[b.driverId] ?? 9999));
      } else {
        // Mode direct MQ→DF : trier par classement intermediaire
        const interim = await calcInterimStandings(db, sessions, _activeRegulation);
        const intMap = {};
        interim.forEach(r => { intMap[r.driverId] = r.position ?? 99; });
        orderedPilots.sort((a, b) => (intMap[a.driverId] ?? 99) - (intMap[b.driverId] ?? 99));
      }
    }

    if (session.type === 'FIN') {
      const interim = await calcInterimStandings(db, sessions, _activeRegulation);
      const byDriver = {};
      interim.forEach(r => { byDriver[r.driverId] = { pos: r.position }; });
      const { positions } = await loadFinalGrid(session, byDriver);
      orderedPilots.sort((a, b) => positions[a.driverId] - positions[b.driverId]);
    }

    const meeting = allMeetings.find(m => m.id === selectedMeetingId);
    const poleSide = meeting?.poleSide || 'droite';
    const poleLabel = poleSide === 'gauche' ? '◀ Côté gauche' : 'Côté droit ▶';

    // Lire gridLayout depuis le reglement du championnat
    const champ = getActiveChampionship();
    const phaseConfig = session.type === 'DF' ? champ?.sessionConfig?.DF : champ?.sessionConfig?.FIN;
    const gridLayout = phaseConfig?.gridLayout;
    const lanes = gridLayout?.lanes || 5;
    const rows  = gridLayout?.rows  || 3;
    const positions = gridLayout?.positions || {};

    // Construire les assignments depuis gridLayout
    const sortedPositions = Object.entries(positions).sort((a, b) => a[1] - b[1]);
    const assignments = sortedPositions.map(([key, posNum], i) => {
      const [r, c] = key.split('-').map(Number);
      return { ligne: r + 1, couloir: c + 1, pole: i === 0 };
    });

    const grid = {};
    for (let r = 1; r <= rows; r++) grid[r] = [];

    orderedPilots.slice(0, assignments.length).forEach((p, i) => {
      const a = assignments[i];
      if (a) grid[a.ligne].push({ ...a, pilot: p });
    });
    Object.keys(grid).forEach(l => grid[l].sort((a, b) => a.couloir - b.couloir));

    const reverseForDisplay = poleSide === 'droite';
    if (reverseForDisplay) Object.keys(grid).forEach(l => grid[l].reverse());

    const lineLabels = {};
    for (let r = 1; r <= rows; r++) {
      lineLabels[r] = r === 1 ? '1ère ligne' : r + 'ème ligne';
    }

    gridHtml = `
      <div class="grid-note">
        ⭐ Le pilote en pole position choisit librement sa place sur la 1ère ligne
        <span style="margin-left:8px;font-size:0.8rem">${poleLabel}</span>
      </div>
      ${Object.keys(grid).map(Number).sort((a, b) => a - b).map(lineNum => {
        const slots = grid[lineNum];
        if (slots.length === 0) return '';
        return `
          <div class="grid-serie">
            <div class="grid-serie-title">${lineLabels[lineNum]}</div>
            <div class="grid-line-row">
              ${slots.map(s => `
                <div class="grid-line-slot ${s.pole ? 'grid-line-slot--pole' : ''}">
                  <div class="grid-couloir">C${s.couloir}</div>
                  <div class="grid-num">${escHtml(s.pilot.carNumber)}</div>
                  <div class="grid-name-sm">${escHtml(s.pilot.lastName)}</div>
                  ${s.pole ? '<div class="grid-pole">POLE</div>' : ''}
                </div>
              `).join('')}
            </div>
          </div>
        `;
      }).join('')}
    `;
  }

  let modal = document.getElementById('tim-grid-modal');
  if (!modal) {
    modal = document.createElement('div');
    modal.id = 'tim-grid-modal';
    modal.className = 'modal-backdrop';
    modal.innerHTML = `
      <div class="modal" style="max-width:500px">
        <div class="modal-header">
          <span class="modal-title" id="tim-grid-title"></span>
          <button class="modal-close" id="tim-grid-close">✕</button>
        </div>
        <div class="modal-body" id="tim-grid-body"></div>
        <div class="modal-footer">
          <button class="btn btn-primary" id="tim-grid-close2">Fermer</button>
        </div>
      </div>`;
    document.body.appendChild(modal);
    document.getElementById('tim-grid-close')?.addEventListener('click',  () => modal.classList.remove('is-open'));
    document.getElementById('tim-grid-close2')?.addEventListener('click', () => modal.classList.remove('is-open'));
    modal.addEventListener('click', e => { if (e.target === modal) modal.classList.remove('is-open'); });
  }

  document.getElementById('tim-grid-title').textContent = `Grille de départ — ${label}`;
  document.getElementById('tim-grid-body').innerHTML = gridHtml || '<p class="text-muted">Aucun pilote assigné à cette session.</p>';
  modal.classList.add('is-open');
}

// ─────────────────────────────────────────────────────────
// INIT
// ─────────────────────────────────────────────────────────

export function initTiming() {
  document.addEventListener('viewchange', async e => {
    if (e.detail.view === 'timing') {
      renderView();
      await loadActiveRegulation();
      await loadMeetings();
      if (selectedMeetingId && selectedCategory) await loadSessions();
      if (selectedSessionId) {
        await loadParticipants();
        await loadResults();
        await loadOtherMqResults();
        await loadEcResults();
        await loadGroups();
        await loadPhaseInterim();
        renderTimingTable();
      }
    }
  });
  document.addEventListener('championshipchange', async () => {
    // Le bareme du championnat actif a pu changer (cf settings.js qui dispatche
    // l'event apres une sauvegarde). On invalide le cache regulation.
    await loadActiveRegulation();
    await loadMeetings();
  });
}