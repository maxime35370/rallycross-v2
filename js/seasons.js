/* ═══════════════════════════════════════════════
   SEASONS.JS — Liste des saisons proposées dans les sélecteurs d'année
   Plage par défaut (année en cours ±1) + toutes les années réellement
   utilisées par des meetings (lues dans Firestore, mises en cache).
═══════════════════════════════════════════════ */

import { db } from './firebase.js';

const CACHE_KEY = 'rx_season_years';

function readCache() {
  try {
    const arr = JSON.parse(localStorage.getItem(CACHE_KEY) || '[]');
    return Array.isArray(arr) ? arr.map(Number).filter(Number.isInteger) : [];
  } catch { return []; }
}

function writeCache(years) {
  try { localStorage.setItem(CACHE_KEY, JSON.stringify([...new Set(years)])); } catch { /* indisponible */ }
}

/** Années à proposer : défaut ± 1, années en cache, et `extra` (ex. année sélectionnée). Tri décroissant. */
export function seasonYears(...extra) {
  const cur = new Date().getFullYear();
  const set = new Set([cur - 1, cur, cur + 1, ...readCache(), ...extra]);
  return [...set].filter(Number.isInteger).sort((a, b) => b - a);
}

/** Mémorise une année (ex. après création d'un meeting). */
export function rememberSeasonYear(year) {
  if (!Number.isInteger(year)) return;
  writeCache([...readCache(), year]);
}

/** Relit les années des meetings dans Firestore et met le cache à jour. */
export async function refreshSeasonYears() {
  if (!db) return;
  try {
    const { collection, getDocs } = await import(
      'https://www.gstatic.com/firebasejs/10.12.0/firebase-firestore.js'
    );
    const snap = await getDocs(collection(db, 'meetings'));
    const years = snap.docs.map(d => d.data().year).filter(Number.isInteger);
    writeCache([...readCache(), ...years]);
  } catch (err) {
    console.warn('[seasons] lecture des années impossible', err);
  }
}
