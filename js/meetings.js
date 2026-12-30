/* ═══════════════════════════════════════════════
   MEETINGS.JS — Gestion des meetings
   CRUD + génération automatique des sessions Firestore
═══════════════════════════════════════════════ */

import { db } from './firebase.js';
import { toast } from './app.js';
import { escHtml, sanitize, formatDate, CATEGORIES } from './utils.js';
import { logAudit } from './audit.js';
import { seasonYears, rememberSeasonYear } from './seasons.js';
import { requireAuth } from './auth.js';
import { generateQrHtml, getSpectatorMeetingUrl } from './qrcode.js';
import { getActiveChampionshipId, getActiveChampionship } from './context.js';
import { getCategoryGroups, meetingGroupChoice, SPLIT } from './groups.js';
import { buildSessionTemplates, planSessionSync, describeSessionDataLoss } from './meetingSessionsSync.js';

// ─────────────────────────────────────────────────────────
// CONSTANTES
// ─────────────────────────────────────────────────────────

// Les gabarits de sessions vivent dans meetingSessionsSync.js (règlement + nbMQ).

const NB_MQ_OPTIONS = [1, 2, 3, 4];

// ─────────────────────────────────────────────────────────
// ÉTAT LOCAL
// ─────────────────────────────────────────────────────────

let allMeetings  = [];
let unsubscribe  = null;
let editingId    = null;
let filterYear   = new Date().getFullYear();

// ─────────────────────────────────────────────────────────
// HELPERS
// ─────────────────────────────────────────────────────────

/**
 * Génère le nom affiché d'un meeting depuis sa date et son lieu.
 */
function meetingName(meeting) {
  const d = meeting.date
    ? new Date(meeting.date).toLocaleDateString('fr-FR', { day: '2-digit', month: '2-digit', year: 'numeric' })
    : '??/??/????';
  return `${d} — ${meeting.location || '?'}`;
}

/**
 * Formate une date ISO (YYYY-MM-DD) en dd/mm/yyyy.
 */
function isoToDisplay(iso) {
  if (!iso) return '—';
  const [y, m, d] = iso.split('-');
  return `${d}/${m}/${y}`;
}

// ─────────────────────────────────────────────────────────
// FIRESTORE — MEETINGS
// ─────────────────────────────────────────────────────────

async function loadMeetings() {
  if (!db) { toast('Firebase non connecté', 'error'); return; }

  const { collection, query, where, orderBy, onSnapshot } = await import(
    'https://www.gstatic.com/firebasejs/10.12.0/firebase-firestore.js'
  );

  if (unsubscribe) unsubscribe();

  // Charger TOUS les meetings de l'annee, filtrage championnat cote client
  const q = query(
    collection(db, 'meetings'),
    where('year', '==', filterYear),
    orderBy('date', 'asc')
  );

  unsubscribe = onSnapshot(q, snap => {
    const all = snap.docs.map(d => ({ id: d.id, ...d.data() }));
    const champId = getActiveChampionshipId();
    allMeetings = champId
      ? all.filter(m => m.championshipId === champId || !m.championshipId)
      : all;
    renderTable();
  }, err => {
    console.error(err);
    toast('Erreur de chargement des meetings', 'error');
  });
}

async function saveMeeting(data) {
  if (!db) { toast('Firebase non connecté', 'error'); return null; }
  if (!requireAuth()) return null;

  const { collection, doc, addDoc, updateDoc, writeBatch } = await import(
    'https://www.gstatic.com/firebasejs/10.12.0/firebase-firestore.js'
  );

  try {
    if (editingId) {
      const ref = doc(db, 'meetings', editingId);
      const existing = allMeetings.find(m => m.id === editingId);

      // Les sessions du meeting doivent suivre le formulaire : une MQ en
      // moins disparaît de l'onglet Sessions, une catégorie ajoutée reçoit
      // ses sessions. Demande confirmation si des données seraient perdues ;
      // un refus annule TOUTE la modification (rien n'est écrit).
      const sync = await syncMeetingSessions(editingId, { ...existing, ...data });
      if (sync === null) return null;

      await updateDoc(ref, {
        date:       data.date,
        location:   data.location,
        year:       data.year,
        categories: data.categories,
        nbMQ:       data.nbMQ,
        poleSide:   data.poleSide,
        groupModes: data.groupModes,
      });
      logAudit('update', 'meeting', editingId, {
        label: `${data.location} ${data.date}`,
        sessionsCreated: sync.created, sessionsDeleted: sync.deleted,
      });
      const detail = [];
      if (sync.created) detail.push(`${sync.created} session${sync.created > 1 ? 's' : ''} créée${sync.created > 1 ? 's' : ''}`);
      if (sync.deleted) detail.push(`${sync.deleted} supprimée${sync.deleted > 1 ? 's' : ''}`);
      toast(`Meeting modifié ✓${detail.length ? ' — ' + detail.join(', ') : ''}`, 'success');
      return editingId;

    } else {
      // Création du meeting (lie au championnat actif)
      const champId = getActiveChampionshipId();
      const meetRef = await addDoc(collection(db, 'meetings'), {
        ...data,
        championshipId: champId || null,
        createdAt: new Date(),
      });

      // Génération automatique des sessions dans un batch
      await generateSessions(meetRef.id, data);

      logAudit('create', 'meeting', meetRef.id, { label: `${data.location} ${data.date}` });
      toast('Meeting créé + sessions générées ✓', 'success');
      return meetRef.id;
    }
  } catch (err) {
    console.error(err);
    toast('Erreur lors de la sauvegarde', 'error');
    return null;
  }
}

/**
 * Genere les sessions Firestore pour un meeting.
 * Respecte le reglement du championnat actif :
 * - EC : seulement si enabled dans le reglement
 * - QF : seulement si enabled dans le reglement
 * - Nombre de MQ, DF, QF : selon le reglement
 */
async function generateSessions(meetingId, meetingData) {
  const { collection, writeBatch, doc } = await import(
    'https://www.gstatic.com/firebasejs/10.12.0/firebase-firestore.js'
  );

  // Charger le reglement du championnat actif
  const champ = getActiveChampionship();
  const sc = champ?.sessionConfig || {};

  const batch = writeBatch(db);
  const sessionsCol = collection(db, 'sessions');

  // Gabarits selon le règlement (EC / MQ / QF / DF / FIN) — partagés avec
  // la synchronisation à l'édition, pour que les deux chemins produisent
  // exactement les mêmes sessions.
  const templates = buildSessionTemplates(sc, meetingData.nbMQ);

  // Creer une session par template x categorie
  meetingData.categories.forEach(category => {
    templates.forEach(tpl => {
      batch.set(doc(sessionsCol), newSessionDoc(meetingId, meetingData, category, tpl));
    });
  });

  await batch.commit();
}

function newSessionDoc(meetingId, meetingData, category, tpl) {
  return {
    meetingId,
    championshipId: meetingData.championshipId || null,
    category,
    type:      tpl.type,
    label:     tpl.label,
    tours:     tpl.tours,
    order:     tpl.order,
    num:       tpl.num,
    year:      meetingData.year,
    status:    'pending',
    createdAt: new Date(),
  };
}

/**
 * Aligne les sessions Firestore d'un meeting sur son formulaire (nombre de
 * MQ, catégories). Voir planSessionSync() pour les règles.
 *
 * @returns {Promise<{ created: number, deleted: number }|null>}
 *          null si l'utilisateur a refusé une suppression avec données
 */
async function syncMeetingSessions(meetingId, meetingData) {
  const { collection, query, where, getDocs, writeBatch, doc } = await import(
    'https://www.gstatic.com/firebasejs/10.12.0/firebase-firestore.js'
  );

  const snap = await getDocs(query(collection(db, 'sessions'), where('meetingId', '==', meetingId)));
  const existing = snap.docs.map(d => ({ id: d.id, ...d.data() }));

  const sc   = getActiveChampionship()?.sessionConfig || {};
  const plan = planSessionSync({
    existing,
    templates:  buildSessionTemplates(sc, meetingData.nbMQ),
    categories: meetingData.categories || [],
  });

  // Données portées par les sessions à supprimer → confirmation explicite
  const orphans = [];   // refs participants + résultats à effacer avec la session
  if (plan.toDelete.length) {
    const rows = [];
    for (const s of plan.toDelete) {
      const [parts, res] = await Promise.all([
        getDocs(query(collection(db, 'sessionParticipants'), where('sessionId', '==', s.id))),
        getDocs(query(collection(db, 'results'),             where('sessionId', '==', s.id))),
      ]);
      parts.docs.forEach(d => orphans.push(d.ref));
      res.docs.forEach(d => orphans.push(d.ref));
      rows.push({ label: s.label || `${s.type}${s.num ?? ''}`, category: s.category, participants: parts.size, results: res.size });
    }
    const warning = describeSessionDataLoss(rows);
    if (warning && !window.confirm(warning)) return null;
  }

  if (!plan.toCreate.length && !plan.toDelete.length && !plan.toReorder.length) {
    return { created: 0, deleted: 0 };
  }

  // Un batch Firestore accepte 500 écritures ; un meeting en est très loin.
  const batch = writeBatch(db);
  plan.toDelete.forEach(s => batch.delete(doc(db, 'sessions', s.id)));
  orphans.forEach(ref => batch.delete(ref));
  plan.toReorder.forEach(({ id, order }) => batch.update(doc(db, 'sessions', id), { order }));
  plan.toCreate.forEach(({ category, tpl }) => {
    batch.set(doc(collection(db, 'sessions')), newSessionDoc(meetingId, meetingData, category, tpl));
  });
  await batch.commit();

  return { created: plan.toCreate.length, deleted: plan.toDelete.length };
}

async function deleteMeeting(id) {
  if (!db) return;
  if (!requireAuth()) return;

  const { doc, deleteDoc, collection, query, where, getDocs, writeBatch } =
    await import('https://www.gstatic.com/firebasejs/10.12.0/firebase-firestore.js');

  if (!window.confirm('Supprimer ce meeting et TOUTES ses données associées ?\n\n• Sessions\n• Participants\n• Temps saisis\n• Engagements\n• Classements\n\nCette action est irréversible.')) return;

  try {
    // Collections à nettoyer par meetingId
    const collections = [
      'sessions',
      'sessionParticipants',
      'results',
      'engagements',
      'meetingStandings',
    ];

    for (const col of collections) {
      const snap = await getDocs(query(
        collection(db, col),
        where('meetingId', '==', id)
      ));
      if (!snap.empty) {
        const batch = writeBatch(db);
        snap.docs.forEach(d => batch.delete(d.ref));
        await batch.commit();
      }
    }

    // Supprimer le meeting lui-même
    const meetData = allMeetings.find(m => m.id === id);
    await deleteDoc(doc(db, 'meetings', id));
    logAudit('delete', 'meeting', id, { label: meetData ? `${meetData.location} ${meetData.date}` : id });
    toast('Meeting et toutes ses données supprimés', 'warning');

  } catch (err) {
    console.error(err);
    toast('Erreur lors de la suppression', 'error');
  }
}

// ─────────────────────────────────────────────────────────
// RENDU
// ─────────────────────────────────────────────────────────

// Ajoute l'année au select si absente puis la sélectionne
function ensureYearOption(selectId, year) {
  const sel = document.getElementById(selectId);
  if (!sel || !Number.isInteger(year)) return;
  if (![...sel.options].some(o => o.value === String(year))) {
    const opt = document.createElement('option');
    opt.value = String(year);
    opt.textContent = String(year);
    const before = [...sel.options].find(o => parseInt(o.value) < year);
    sel.insertBefore(opt, before || null);
  }
  sel.value = String(year);
}

function renderView() {
  const currentYear = new Date().getFullYear();
  const years = seasonYears(filterYear);

  const view = document.getElementById('view-meetings');
  view.innerHTML = `
    <div class="section-header">
      <h2 class="section-title">📅 <span>Meetings</span></h2>
      <div class="section-actions">
        <button class="btn btn-primary" id="mtg-add-btn">＋ Créer un meeting</button>
      </div>
    </div>

    <!-- Filtre année -->
    <div class="toolbar">
      <select class="toolbar-select" id="mtg-filter-year">
        ${years.map(y => `
          <option value="${y}" ${y === filterYear ? 'selected' : ''}>${y}</option>
        `).join('')}
      </select>
      <span class="text-muted" id="mtg-counter" style="font-size:0.82rem;margin-left:auto"></span>
    </div>

    <!-- Tableau -->
    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th>Date</th>
            <th>Circuit / Lieu</th>
            <th>Catégories</th>
            <th class="center">MQ</th>
            <th class="center">Sessions</th>
            <th class="center" style="width:100px">Actions</th>
          </tr>
        </thead>
        <tbody id="mtg-tbody"></tbody>
      </table>
    </div>

    <!-- Modal création / édition -->
    <div class="modal-backdrop" id="mtg-modal">
      <div class="modal" style="max-width:540px">
        <div class="modal-header">
          <span class="modal-title" id="mtg-modal-title">Créer un meeting</span>
          <button class="modal-close" id="mtg-modal-close">✕</button>
        </div>
        <div class="modal-body">

          <div class="form-row">
            <div class="form-group">
              <label class="form-label" for="mtg-date">Date *</label>
              <input class="form-input" type="date" id="mtg-date">
            </div>
            <div class="form-group">
              <label class="form-label" for="mtg-year">Saison *</label>
              <select class="form-select" id="mtg-year">
                ${years.map(y => `
                  <option value="${y}" ${y === currentYear ? 'selected' : ''}>${y}</option>
                `).join('')}
              </select>
            </div>
          </div>

          <div class="form-group">
            <label class="form-label" for="mtg-location">Circuit / Lieu *</label>
            <input class="form-input" type="text" id="mtg-location" maxlength="80"
              placeholder="Ex: Circuit de Lohéac">
          </div>

          <div class="form-group">
            <label class="form-label">
              Nombre de manches qualificatives
              <span class="text-muted">(${(() => { const c = getActiveChampionship(); return c?.sessionConfig?.MQ?.count || 4; })()} par defaut)</span>
            </label>
            <div class="mtg-mq-selector" id="mtg-mq-selector">
              ${(() => {
                const c = getActiveChampionship();
                const maxMQ = c?.sessionConfig?.MQ?.count || 4;
                const opts = [];
                for (let n = 1; n <= maxMQ; n++) {
                  opts.push('<button type="button" class="mtg-mq-btn ' + (n === maxMQ ? 'is-active' : '') + '" data-n="' + n + '">' + n + ' MQ</button>');
                }
                return opts.join('');
              })()}
            </div>
          </div>

          <div class="form-group">
            <label class="form-label">Côté Pole Position</label>
            <div class="mtg-pole-selector" id="mtg-pole-selector">
              <button type="button" class="mtg-pole-btn is-active" data-side="droite">
                ▶ Droite <span class="mtg-pole-hint">1er virage à droite</span>
              </button>
              <button type="button" class="mtg-pole-btn" data-side="gauche">
                ◀ Gauche <span class="mtg-pole-hint">1er virage à gauche</span>
              </button>
            </div>
          </div>

          <div class="form-group">
            <label class="form-label">
              Catégories concernées *
              <span class="text-muted">(au moins une)</span>
            </label>
            <div class="mtg-cat-grid" id="mtg-cat-grid">
              ${(() => {
                const c = getActiveChampionship();
                const cats = c?.categories?.length ? c.categories.map(ct => ct.id || ct.name) : CATEGORIES;
                return cats.map(cat => '<label class="mtg-cat-checkbox"><input type="checkbox" value="' + escHtml(cat) + '" checked><span class="mtg-cat-label">' + escHtml(cat) + '</span></label>').join('');
              })()}
            </div>
          </div>

          <!-- Championnats séparés : ce qui se passe à CE meeting -->
          <div class="form-group" id="mtg-groups" style="display:none"></div>

          <!-- Résumé des sessions qui seront créées -->
          <div class="mtg-sessions-preview card" id="mtg-sessions-preview">
            <div class="card-title">Sessions qui seront générées</div>
            <div id="mtg-preview-content"></div>
          </div>

        </div>
        <div class="modal-footer">
          <button class="btn btn-secondary" id="mtg-modal-cancel">Annuler</button>
          <button class="btn btn-primary" id="mtg-modal-save">💾 Enregistrer</button>
        </div>
      </div>
    </div>
  `;

  bindEvents();
  updateSessionsPreview();
  renderTable();
}

function renderTable() {
  const tbody   = document.getElementById('mtg-tbody');
  const counter = document.getElementById('mtg-counter');
  if (!tbody) return;

  if (counter) counter.textContent = `${allMeetings.length} meeting${allMeetings.length > 1 ? 's' : ''}`;

  if (allMeetings.length === 0) {
    tbody.innerHTML = `
      <tr><td class="table-empty" colspan="6">
        Aucun meeting pour ${filterYear}. Cliquez sur « Créer un meeting ».
      </td></tr>`;
    return;
  }

  const activeChampId = getActiveChampionshipId();
  tbody.innerHTML = allMeetings.map(m => {
    const cats = (m.categories || []).map(c => categoryBadgeSmall(c)).join(' ');
    const nbSessions = buildSessionTemplates(getActiveChampionship()?.sessionConfig, m.nbMQ).length
                     * (m.categories || []).length;
    const isLinked = m.championshipId && m.championshipId === activeChampId;
    const linkBadge = isLinked
      ? '<span title="Lie au championnat actif" style="color:var(--clr-success);font-size:0.75rem">🔗</span>'
      : !m.championshipId
        ? '<span title="Non lie a un championnat" style="color:var(--clr-warning);font-size:0.75rem;cursor:pointer" class="mtg-link-btn" data-id="' + m.id + '">⚠️</span>'
        : '';

    return `
      <tr>
        <td><span class="mtg-date">${isoToDisplay(m.date)}</span> ${linkBadge}</td>
        <td><strong>${escHtml(m.location)}</strong></td>
        <td><div class="mtg-cats">${cats}</div></td>
        <td class="center">
          <span class="mtg-mq-badge">${m.nbMQ || 4}</span>
        </td>
        <td class="center text-muted">${nbSessions}</td>
        <td class="center">
          <div style="display:flex;gap:4px;justify-content:center">
            <button class="btn btn-ghost btn-icon mtg-qr-btn" data-id="${m.id}" data-name="${escHtml(m.location || '?')}" title="QR Live">📺</button>
            <button class="btn btn-ghost btn-icon mtg-video-btn" data-id="${m.id}" title="Vidéos & timecodes">🎥</button>
            <button class="btn btn-ghost btn-icon mtg-edit-btn" data-id="${m.id}" title="Modifier">✏️</button>
            <button class="btn btn-danger btn-icon mtg-del-btn" data-id="${m.id}" title="Supprimer">🗑️</button>
          </div>
        </td>
      </tr>
    `;
  }).join('');

  document.querySelectorAll('.mtg-link-btn').forEach(btn => {
    btn.addEventListener('click', async () => {
      const champId = getActiveChampionshipId();
      const champ = getActiveChampionship();
      if (!champId) { toast('Selectionnez un championnat d\'abord', 'error'); return; }
      if (!window.confirm('Lier ce meeting au championnat "' + (champ?.name || champId) + '" ?')) return;
      const { doc, updateDoc } = await import('https://www.gstatic.com/firebasejs/10.12.0/firebase-firestore.js');
      await updateDoc(doc(db, 'meetings', btn.dataset.id), { championshipId: champId });
      toast('Meeting lie au championnat', 'success');
    });
  });
  document.querySelectorAll('.mtg-qr-btn').forEach(btn =>
    btn.addEventListener('click', () => showQrLiveModal(btn.dataset.id, btn.dataset.name))
  );
  document.querySelectorAll('.mtg-video-btn').forEach(btn =>
    btn.addEventListener('click', async () => {
      const { openVideoEditor } = await import('./videoTimecodes.js');
      openVideoEditor(btn.dataset.id);
    })
  );
  document.querySelectorAll('.mtg-edit-btn').forEach(btn =>
    btn.addEventListener('click', () => openEdit(btn.dataset.id))
  );
  document.querySelectorAll('.mtg-del-btn').forEach(btn =>
    btn.addEventListener('click', () => deleteMeeting(btn.dataset.id))
  );
}

// ─────────────────────────────────────────────────────────
// PRÉVISUALISATION DES SESSIONS
// ─────────────────────────────────────────────────────────

function updateSessionsPreview() {
  const preview = document.getElementById('mtg-preview-content');
  if (!preview) return;

  const nbMQ = getSelectedNbMQ();
  const cats = getSelectedCategories();
  const champ = getActiveChampionship();
  const sc = champ?.sessionConfig || {};

  if (cats.length === 0) {
    preview.innerHTML = '<span class="text-muted" style="font-size:0.85rem">Selectionnez au moins une categorie.</span>';
    return;
  }

  // Construire la liste des types de sessions selon le reglement
  const sessionTypes = [];
  if (sc.EC?.enabled !== false) sessionTypes.push({ type: 'EC', label: 'EC' });
  for (let i = 1; i <= nbMQ; i++) sessionTypes.push({ type: 'MQ', label: 'MQ' + i });
  if (sc.QF?.enabled) {
    const nbQF = sc.QF?.count || 4;
    for (let i = 1; i <= nbQF; i++) sessionTypes.push({ type: 'QF', label: 'QF' + i });
  }
  const nbDF = sc.DF?.count || 2;
  for (let i = 1; i <= nbDF; i++) sessionTypes.push({ type: 'DF', label: 'DF' + i });
  sessionTypes.push({ type: 'FIN', label: 'FIN' });

  const total = sessionTypes.length * cats.length;

  var rowsHtml = cats.map(function(cat) {
    var sessionsHtml = sessionTypes.map(function(t) {
      return '<span class="mtg-preview-session mtg-preview-' + t.type.toLowerCase() + '">' + t.label + '</span>';
    }).join('');
    return '<div class="mtg-preview-cat"><div class="mtg-preview-cat-name">' + categoryBadgeSmall(cat) + '</div><div class="mtg-preview-sessions">' + sessionsHtml + '</div></div>';
  }).join('');

  preview.innerHTML = '<div class="mtg-preview-grid">' + rowsHtml + '</div>' +
    '<div class="mtg-preview-total">Total : <strong>' + total + ' session' + (total > 1 ? 's' : '') + '</strong>' +
    ' (' + sessionTypes.length + ' types \u00d7 ' + cats.length + ' cat\u00e9gorie' + (cats.length > 1 ? 's' : '') + ')</div>';
}

// ─────────────────────────────────────────────────────────
// HELPERS MODAL
// ─────────────────────────────────────────────────────────

// Une ligne par catégorie cochée qui a plusieurs championnats.
function renderGroupModes(modes) {
  const box = document.getElementById('mtg-groups');
  if (!box) return;
  const champ = getActiveChampionship();
  const meeting = { groupModes: modes };
  const rows = getSelectedCategories()
    .map(cat => ({ cat, groups: getCategoryGroups(champ, cat) }))
    .filter(r => r.groups.length);
  box.style.display = rows.length ? '' : 'none';
  box.innerHTML = rows.map(({ cat, groups }) => {
    const split = meetingGroupChoice(meeting, cat, groups) === SPLIT;
    const options = [
      ['single', 'Catégorie unique'],
      [SPLIT, `Avec ${groups.slice(1).join(' et ')} (séparé après les manches)`],
    ];
    return `
      <label class="form-label">Championnats — ${escHtml(cat)}</label>
      <select class="form-select mtg-group-mode" data-cat="${escHtml(cat)}" aria-label="Championnats ${escHtml(cat)}">
        ${options.map(([v, label]) => `<option value="${escHtml(v)}" ${(v === SPLIT) === split ? 'selected' : ''}>${escHtml(label)}</option>`).join('')}
      </select>`;
  }).join('');
}

function getGroupModes() {
  return Object.fromEntries(Array.from(document.querySelectorAll('.mtg-group-mode'))
    .map(sel => [sel.dataset.cat, sel.value]));
}

function getSelectedNbMQ() {
  const active = document.querySelector('.mtg-mq-btn.is-active');
  return active ? parseInt(active.dataset.n) : 4;
}

function getSelectedCategories() {
  return Array.from(
    document.querySelectorAll('#mtg-cat-grid input[type=checkbox]:checked')
  ).map(cb => cb.value);
}

function setNbMQ(n) {
  // Boutons côté pole
  document.querySelectorAll('.mtg-pole-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.mtg-pole-btn').forEach(b => b.classList.remove('is-active'));
      btn.classList.add('is-active');
    });
  });

  document.querySelectorAll('.mtg-mq-btn').forEach(btn => {
    btn.classList.toggle('is-active', parseInt(btn.dataset.n) === n);
  });
  updateSessionsPreview();
}

function categoryBadgeSmall(cat) {
  const map = {
    'Supercar':   'badge-supercar',
    'Super1600':  'badge-super1600',
    'Division 5': 'badge-d5',
    'Féminines':  'badge-feminines',
    'D3':         'badge-d3',
    'D4':         'badge-d4',
  };
  const cls = map[cat] || 'badge-d4';
  return `<span class="badge ${cls}">${escHtml(cat)}</span>`;
}

// ─────────────────────────────────────────────────────────
// QR LIVE MODAL
// ─────────────────────────────────────────────────────────

function showQrLiveModal(meetingId, meetingName) {
  const champ = getActiveChampionship();
  const categories = champ?.categories?.length
    ? champ.categories.map(c => c.id || c.name)
    : ['Supercar', 'Super1600', 'Division 5', 'Féminines', 'D3', 'D4'];

  let modal = document.getElementById('mtg-qr-modal');
  if (!modal) {
    modal = document.createElement('div');
    modal.id = 'mtg-qr-modal';
    modal.className = 'modal-backdrop';
    document.body.appendChild(modal);
  }

  const defaultUrl = getSpectatorMeetingUrl(meetingId, categories[0]);
  const fullscreenUrl = getSpectatorMeetingUrl(meetingId, categories[0], true);

  modal.innerHTML = `
    <div class="modal" style="max-width:480px">
      <div class="modal-header">
        <span class="modal-title">📺 QR Live — ${escHtml(meetingName)}</span>
        <button class="modal-close" id="mtg-qr-close">✕</button>
      </div>
      <div class="modal-body" style="text-align:center">
        <div class="form-group" style="text-align:left">
          <label class="form-label">Categorie</label>
          <select class="form-select" id="mtg-qr-category">
            ${categories.map((c, i) => `<option value="${escHtml(c)}" ${i === 0 ? 'selected' : ''}>${escHtml(c)}</option>`).join('')}
          </select>
        </div>

        <div id="mtg-qr-code" style="margin:var(--sp-md) 0">
          ${generateQrHtml(defaultUrl, 220)}
        </div>

        <div class="form-group" style="text-align:left">
          <label class="form-label">URL spectateur</label>
          <div style="display:flex;gap:var(--sp-xs)">
            <input class="form-input" type="text" id="mtg-qr-url" readonly value="${escHtml(defaultUrl)}" style="font-size:0.78rem">
            <button class="btn btn-secondary btn-sm" id="mtg-qr-copy" title="Copier">📋</button>
          </div>
        </div>

        <div class="form-group" style="text-align:left">
          <label class="form-label">URL ecran geant (plein ecran)</label>
          <div style="display:flex;gap:var(--sp-xs)">
            <input class="form-input" type="text" id="mtg-qr-url-fs" readonly value="${escHtml(fullscreenUrl)}" style="font-size:0.78rem">
            <button class="btn btn-secondary btn-sm" id="mtg-qr-copy-fs" title="Copier">📋</button>
          </div>
        </div>
      </div>
      <div class="modal-footer" style="justify-content:center;gap:var(--sp-sm)">
        <button class="btn btn-secondary" id="mtg-qr-print">🖨️ Imprimer QR</button>
        <button class="btn btn-primary" id="mtg-qr-open">Ouvrir le live</button>
      </div>
    </div>
  `;

  modal.classList.add('is-open');

  // Events
  document.getElementById('mtg-qr-close')?.addEventListener('click', () => modal.classList.remove('is-open'));
  modal.addEventListener('click', e => { if (e.target === modal) modal.classList.remove('is-open'); });

  document.getElementById('mtg-qr-category')?.addEventListener('change', () => {
    const cat = document.getElementById('mtg-qr-category').value;
    const url = getSpectatorMeetingUrl(meetingId, cat);
    const urlFs = getSpectatorMeetingUrl(meetingId, cat, true);
    document.getElementById('mtg-qr-url').value = url;
    document.getElementById('mtg-qr-url-fs').value = urlFs;
    document.getElementById('mtg-qr-code').innerHTML = generateQrHtml(url, 220);
  });

  document.getElementById('mtg-qr-copy')?.addEventListener('click', () => {
    navigator.clipboard.writeText(document.getElementById('mtg-qr-url').value);
    toast('URL copiee', 'success', 2000);
  });
  document.getElementById('mtg-qr-copy-fs')?.addEventListener('click', () => {
    navigator.clipboard.writeText(document.getElementById('mtg-qr-url-fs').value);
    toast('URL ecran geant copiee', 'success', 2000);
  });

  document.getElementById('mtg-qr-print')?.addEventListener('click', () => window.print());

  document.getElementById('mtg-qr-open')?.addEventListener('click', () => {
    const url = document.getElementById('mtg-qr-url').value;
    window.open(url, '_blank');
  });
}

// ─────────────────────────────────────────────────────────
// MODAL OPEN / CLOSE
// ─────────────────────────────────────────────────────────

function openAdd() {
  editingId = null;
  document.getElementById('mtg-modal-title').textContent = 'Créer un meeting';
  document.getElementById('mtg-date').value     = new Date().toISOString().split('T')[0];
  document.getElementById('mtg-location').value = '';
  ensureYearOption('mtg-year', filterYear);

  // Tout cocher par défaut
  document.querySelectorAll('#mtg-cat-grid input[type=checkbox]')
    .forEach(cb => cb.checked = true);
  renderGroupModes({});

  setNbMQ(4);
  updateSessionsPreview();

  // Afficher le preview (masqué en édition)
  const preview = document.getElementById('mtg-sessions-preview');
  if (preview) preview.style.display = '';

  document.getElementById('mtg-modal').classList.add('is-open');
  document.getElementById('mtg-location').focus();
}

function openEdit(id) {
  const m = allMeetings.find(x => x.id === id);
  if (!m) return;

  editingId = id;
  document.getElementById('mtg-modal-title').textContent = 'Modifier le meeting';
  document.getElementById('mtg-date').value     = m.date     || '';
  document.getElementById('mtg-location').value = m.location || '';
  ensureYearOption('mtg-year', m.year);

  // Cocher les catégories du meeting
  document.querySelectorAll('#mtg-cat-grid input[type=checkbox]').forEach(cb => {
    cb.checked = (m.categories || []).includes(cb.value);
  });
  renderGroupModes(m.groupModes);

  setNbMQ(m.nbMQ || 4);

  // Côté pole position enregistré (sinon le bouton garde l'état précédent)
  const side = m.poleSide || 'droite';
  document.querySelectorAll('.mtg-pole-btn').forEach(b => b.classList.toggle('is-active', b.dataset.side === side));

  // Masquer le preview en édition (les sessions existent déjà)
  const preview = document.getElementById('mtg-sessions-preview');
  if (preview) preview.style.display = 'none';

  document.getElementById('mtg-modal').classList.add('is-open');
  document.getElementById('mtg-location').focus();
}

function closeModal() {
  document.getElementById('mtg-modal').classList.remove('is-open');
  editingId = null;
}

// ─────────────────────────────────────────────────────────
// SAUVEGARDE
// ─────────────────────────────────────────────────────────

async function onSave() {
  const date     = document.getElementById('mtg-date').value;
  const location = sanitize(document.getElementById('mtg-location').value, 80);
  const year     = parseInt(document.getElementById('mtg-year').value);
  const nbMQ     = getSelectedNbMQ();
  const cats     = getSelectedCategories();

  if (!date)          { toast('Date obligatoire', 'error'); return; }
  if (!location)      { toast('Lieu / circuit obligatoire', 'error'); return; }
  if (cats.length === 0) { toast('Sélectionnez au moins une catégorie', 'error'); return; }

  const poleSide = document.querySelector('.mtg-pole-btn.is-active')?.dataset.side || 'droite';
  const data = { date, location, year, nbMQ, categories: cats, poleSide, groupModes: getGroupModes() };

  const btn = document.getElementById('mtg-modal-save');
  btn.disabled = true;
  btn.textContent = '⏳ Enregistrement…';

  const id = await saveMeeting(data);
  if (id) rememberSeasonYear(year);

  btn.disabled = false;
  btn.textContent = '💾 Enregistrer';

  if (id) closeModal();
}

// ─────────────────────────────────────────────────────────
// ÉVÉNEMENTS
// ─────────────────────────────────────────────────────────

async function assignAllMeetingsToChampionship() {
  if (!requireAuth()) return;
  const champId = getActiveChampionshipId();
  if (!champId) {
    toast('Selectionnez un championnat dans le header d\'abord', 'error');
    return;
  }

  const toUpdate = allMeetings.filter(m => m.championshipId !== champId);
  if (toUpdate.length === 0) {
    toast('Tous les meetings sont deja lies a ce championnat', 'info');
    return;
  }

  const champ = getActiveChampionship();
  const champName = champ?.name || champId;
  if (!window.confirm(`Associer ${toUpdate.length} meeting(s) au championnat "${champName}" ?`)) return;

  const { doc, updateDoc } = await import(
    'https://www.gstatic.com/firebasejs/10.12.0/firebase-firestore.js'
  );

  let count = 0;
  for (const meeting of toUpdate) {
    try {
      await updateDoc(doc(db, 'meetings', meeting.id), { championshipId: champId });
      count++;
    } catch (err) {
      console.error(`Erreur maj meeting ${meeting.id}:`, err);
    }
  }

  logAudit('update', 'meeting', 'batch', { label: `${count} meetings lies au championnat "${champName}"` });
  toast(`${count} meeting(s) associe(s) au championnat`, 'success');
}

function bindEvents() {
  document.getElementById('mtg-add-btn')
    ?.addEventListener('click', openAdd);

  document.getElementById('mtg-modal-close')
    ?.addEventListener('click', closeModal);
  document.getElementById('mtg-modal-cancel')
    ?.addEventListener('click', closeModal);
  document.getElementById('mtg-modal')
    ?.addEventListener('click', e => { if (e.target === e.currentTarget) closeModal(); });

  document.getElementById('mtg-modal-save')
    ?.addEventListener('click', onSave);

  // La saison suit l'année de la date saisie (ajoutée au select si besoin)
  document.getElementById('mtg-date')?.addEventListener('change', e => {
    const y = parseInt((e.target.value || '').slice(0, 4));
    if (y >= 1900 && y <= 2100) ensureYearOption('mtg-year', y);
  });

  document.getElementById('mtg-filter-year')?.addEventListener('change', e => {
    filterYear = parseInt(e.target.value);
    loadMeetings();
  });

  // Sélecteur nombre MQ
  // Boutons côté pole
  document.querySelectorAll('.mtg-pole-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.mtg-pole-btn').forEach(b => b.classList.remove('is-active'));
      btn.classList.add('is-active');
    });
  });

  document.querySelectorAll('.mtg-mq-btn').forEach(btn => {
    btn.addEventListener('click', () => setNbMQ(parseInt(btn.dataset.n)));
  });

  // Cases catégories → mise à jour préview
  document.querySelectorAll('#mtg-cat-grid input[type=checkbox]').forEach(cb => {
    cb.addEventListener('change', () => { renderGroupModes(getGroupModes()); updateSessionsPreview(); });
  });
}

// ─────────────────────────────────────────────────────────
// INIT
// ─────────────────────────────────────────────────────────

export function initMeetings() {
  document.addEventListener('viewchange', e => {
    if (e.detail.view === 'meetings') {
      renderView();
      loadMeetings();
    }
  });

  // Recharger quand on change de championnat dans le header
  document.addEventListener('championshipchange', () => {
    loadMeetings();
  });
}