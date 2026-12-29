import { describe, it, expect } from 'vitest';
import { compareSessionResult, positionsFromResults, orderPilots } from '../js/timingOrder.js';
import { finalGridOrder } from '../js/calc.js';

const pilots = [
  { driverId: 'a', firstName: 'Rene', lastName: 'Munnich', carNumber: 77 },
  { driverId: 'b', firstName: 'Joaquim', lastName: 'Santos', carNumber: 41 },
  { driverId: 'c', firstName: 'Timur', lastName: 'Timerzyanov', carNumber: 7 },
  { driverId: 'd', firstName: 'Éric', lastName: 'Éric', carNumber: 100 },
];
const ids = list => list.map(p => p.driverId).join('');

describe('orderPilots', () => {
  it('conserve l\'ordre reçu en mode auto', () => {
    expect(ids(orderPilots(pilots, 'auto'))).toBe('abcd');
  });

  it('trie par nom, accents compris', () => {
    expect(ids(orderPilots(pilots, 'alpha'))).toBe('dabc');
  });

  it('trie par numéro croissant, y compris en texte', () => {
    expect(ids(orderPilots(pilots, 'number'))).toBe('cbad');
    expect(ids(orderPilots(pilots.map(p => ({ ...p, carNumber: String(p.carNumber) })), 'number'))).toBe('cbad');
  });

  it('suit les places, les non classés à la fin par numéro', () => {
    expect(ids(orderPilots(pilots, 'previous', { d: 1, a: 2 }))).toBe('dacb');
  });

  it('inverse la liste sans modifier l\'original', () => {
    expect(ids(orderPilots(pilots, 'number', {}, true))).toBe('dabc');
    expect(ids(pilots)).toBe('abcd');
  });
});

describe('classement d\'une manche', () => {
  it('place les chronos, puis DNF/DSQ EC, puis DNS/DSQ HC', () => {
    expect(positionsFromResults({
      dns: { status: 'DNS' },
      lent: { ms: 200000 },
      dnf: { status: 'DNF' },
      vite: { ms: 180000 },
    })).toEqual({ vite: 1, lent: 2, dnf: 3, dns: 4 });
  });

  it('considère deux DNF sans chrono à égalité', () => {
    expect(compareSessionResult({ status: 'DNF' }, { status: 'DNF' })).toBe(0);
  });
});

describe('grille de la finale', () => {
  const demi = (...rows) => rows.map(([driverId, ms, status]) => ({ driverId, ms, status }));
  const demis = [
    demi(['t1', 320], ['v1', 300], ['s1', 310], ['r1', 330]),
    demi(['t2', null, 'DNF'], ['v2', 280], ['s2', 290], ['x2', null, 'DNS']),
  ];
  const interimPos = { v1: 4, v2: 2, s1: 1, s2: 3, t1: 6, t2: 5, r1: 7 };
  const grid = (finalists, extra) =>
    finalGridOrder({ demis, finalists, interimPos, qualPerDF: 3, ...extra }).order;

  it('classe par place en demi-finale, puis à l\'intermédiaire', () => {
    expect(grid(['t1', 't2', 's1', 's2', 'v1', 'v2'])).toEqual(['v2', 'v1', 's1', 's2', 't2', 't1']);
  });

  it('compte un abandon en demi-finale comme une place', () => {
    expect(finalGridOrder({ demis, finalists: [] }).dfPos.t2).toBe(3);
  });

  it('place un repêché après les qualifiés, même mieux classé', () => {
    expect(grid(['r1', 'v1', 't1'], { interimPos: { r1: 1 } })).toEqual(['v1', 't1', 'r1']);
  });

  it('sans demi-finale, suit l\'intermédiaire', () => {
    expect(finalGridOrder({ finalists: ['v1', 'v2'], interimPos }).order).toEqual(['v2', 'v1']);
  });
});
