import { describe, it, expect } from 'vitest';
import { sortByGroup, getCategoryGroups, parseGroups, groupOf, scopeSessions, planGroupPhases, getMeetingGroups, meetingInGroup } from '../js/groups.js';
import { buildInterimFromData } from '../js/calc.js';

const groups = ['WRX', 'Euro RX'];
const choices = { p2: 'Euro RX', p3: 'Euro RX' };
const ids = ['p1', 'p2', 'p3', 'p4'];

const session = (id, type, num, extra) => ({ id, type, num, label: id, category: 'SC', ...extra });

describe('réglage', () => {
  it('lit la liste des groupes', () => {
    expect(parseGroups(' WRX, Euro RX ,, WRX')).toEqual(groups);
  });

  it('ignore une catégorie avec un seul groupe', () => {
    const champ = { categories: [{ id: 'SC', groups }, { id: 'S16', groups: ['A'] }] };
    expect(getCategoryGroups(champ, 'SC')).toEqual(groups);
    expect(getCategoryGroups(champ, 'S16')).toEqual([]);
  });

  it('place un pilote sans choix dans le premier groupe', () => {
    expect(groupOf('p1', choices, groups)).toBe('WRX');
    expect(groupOf('p2', choices, groups)).toBe('Euro RX');
  });
});

describe('classement intermédiaire par groupe', () => {
  const mqs = [session('q1', 'MQ', 1), session('q2', 'MQ', 2)];
  const parts = Object.fromEntries(mqs.map(s => [s.id, ids.map(driverId => ({ driverId }))]));
  // Ordre à l'arrivée des deux manches : p1, p2, p3, p4
  const res = Object.fromEntries(mqs.map(s => [s.id, ids.map((driverId, i) => ({ driverId, ms: 1000 + i }))]));
  const rank = group => buildInterimFromData(
    scopeSessions(mqs, groups, group, choices, ids), res, parts);

  it('garde les points du classement mêlé et reclasse chaque groupe', () => {
    const all = buildInterimFromData(mqs, res, parts);
    const points = Object.fromEntries(all.map(r => [r.driverId, r.totalPoints]));

    expect(rank('WRX').map(r => [r.driverId, r.position])).toEqual([['p1', 1], ['p4', 2]]);
    expect(rank('Euro RX').map(r => [r.driverId, r.position])).toEqual([['p2', 1], ['p3', 2]]);
    rank('Euro RX').forEach(r => expect(r.totalPoints).toBe(points[r.driverId]));
  });

  it('donne les points du classement intermédiaire par groupe', () => {
    expect(rank('Euro RX')[0].interimPoints).toBe(rank('WRX')[0].interimPoints);
  });

  it('ne change rien sans groupes', () => {
    expect(scopeSessions(mqs, [], null)).toBe(mqs);
  });
});

describe('phases finales par groupe', () => {
  const sessions = [session('q1', 'MQ', 1), session('d1', 'DF', 1), session('f', 'FIN', null)];

  it('convertit les phases existantes et crée celles des autres groupes', () => {
    const plan = planGroupPhases(sessions, groups);
    expect(plan.toUpdate).toEqual([
      { id: 'd1', group: 'WRX', label: 'd1 — WRX' },
      { id: 'f', group: 'WRX', label: 'f — WRX' },
    ]);
    expect(plan.toCreate.map(s => [s.type, s.group, s.label])).toEqual([
      ['DF', 'Euro RX', 'd1 — Euro RX'],
      ['FIN', 'Euro RX', 'f — Euro RX'],
    ]);
  });

  it('ne fait plus rien une fois les phases en place', () => {
    const done = groups.flatMap(group => [
      session(`d1-${group}`, 'DF', 1, { group }), session(`f-${group}`, 'FIN', null, { group }),
    ]);
    expect(planGroupPhases(done, groups)).toEqual({ toUpdate: [], toCreate: [] });
  });

  it('ne montre à un groupe que ses phases', () => {
    const all = [session('q1', 'MQ', 1), session('a', 'DF', 1, { group: 'WRX' }), session('b', 'DF', 1, { group: 'Euro RX' })];
    expect(scopeSessions(all, groups, 'Euro RX', choices, ids).map(s => s.id)).toEqual(['q1', 'b']);
  });
});

describe('choix par meeting', () => {
  const champ = { categories: [{ id: 'Supercar', groups: ['WRX', 'Euro RX'] }] };
  const meeting = mode => ({ groupModes: mode ? { Supercar: mode } : {} });

  it('ne sépare que les meetings marqués « séparés »', () => {
    expect(getMeetingGroups(champ, meeting('split'), 'Supercar')).toEqual(['WRX', 'Euro RX']);
    expect(getMeetingGroups(champ, meeting('single'), 'Supercar')).toEqual([]);
    expect(getMeetingGroups(champ, meeting(), 'Supercar')).toEqual([]);
  });

  it('une catégorie unique ne compte que pour le premier championnat', () => {
    expect(meetingInGroup(champ, meeting('single'), 'Supercar', 'Euro RX')).toBe(false);
    expect(meetingInGroup(champ, meeting(), 'Supercar', 'WRX')).toBe(true);
    expect(meetingInGroup(champ, meeting('split'), 'Supercar', 'Euro RX')).toBe(true);
  });

  it('ne change rien sans championnats séparés', () => {
    expect(meetingInGroup(champ, meeting(), 'D3', '')).toBe(true);
  });
});

describe('sortByGroup', () => {
  it('garde les ½ d’un championnat ensemble, puis les finales', () => {
    const s = (type, num, group) => ({ id: `${type}${num ?? ''}${group ?? ''}`, type, num, group });
    const list = [s('MQ', 1), s('DF', 1, 'Euro RX'), s('DF', 1, 'WRX'), s('DF', 2, 'WRX'), s('DF', 2, 'Euro RX'), s('FIN', null, 'WRX'), s('FIN', null, 'Euro RX')];
    expect(sortByGroup(list, ['WRX', 'Euro RX']).map(x => x.id)).toEqual(
      ['MQ1', 'DF1WRX', 'DF2WRX', 'DF1Euro RX', 'DF2Euro RX', 'FINWRX', 'FINEuro RX']);
  });
});
