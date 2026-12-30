/* ═══════════════════════════════════════════════
   CALC.JS — Calculs partagés (standings + sessions)
   Supporte les reglements dynamiques : si un reglement
   est passe en parametre, il est utilise. Sinon, le
   bareme FFSA 2026 par defaut s'applique.
═══════════════════════════════════════════════ */

import { dedupeParticipants } from './utils.js';
import { getCachedResults } from './sessionCache.js';

// ─────────────────────────────────────────────────────────
// BAREME PAR DEFAUT (FFSA 2026) — utilise si aucun reglement
// ─────────────────────────────────────────────────────────

const DEFAULT_POINTS_SCALE = {
  MQ: {
    formula: '44 - position',
    overrides: { 1: 50, 2: 45, 3: 42 },
  },
  QF: {
    formula: null,
    overrides: { 1: 8, 2: 6, 3: 5, 4: 4, 5: 3, 6: 2 },
  },
  DF: {
    formula: null,
    overrides: { 1: 10, 2: 8, 3: 6, 4: 5, 5: 4, 6: 3, 7: 2, 8: 1 },
  },
  FIN: {
    formula: null,
    overrides: { 1: 15, 2: 12, 3: 9, 4: 7, 5: 6, 6: 5, 7: 4, 8: 3 },
  },
};

const DEFAULT_STATUS_RULES = {
  DNF:      { mode: 'engaged_offset', offset: 1 },
  DNS:      { mode: 'fixed', points: 0 },
  DSQ_RACE: { mode: 'fixed', points: 0 },
  DSQ:      { mode: 'fixed', points: 0 },
};

// ─────────────────────────────────────────────────────────
// REPARTITION DES SERIES MQ
// ─────────────────────────────────────────────────────────

/**
 * Repartition des series MQ pour n pilotes engages.
 *
 * Mode 'ffsa' (defaut historique) :
 *   On remplit en priorite avec des series de taille `max`, et la
 *   premiere serie peut etre tres petite. Ex pour n=26, max=5 :
 *     [3, 3, 5, 5, 5, 5]
 *   (recursif : chaque appel ajoute une serie de max sauf la base
 *   qui peut etre 1 ou 2 series asymetriques).
 *
 * Mode 'fia_even' (FIA / Euro RX) :
 *   On distribue le plus uniformement possible avec uniquement deux
 *   tailles : `max` et `max - 1`. Les series de taille reduite sont
 *   placees au DEBUT (pilotes plus lents en qualif), les series
 *   pleines a la FIN (meilleurs qualifies). Ex pour n=26, max=5 :
 *     [4, 4, 4, 4, 5, 5]
 *   Si n est trop petit pour cette regle (ex n=11, max=5 : besoin
 *   de tailles <= 3), on bascule sur une distribution la plus
 *   uniforme possible : ex [3, 4, 4].
 *
 * @param {number} n     — nombre de pilotes
 * @param {number} max   — taille maximale d'une serie
 * @param {string} [mode] — 'ffsa' (defaut) | 'fia_even'
 * @returns {number[]} tailles des series, dans l'ordre
 */
export function computeSeriesSizes(n, max, mode) {
  max = max || 5;
  if (n <= 0) return [];
  if (n <= max) return [n];

  if (mode === 'fia_even') {
    const k = Math.ceil(n / max);
    const base = Math.floor(n / k);
    const remainder = n - base * k;
    // (k - remainder) series de taille `base`, puis `remainder` series
    // de taille `base + 1`. Les plus petites en premier.
    const sizes = [];
    for (let i = 0; i < k - remainder; i++) sizes.push(base);
    for (let i = 0; i < remainder; i++) sizes.push(base + 1);
    return sizes;
  }

  // Mode 'ffsa' (defaut)
  if (n <= max * 2) { const first = Math.floor(n / 2); return [first, n - first]; }
  return [...computeSeriesSizes(n - max, max, mode), max];
}

// ─────────────────────────────────────────────────────────
// CALCUL DE POINTS GENERIQUE (depuis un pointsScale)
// ─────────────────────────────────────────────────────────

/**
 * Evalue une formule de points avec la variable 'position'.
 * @param {string|null} formula — ex: '44 - position'
 * @param {number} position
 * @returns {number|null}
 */
function evalFormula(formula, position) {
  if (!formula || !formula.trim()) return null;
  try {
    // eslint-disable-next-line no-new-func
    const result = Function('position', `"use strict"; return (${formula})`)(position);
    if (typeof result !== 'number' || !isFinite(result)) return null;
    return Math.max(0, Math.round(result));
  } catch {
    return null;
  }
}

/**
 * Calcule les points pour une position donnee selon un scale (formula + overrides).
 * @param {number} position
 * @param {{ formula?: string|null, overrides?: object }} scale
 * @returns {number}
 */
export function calcPointsFromScale(position, scale) {
  if (!position || position <= 0) return 0;
  if (!scale) return 0;
  const overrides = scale.overrides || {};
  if (overrides[position] !== undefined) return overrides[position];
  const computed = evalFormula(scale.formula, position);
  return computed !== null ? computed : 0;
}

/**
 * Calcule les points pour un statut special (DNF, DNS, DSQ, DSQ_RACE).
 * @param {string} status
 * @param {string} sessionType — 'MQ', 'DF', 'FIN'
 * @param {number} totalEngaged
 * @param {object} [regulation] — reglement optionnel
 * @returns {number}
 */
export function calcStatusPoints(status, sessionType, totalEngaged, regulation) {
  const rules = regulation?.statusRules || DEFAULT_STATUS_RULES;
  const scale = (regulation?.pointsScale || DEFAULT_POINTS_SCALE)[sessionType];
  const rule  = rules[status];
  if (!rule) return 0;

  if (rule.mode === 'engaged_offset') {
    return calcPointsFromScale(totalEngaged + (rule.offset || 1), scale);
  }
  return rule.points ?? 0;
}

// ─────────────────────────────────────────────────────────
// BAREMES (avec support reglement optionnel)
// ─────────────────────────────────────────────────────────

/**
 * Points MQ pour une position.
 * @param {number} position
 * @param {object} [regulation] — reglement optionnel
 */
export function mqPoints(position, regulation) {
  const scale = (regulation?.pointsScale || DEFAULT_POINTS_SCALE).MQ;
  return calcPointsFromScale(position, scale);
}

/**
 * Points bonus EC (top 5 → 5/4/3/2/1).
 * @param {number} position
 * @param {object} [regulation] — reglement optionnel (ecBonus dans pointsScale)
 */
export function ecBonusPoints(position, regulation) {
  // EC bonus : si le reglement a un ecBonus scale, l'utiliser
  if (regulation?.pointsScale?.EC_BONUS) {
    return calcPointsFromScale(position, regulation.pointsScale.EC_BONUS);
  }
  // Defaut FFSA : top 5 → 6 - position
  if (position <= 5) return 6 - position;
  return 0;
}

/**
 * Points intermediaires (position → bonus classement interim).
 * @param {number} position
 * @param {object} [regulation] — reglement optionnel (interimBonus dans pointsScale)
 */
export function interimPoints(position, regulation) {
  // Si explicitement desactive
  if (regulation?.interimPointsEnabled === false) return 0;
  if (regulation?.pointsScale?.INTERIM) {
    return calcPointsFromScale(position, regulation.pointsScale.INTERIM);
  }
  // Defaut FFSA : max(0, 17 - position)
  return Math.max(0, 17 - position);
}

/**
 * Points QF pour une position.
 * @param {number} position
 * @param {object} [regulation]
 */
export function qfPoints(position, regulation) {
  const scale = (regulation?.pointsScale || DEFAULT_POINTS_SCALE).QF;
  if (!scale) return 0;
  return calcPointsFromScale(position, scale);
}

/**
 * Points DF pour une position.
 * @param {number} position
 * @param {object} [regulation]
 */
export function dfPoints(position, regulation) {
  const scale = (regulation?.pointsScale || DEFAULT_POINTS_SCALE).DF;
  return calcPointsFromScale(position, scale);
}

/**
 * Points Finale pour une position.
 * @param {number} position
 * @param {object} [regulation]
 */
export function finPoints(position, regulation) {
  const scale = (regulation?.pointsScale || DEFAULT_POINTS_SCALE).FIN;
  return calcPointsFromScale(position, scale);
}

// ─────────────────────────────────────────────────────────
// HELPERS FIRESTORE
// ─────────────────────────────────────────────────────────

export async function getResults(db, sessionId) {
  if (!db || !sessionId) return [];

  // Manche EC/MQ déjà complète (tous les pilotes ont un temps ou un statut) :
  // un seul document de cache remplace la lecture de tous les documents
  // individuels. Absent (manche pas encore terminée, ou type non mis en
  // cache) → on retombe sur la lecture directe ci-dessous.
  const cached = await getCachedResults(db, sessionId);
  if (cached) return cached;

  const { collection, query, where, getDocs } = await import(
    'https://www.gstatic.com/firebasejs/10.12.0/firebase-firestore.js'
  );
  const snap = await getDocs(query(
    collection(db, 'results'),
    where('sessionId', '==', sessionId)
  ));
  return snap.docs.map(d => ({ id: d.id, ...d.data() }));
}

export async function getParticipants(db, sessionId) {
  if (!db || !sessionId) return [];
  const { collection, query, where, getDocs } = await import(
    'https://www.gstatic.com/firebasejs/10.12.0/firebase-firestore.js'
  );
  const snap = await getDocs(query(
    collection(db, 'sessionParticipants'),
    where('sessionId', '==', sessionId)
  ));
  // Dedoublonnage defensif : des inscriptions en double existent en base,
  // heritees de l'ancienne ecriture par addDoc. Les compter deux fois
  // gonflerait le nombre d'engages, donc les points attribues aux abandons
  // (statusRules DNF, mode 'engaged_offset'), et ferait apparaitre le pilote
  // deux fois au classement de la manche.
  const rows = snap.docs.map(d => ({ id: d.id, ...d.data() }));
  return dedupeParticipants(rows, sessionId).participants;
}

// ─────────────────────────────────────────────────────────
// CALCUL CLASSEMENT EC
// ─────────────────────────────────────────────────────────

/**
 * Version PURE du classement EC : ne touche pas a Firestore, donc testable
 * et reutilisable par le module de projection (qui recharge les documents
 * en amont pour tout un meeting d'un coup au lieu d'une requete par session).
 *
 * @param {Array} participants — documents sessionParticipants de la session EC
 * @param {Array} results      — documents results de la session EC
 * @param {object} [regulation]
 * @returns {Array} lignes triees avec position et bonusPoints
 */
export function buildEcStandings(participants = [], results = [], regulation) {
  const resultMap = {};
  results.forEach(r => { resultMap[r.driverId] = r; });

  const rows = participants.map(p => ({
    driverId:  p.driverId,
    carNumber: p.carNumber,
    firstName: p.firstName,
    lastName:  p.lastName,
    ms:        resultMap[p.driverId]?.ms     ?? null,
    status:    resultMap[p.driverId]?.status ?? null,
  }));

  rows.sort((a, b) => {
    const aOut = !a.ms && a.status;
    const bOut = !b.ms && b.status;
    if (aOut && !bOut) return 1;
    if (!aOut && bOut) return -1;
    return (a.ms ?? Infinity) - (b.ms ?? Infinity);
  });

  let pos = 1;
  return rows.map(r => {
    const hasTime  = r.ms != null;
    const position = hasTime ? pos++ : null;
    const bonus    = hasTime ? ecBonusPoints(position, regulation) : 0;
    return { ...r, position, bonusPoints: bonus };
  });
}

export async function calcEcStandings(db, sessions, regulation) {
  const ecSession = sessions.find(s => s.type === 'EC');
  if (!ecSession) return [];
  const results      = await getResults(db, ecSession.id);
  const participants = await getParticipants(db, ecSession.id);
  return buildEcStandings(participants, results, regulation);
}

// ─────────────────────────────────────────────────────────
// CALCUL CLASSEMENT MQ (une manche)
// ─────────────────────────────────────────────────────────

/**
 * Version PURE du classement d'une manche qualificative.
 *
 * Reproduit exactement le comportement historique, y compris ses conventions
 * de placement des statuts, qui doivent etre respectees a l'identique par
 * toute simulation sous peine de rendre historique et projection incomparables :
 *   • DNF      → position = engages + 1 (tous les DNF a la meme position) ;
 *   • DSQ_RACE → position = engages + 3 ;
 *   • DNS/DSQ  → position = null (hors classement de la manche) ;
 *   • sans temps ni statut → position null et points null (non couru).
 *
 * @param {Array} participants — documents sessionParticipants de la manche
 * @param {Array} results      — documents results de la manche
 * @param {object} [regulation]
 * @returns {Array}
 */
export function buildMqStandings(participants = [], results = [], regulation) {
  const resultMap = {};
  results.forEach(r => { resultMap[r.driverId] = r; });

  const rows = participants.map(p => ({
    driverId:  p.driverId,
    carNumber: p.carNumber,
    firstName: p.firstName,
    lastName:  p.lastName,
    ms:        resultMap[p.driverId]?.ms     ?? null,
    status:    resultMap[p.driverId]?.status ?? null,
  }));

  const totalEngaged = rows.length;

  const finished = rows.filter(r => r.ms && !r.status).sort((a, b) => a.ms - b.ms);
  const dnf      = rows.filter(r => r.status === 'DNF');
  const dsqRace  = rows.filter(r => r.status === 'DSQ_RACE');
  const dns      = rows.filter(r => r.status === 'DNS');
  const dsq      = rows.filter(r => r.status === 'DSQ');
  const noResult = rows.filter(r => !r.ms && !r.status);

  let pos = 1;
  const result = [];
  finished.forEach(r => result.push({ ...r, position: pos++, points: mqPoints(pos - 1, regulation) }));
  dnf.forEach(r     => result.push({ ...r, position: totalEngaged + 1, points: calcStatusPoints('DNF', 'MQ', totalEngaged, regulation) }));
  dsqRace.forEach(r => result.push({ ...r, position: totalEngaged + 3, points: calcStatusPoints('DSQ_RACE', 'MQ', totalEngaged, regulation) }));
  dns.forEach(r     => result.push({ ...r, position: null, points: calcStatusPoints('DNS', 'MQ', totalEngaged, regulation) }));
  dsq.forEach(r     => result.push({ ...r, position: null, points: calcStatusPoints('DSQ', 'MQ', totalEngaged, regulation) }));
  noResult.forEach(r => result.push({ ...r, position: null, points: null }));

  return result;
}

export async function calcMqStandings(db, session, regulation) {
  const results      = await getResults(db, session.id);
  const participants = await getParticipants(db, session.id);
  return buildMqStandings(participants, results, regulation);
}

// ─────────────────────────────────────────────────────────
// TIEBREAKER CLASSEMENT INTERMÉDIAIRE
// ─────────────────────────────────────────────────────────

/**
 * Compare deux entrees pilote pour departager un ex aequo de points au
 * classement intermediaire. Utilise les positions (mqPos) et chronos
 * (mqMs) collectes par num de manche.
 *
 * Modes supportes (regulation.interimTiebreaker) :
 *  - 'last_manche_time'         : meilleur chrono de la derniere manche
 *                                 disputee (defaut FFSA). On itere des
 *                                 nums les plus recents aux plus anciens
 *                                 et on prend le 1er ou les deux pilotes
 *                                 ont un chrono.
 *  - 'best_positions_then_time' : (FIA / Euro RX) on trie les positions
 *                                 de chaque pilote en ordre croissant
 *                                 (meilleure d'abord) puis on compare
 *                                 element par element. Si toutes les
 *                                 positions sont egales, fallback sur
 *                                 le chrono de la derniere manche
 *                                 disputee (verifie sur cas reels du
 *                                 championnat).
 *  - 'best_overall_time'        : alias (deprecated) de
 *                                 'best_positions_then_time' pour compat
 *                                 avec les anciennes configs.
 *
 * Retourne :
 *  - une valeur < 0 si a doit etre devant b
 *  - une valeur > 0 si b doit etre devant a
 *  - 0 si vraiment ex aequo (ou pas de mode tiebreaker actif)
 *
 * @param {{ mqMs?: object, mqPos?: object }} a — pilote A avec
 *   mqMs = { numManche -> ms } et mqPos = { numManche -> position }
 * @param {{ mqMs?: object, mqPos?: object }} b — pilote B
 * @param {object} regulation — peut contenir interimTiebreaker
 * @param {number[]} mqNumsDescending — nums des manches du plus recent
 *                                      au plus ancien (pour 'last_manche_time')
 */
export function compareInterimTiebreaker(a, b, regulation, mqNumsDescending = []) {
  const mode = regulation?.interimTiebreaker;
  const aMs  = a?.mqMs  || {};
  const bMs  = b?.mqMs  || {};
  const aPos = a?.mqPos || {};
  const bPos = b?.mqPos || {};

  if (mode === 'last_manche_time') {
    // Departage au RESULTAT de la manche la plus recente : on compare la
    // place obtenue (mqPos), pas le chrono brut. Un finisseur a une place
    // 1..N ; un pilote classe DNF a la place engaged+1, donc derriere tous
    // les finisseurs de cette manche. Ainsi un abandon en derniere manche
    // place le pilote derriere ceux qui l'ont terminee, sans remonter
    // (a tort) aux manches precedentes ou il aurait pu etre plus rapide.
    // On ne remonte d'une manche que si les deux pilotes ont exactement la
    // meme place (ex. tous deux DNF la meme manche) ou aucun resultat.
    for (const n of mqNumsDescending) {
      const ap = aPos[n];
      const bp = bPos[n];
      const aHas = ap != null;
      const bHas = bp != null;
      if (!aHas && !bHas) continue;            // ni l'un ni l'autre classe
      if (aHas !== bHas) return aHas ? -1 : 1;  // un classe, l'autre non
      if (ap !== bp) return ap - bp;            // place plus basse = devant
      // places identiques → manche precedente
    }
    return 0;
  }

  if (mode === 'best_positions_then_time' || mode === 'best_overall_time') {
    // 1. Trier les positions de chaque pilote en ordre croissant
    //    (1ere position = meilleure). Les manches non finies (DNF/DNS/DSQ
    //    ou non-couru) ont mqPos[n] = null/undefined : on les filtre.
    const aPositions = Object.values(a?.mqPos || {})
      .filter(p => p != null && isFinite(p))
      .sort((x, y) => x - y);
    const bPositions = Object.values(b?.mqPos || {})
      .filter(p => p != null && isFinite(p))
      .sort((x, y) => x - y);

    // 2. Comparer element par element. La 1ere difference departage
    //    (plus petit = meilleure place = devant). Si un pilote a moins
    //    de positions, les manquantes sont traitees comme Infinity.
    const len = Math.max(aPositions.length, bPositions.length);
    for (let i = 0; i < len; i++) {
      const ap = aPositions[i] ?? Infinity;
      const bp = bPositions[i] ?? Infinity;
      if (ap !== bp) return ap - bp;
    }

    // 3. Toutes les positions sont egales → fallback sur le chrono de
    //    la DERNIERE manche disputee (regle FIA officielle, verifiee
    //    sur des cas reels du championnat). On itere des nums les plus
    //    recents aux plus anciens et on prend le 1er ou les deux pilotes
    //    ont un chrono.
    for (const n of mqNumsDescending) {
      const at = aMs[n];
      const bt = bMs[n];
      if (at != null && bt != null) return at - bt;
    }
    return 0;
  }

  return 0;
}

// ─────────────────────────────────────────────────────────
// CALCUL CLASSEMENT INTERMÉDIAIRE
// ─────────────────────────────────────────────────────────

/**
 * Seuil par defaut de manches classees exigees pour figurer au classement
 * intermediaire. C'est la regle FFSA historique de l'application ; elle est
 * desormais surchargeable parce qu'elle est une regle d'ATTRIBUTION DES POINTS
 * intermediaires, pas une regle de classement : l'appliquer a un checkpoint
 * intermediaire (etat apres Q1) viderait le classement de tous ses pilotes.
 * Toute la chaine existante (standings.js, championship.js, stats.js) appelle
 * sans option et conserve donc strictement le comportement d'origine.
 */
export const DEFAULT_MIN_CLASSIFIED_RACES = 2;

/**
 * Version PURE du classement intermediaire.
 *
 * @param {Array} raceStandings — [{ num, rows }] ou rows = sortie de
 *        buildMqStandings() pour la manche `num`. L'ordre n'importe pas :
 *        le tri par num est fait ici.
 * @param {object} [ecBonus]    — { driverId → points bonus essais }
 * @param {object} [regulation]
 * @param {object} [options]
 * @param {number} [options.minClassifiedRaces=2] — manches classees exigees
 * @returns {Array} standings tries avec position et interimPoints
 */
export function buildInterimStandings(raceStandings, ecBonus = {}, regulation, options) {
  const minClassifiedRaces = options?.minClassifiedRaces ?? DEFAULT_MIN_CLASSIFIED_RACES;
  const races = [...(raceStandings || [])].sort((a, b) => a.num - b.num);
  if (races.length === 0) return [];

  // Collecter tous les pilotes et leurs points + chronos MQ
  const driverMap = {};
  for (const race of races) {
    (race.rows || []).forEach(r => {
      if (!driverMap[r.driverId]) {
        driverMap[r.driverId] = {
          driverId:  r.driverId,
          carNumber: r.carNumber,
          firstName: r.firstName,
          lastName:  r.lastName,
          mqPoints:  {},
          mqPos:     {},
          mqMs:      {},   // chrono par num de MQ (uniquement si finisseur)
          mqCount:   0,
        };
      }
      if (r.points !== null && r.points !== undefined) {
        driverMap[r.driverId].mqPoints[race.num] = r.points ?? 0;
        driverMap[r.driverId].mqPos[race.num]    = r.position;
        if (r.ms != null && !r.status) {
          driverMap[r.driverId].mqMs[race.num] = r.ms;
        }
        if (r.status !== 'DNS' && r.status !== 'DSQ') {
          driverMap[r.driverId].mqCount++;
        }
      }
    });
  }

  const eligible = Object.values(driverMap).filter(d => d.mqCount >= minClassifiedRaces);

  eligible.forEach(d => {
    d.totalMqPoints = Object.values(d.mqPoints).reduce((s, p) => s + p, 0);
    d.ecBonus       = ecBonus?.[d.driverId] ?? 0;
    d.totalPoints   = d.totalMqPoints + d.ecBonus;
  });

  // Tiebreaker : nums des manches du plus recent au plus ancien (pour
  // departager par chrono de la derniere manche le cas echeant).
  const mqNumsDescending = races.map(s => s.num).sort((a, b) => b - a);
  const tiebreakerMode   = regulation?.interimTiebreaker;

  // Tri en cas d'egalite de points :
  //  - Si un mode tiebreaker est defini -> on l'applique directement
  //    (la regle officielle FFSA est "meilleur chrono dernier MQ", la regle
  //    FIA est "meilleures positions triees puis chrono").
  //  - Sinon (vieux championnats sans config tiebreaker) -> on conserve
  //    l'ancien comportement : comparer les points de chaque manche du
  //    plus recent au plus ancien.
  eligible.sort((a, b) => {
    if (b.totalPoints !== a.totalPoints) return b.totalPoints - a.totalPoints;
    if (tiebreakerMode) {
      return compareInterimTiebreaker(a, b, regulation, mqNumsDescending);
    }
    for (const n of mqNumsDescending) {
      const pa = a.mqPoints[n] ?? -1;
      const pb = b.mqPoints[n] ?? -1;
      if (pb !== pa) return pb - pa;
    }
    return 0;
  });

  // Positions + points intermédiaires : detection des ex aequo
  let pos = 1;
  eligible.forEach((d, i) => {
    if (i > 0) {
      const prev = eligible[i - 1];
      let sameAll = d.totalPoints === prev.totalPoints;
      if (sameAll && tiebreakerMode) {
        // Si tiebreaker defini, on s'appuie uniquement sur lui pour
        // l'ex aequo : sameAll si compareInterimTiebreaker == 0.
        sameAll = compareInterimTiebreaker(d, prev, regulation, mqNumsDescending) === 0;
      } else if (sameAll) {
        // Comportement legacy : ex aequo si tous les points par manche
        // sont identiques.
        for (const n of mqNumsDescending) {
          if ((d.mqPoints[n] ?? -1) !== (prev.mqPoints[n] ?? -1)) { sameAll = false; break; }
        }
      }
      if (!sameAll) pos = i + 1;
    }
    d.position      = pos;
    d.interimPoints = interimPoints(pos, regulation);
  });

  return eligible;
}

/**
 * @param {object} db          - instance Firestore
 * @param {Array}  sessions    - sessions du meeting+catégorie courant
 * @param {object} [regulation] - reglement optionnel
 * @param {object} [options]   - { minClassifiedRaces } (defaut : 2)
 * @returns {Array} standings triés avec position et interimPoints
 */
export async function calcInterimStandings(db, sessions, regulation, options) {
  const mqSessions = sessions.filter(s => s.type === 'MQ');
  if (mqSessions.length === 0) return [];

  // Lecture : résultats + participants de l'EC et de chaque MQ, en parallèle.
  // Le calcul lui-même est délégué à la version pure ci-dessous, pour qu'un
  // appelant qui détient déjà ces données (écoute temps réel) obtienne
  // exactement le même classement sans relire la base.
  const ecSession = sessions.find(s => s.type === 'EC');
  const resultsBySession = {};
  const participantsBySession = {};
  await Promise.all([ecSession, ...mqSessions].filter(Boolean).map(async s => {
    const [res, parts] = await Promise.all([getResults(db, s.id), getParticipants(db, s.id)]);
    resultsBySession[s.id] = res;
    participantsBySession[s.id] = parts;
  }));

  return buildInterimFromData(sessions, resultsBySession, participantsBySession, regulation, options);
}

/**
 * Version PURE de calcInterimStandings : aucune lecture Firestore.
 *
 * @param {Array}  sessions              — sessions du meeting + catégorie
 * @param {object} resultsBySession      — { sessionId → documents results }
 * @param {object} participantsBySession — { sessionId → documents sessionParticipants (dédoublonnés) }
 * @param {object} [regulation]
 * @param {object} [options]             — { minClassifiedRaces } (défaut : 2)
 * @returns {Array} mêmes lignes que calcInterimStandings
 */
export function buildInterimFromData(sessions, resultsBySession = {}, participantsBySession = {}, regulation, options) {
  const mqSessions = sessions.filter(s => s.type === 'MQ').sort((a, b) => a.num - b.num);
  if (mqSessions.length === 0) return [];

  // Championnats partageant les manches (cf. groups.js) : les points de
  // manche viennent du classement mêlé, seuls les pilotes du groupe sont
  // ensuite classés à l'intermédiaire.
  const members = mqSessions[0].groupMembers ? new Set(mqSessions[0].groupMembers) : null;
  const inGroup = rows => members ? rows.filter(r => members.has(r.driverId)) : rows;

  // Points bonus EC
  const ecSession = sessions.find(s => s.type === 'EC');
  const ecStandings = ecSession
    ? buildEcStandings(participantsBySession[ecSession.id] || [], resultsBySession[ecSession.id] || [], regulation)
    : [];
  const ecBonus = {};
  ecStandings.forEach(r => { ecBonus[r.driverId] = r.bonusPoints ?? 0; });

  const raceStandings = mqSessions.map(mq => ({
    num: mq.num,
    rows: inGroup(buildMqStandings(participantsBySession[mq.id] || [], resultsBySession[mq.id] || [], regulation)),
  }));

  return buildInterimStandings(raceStandings, ecBonus, regulation, options);
}

/**
 * Composition de la grille de la finale, de la pole à la dernière place :
 * les vainqueurs de demi-finale, puis les 2es, etc. À place égale, le mieux
 * classé au classement intermédiaire passe devant. Les autres finalistes
 * (repêchés, ajouts manuels, catégorie sans demi-finale) suivent, dans
 * l'ordre de l'intermédiaire.
 *
 * Source unique pour les pages Sessions et Chronométrage.
 *
 * @param {object} data
 * @param {Array}  data.demis      — par demi-finale (dans l'ordre DF1, DF2), la
 *                                   liste { driverId, ms, status } de ses pilotes
 * @param {Array}  data.finalists  — driverIds présents en finale
 * @param {object} [data.interimPos] — { driverId → place à l'intermédiaire }
 * @param {number} [data.qualPerDF]  — qualifiés par demi-finale
 * @returns {{ order: string[], dfPos: object }} dfPos : place en demi-finale
 */
export function finalGridOrder({ demis = [], finalists = [], interimPos = {}, qualPerDF = 4 }) {
  const byInterim = (a, b) => (interimPos[a] ?? 999) - (interimPos[b] ?? 999);
  const ranked = demis.map(rows => rows
    .filter(r => r.ms || r.status === 'DNF')
    .sort((a, b) => (a.ms || 9e6) - (b.ms || 9e6))
    .map(r => r.driverId));
  const dfPos = {};
  ranked.forEach(ids => ids.forEach((id, i) => { dfPos[id] = i + 1; }));

  const inFinal = new Set(finalists);
  const order = [];
  for (let i = 0; i < qualPerDF; i++) {
    order.push(...ranked.map(ids => ids[i]).filter(id => inFinal.has(id)).sort(byInterim));
  }
  const placed = new Set(order);
  order.push(...finalists.filter(id => !placed.has(id)).sort(byInterim));
  return { order, dfPos };
}
