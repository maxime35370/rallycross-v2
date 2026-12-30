/* ═══════════════════════════════════════════════
   GROUPS.JS — Plusieurs championnats dans les mêmes manches
   (ex. WRX et Euro RX en Supercar).

   Les essais et les manches sont communs : les points de chaque manche
   viennent du classement mêlé. Après les manches, chaque groupe a son
   classement intermédiaire, ses phases finales et son championnat.

   Réglage : championnat > catégorie > `groups`.
   Meeting : `groupModes[catégorie]` — 'split' pour les séparer après les
   manches ; sinon catégorie unique, qui compte pour le premier groupe.
   Choix du pilote : document `engagements`, champ `group`.
   Phases finales : sessions QF/DF/FIN portant un champ `group`.
═══════════════════════════════════════════════ */

const PHASES = ['QF', 'DF', 'FIN'];

/** Groupes d'une catégorie ; liste vide s'il y en a moins de deux. */
export function getCategoryGroups(championship, category) {
  const cat = championship?.categories?.find(c => (c.id || c.name) === category);
  const groups = (cat?.groups || []).filter(Boolean);
  return groups.length > 1 ? groups : [];
}

export const SPLIT = 'split';

/**
 * Ce qui se passe à un meeting : SPLIT, ou catégorie unique (le nom du
 * premier groupe) ; null si la catégorie n'a qu'un championnat.
 */
export function meetingGroupChoice(meeting, category, groups) {
  if (!groups.length) return null;
  return meeting?.groupModes?.[category] === SPLIT ? SPLIT : groups[0];
}

/** Groupes à séparer à ce meeting ; vide s'il n'y a rien à séparer. */
export function getMeetingGroups(championship, meeting, category) {
  const groups = getCategoryGroups(championship, category);
  return meetingGroupChoice(meeting, category, groups) === SPLIT ? groups : [];
}

/** Ce meeting compte-t-il pour le championnat de `group` ? */
export function meetingInGroup(championship, meeting, category, group) {
  const choice = meetingGroupChoice(meeting, category, getCategoryGroups(championship, category));
  return choice === null || choice === SPLIT || choice === group;
}

/** « WRX, Euro RX » → ['WRX', 'Euro RX'] (sans doublons). */
export function parseGroups(text) {
  return [...new Set(String(text || '').split(',').map(s => s.trim()).filter(Boolean))];
}

/** Groupe d'un pilote. Sans choix explicite : le premier groupe. */
export function groupOf(driverId, groupByDriver, groups) {
  const g = groupByDriver?.[driverId];
  return groups.includes(g) ? g : groups[0] ?? null;
}

/**
 * Sessions vues par un groupe : essais et manches communs, plus ses propres
 * phases finales. Les sessions communes portent `groupMembers`, que le calcul
 * du classement intermédiaire (calc.js) utilise pour ne classer que le groupe.
 *
 * @param {Array}  sessions      — sessions d'un meeting + catégorie
 * @param {string[]} groups      — groupes de la catégorie ([] : rien ne change)
 * @param {string} group         — groupe voulu
 * @param {object} groupByDriver — { driverId → groupe choisi à l'engagement }
 * @param {string[]} driverIds   — pilotes engagés
 */
export function scopeSessions(sessions, groups, group, groupByDriver = {}, driverIds = []) {
  if (!groups.length || !group) return sessions;
  const members = driverIds.filter(id => groupOf(id, groupByDriver, groups) === group);
  return sessions
    .filter(s => !s.group || s.group === group)
    .map(s => PHASES.includes(s.type) ? s : { ...s, groupMembers: members });
}

/**
 * Ce qu'il faut faire pour que chaque groupe ait ses phases finales.
 * Les phases sans groupe qui portent des données reviennent au premier
 * groupe ; les vides sont converties de la même façon, puis les copies
 * manquantes sont créées pour les autres groupes.
 *
 * @returns {{ toUpdate: Array<{ id, group, label }>, toCreate: object[] }}
 */
export function planGroupPhases(sessions, groups) {
  const toUpdate = [];
  const toCreate = [];
  if (!groups.length) return { toUpdate, toCreate };
  const key = s => `${s.type}|${s.num ?? ''}`;
  const phases = sessions.filter(s => PHASES.includes(s.type));
  const taken = new Set(phases.filter(s => s.group).map(s => `${key(s)}|${s.group}`));
  const models = new Map();

  phases.forEach(s => {
    const base = String(s.label || s.type).split(' — ')[0];
    if (!models.has(key(s))) models.set(key(s), { ...s, label: base });
    if (!s.group && !taken.has(`${key(s)}|${groups[0]}`)) {
      toUpdate.push({ id: s.id, group: groups[0], label: `${base} — ${groups[0]}` });
      taken.add(`${key(s)}|${groups[0]}`);
    }
  });

  models.forEach((model, k) => {
    groups.forEach(group => {
      if (taken.has(`${k}|${group}`)) return;
      const { id, groupMembers, createdAt, ...rest } = model;
      toCreate.push({ ...rest, group, label: `${model.label} — ${group}`, status: 'pending' });
    });
  });

  return { toUpdate, toCreate };
}

/**
 * Ordre d'une liste de sessions : essais et manches tels quels, puis les phases
 * finales par type, championnat et numéro (les ½ d'un championnat ensemble).
 */
export function sortByGroup(sessions, groups) {
  if (!sessions.some(s => s.group)) return sessions;
  const rank = s => [PHASES.indexOf(s.type), groups.indexOf(s.group), s.num ?? 0];
  const phases = sessions.filter(s => PHASES.includes(s.type)).sort((a, b) => {
    const x = rank(a), y = rank(b);
    return (x[0] - y[0]) || (x[1] - y[1]) || (x[2] - y[2]);
  });
  return [...sessions.filter(s => !PHASES.includes(s.type)), ...phases];
}

/** Choix de groupe des engagés d'un meeting + catégorie. */
export async function loadGroupChoices(db, meetingId, category) {
  const out = { groupByDriver: {}, driverIds: [] };
  if (!db || !meetingId || !category) return out;
  const { collection, query, where, getDocs } = await import(
    'https://www.gstatic.com/firebasejs/10.12.0/firebase-firestore.js'
  );
  const snap = await getDocs(query(
    collection(db, 'engagements'),
    where('meetingId', '==', meetingId),
    where('category',  '==', category)
  ));
  snap.docs.forEach(d => {
    const e = d.data();
    out.driverIds.push(e.driverId);
    if (e.group) out.groupByDriver[e.driverId] = e.group;
  });
  return out;
}

/** Sélecteur de groupe pour les barres d'outils ; vide sans groupes. */
export function groupSelectHtml(id, groups, selected) {
  if (!groups.length) return '';
  const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  return `<select class="toolbar-select" id="${id}" aria-label="Championnat">${groups.map(g =>
    `<option value="${esc(g)}" ${g === selected ? 'selected' : ''}>${esc(g)}</option>`).join('')}</select>`;
}
