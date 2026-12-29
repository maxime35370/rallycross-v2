import { describe, it, expect } from 'vitest';
import { compareSessionResult, positionsFromResults, orderPilots, finalGridOrder } from '../js/timingOrder.js';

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
  const demis = [
    [{ driverId: 'v1', ms: 300 }, { driverId: 's1', ms: 310 }, { driverId: 't1', ms: 320 }],
    [{ driverId: 't2', ms: 299 }, { driverId: 'v2', ms: 280 }, { driverId: 's2', ms: 290 }],
  ];
  const interim = { v1: { pos: 4 }, v2: { pos: 2 }, s1: { pos: 1 }, s2: { pos: 3 }, t1: { pos: 6 }, t2: { pos: 5 } };

  it('classe par place en demi-finale, puis au classement des manches', () => {
    const { positions, dfPos } = finalGridOrder(['t1', 't2', 's1', 's2', 'v1', 'v2'], demis, interim);
    expect(Object.keys(positions).sort((a, b) => positions[a] - positions[b]))
      .toEqual(['v2', 'v1', 's1', 's2', 't2', 't1']);
    expect(dfPos).toEqual({ v1: 1, s1: 2, t1: 3, v2: 1, s2: 2, t2: 3 });
  });

  it('place un pilote sans chrono en demi-finale à la fin', () => {
    const { positions } = finalGridOrder(['x', 'v1'], demis, { x: { pos: 1 } });
    expect(positions).toEqual({ v1: 1, x: 2 });
  });
});
