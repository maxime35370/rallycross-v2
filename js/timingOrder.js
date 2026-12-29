/* ═══════════════════════════════════════════════
   TIMINGORDER.JS — Ordre d'affichage des pilotes
   « à chronométrer ». Module pur, sans DOM ni Firestore.

   Ne change que l'affichage : l'ordre de `participants` (qui sert à
   composer les séries de la grille) n'est jamais modifié.
═══════════════════════════════════════════════ */

const NOT_STARTED = ['DNS', 'DSQ'];
const CLASSED_LAST = ['DNF', 'DSQ_RACE'];

/** Classement d'une session, du premier au dernier. */
export function compareSessionResult(a, b) {
  const rank = r => NOT_STARTED.includes(r.status) ? 2 : CLASSED_LAST.includes(r.status) ? 1 : 0;
  return rank(a) - rank(b) || (a.ms ?? Infinity) - (b.ms ?? Infinity) || 0;
}

/** { driverId → place } à partir des résultats d'une session. */
export function positionsFromResults(resultsByDriver) {
  const out = {};
  Object.entries(resultsByDriver || {})
    .sort((a, b) => compareSessionResult(a[1], b[1]))
    .forEach(([driverId], i) => { out[driverId] = i + 1; });
  return out;
}

/**
 * Trie une copie des pilotes.
 *
 * @param {Array}   pilots    — { driverId, firstName, lastName, carNumber }
 * @param {string}  mode      — 'auto' | 'alpha' | 'number' | 'previous' | 'interim'
 * @param {object}  positions — { driverId → place } pour 'previous' et 'interim' ;
 *                              les pilotes sans place passent à la fin
 * @param {boolean} reversed  — inverse la liste obtenue
 */
export function orderPilots(pilots, mode, positions = {}, reversed = false) {
  const byNumber = (a, b) =>
    String(a.carNumber).localeCompare(String(b.carNumber), 'fr', { numeric: true });
  const byName = (a, b) =>
    String(a.lastName || '').localeCompare(String(b.lastName || ''), 'fr', { sensitivity: 'base' }) ||
    String(a.firstName || '').localeCompare(String(b.firstName || ''), 'fr', { sensitivity: 'base' });
  const byPosition = (a, b) =>
    (positions[a.driverId] ?? Number.MAX_SAFE_INTEGER) -
    (positions[b.driverId] ?? Number.MAX_SAFE_INTEGER) || byNumber(a, b);

  const compare = { alpha: byName, number: byNumber, previous: byPosition, interim: byPosition }[mode];
  const out = compare ? [...pilots].sort(compare) : [...pilots];
  return reversed ? out.reverse() : out;
}

/**
 * Grille de la finale : les vainqueurs de demi-finale, puis les 2es, puis les
 * 3es. À place égale, le mieux classé à l'issue des manches passe devant.
 *
 * @param {Array}  driverIds — pilotes de la finale
 * @param {Array}  demis     — une liste de documents `results` par demi-finale
 * @param {object} interim   — { driverId → { pos } } après les manches
 * @returns {{ positions: object, dfPos: object }} places 1..n sur la grille, et
 *          place obtenue en demi-finale (absente sans chrono)
 */
export function finalGridOrder(driverIds, demis, interim = {}) {
  const dfPos = {};
  const dfMs  = {};
  demis.forEach(results => {
    results.filter(r => r.ms).sort((a, b) => a.ms - b.ms).forEach((r, i) => {
      dfPos[r.driverId] = i + 1;
      dfMs[r.driverId]  = r.ms;
    });
  });
  const rank = (map, id) => map[id] ?? Number.MAX_SAFE_INTEGER;
  const positions = {};
  [...driverIds]
    .sort((a, b) =>
      rank(dfPos, a) - rank(dfPos, b) ||
      (interim[a]?.pos ?? Number.MAX_SAFE_INTEGER) - (interim[b]?.pos ?? Number.MAX_SAFE_INTEGER) ||
      rank(dfMs, a) - rank(dfMs, b))
    .forEach((id, i) => { positions[id] = i + 1; });
  return { positions, dfPos };
}
