import { describe, expect, it } from 'vitest';
import { findNewScrobbles, scrobbleTitle, type KnownPlay, type ScrobbleEvent } from './scrobble-match.js';

const T0 = 1_700_000_000;
const LENGTH = 200;
const scrobble = (at: number, title = 'song', durationS: number | null = LENGTH): ScrobbleEvent =>
  ({ ts: T0 + at, title, trackId: `id-${title}`, durationS });
// play medido que marca el fin, como los del export de spotify
const ended = (start: number, title = 'song', length = LENGTH): KnownPlay =>
  ({ ts: T0 + start + length, start: T0 + start, end: T0 + start + length, measured: true, ambiguous: false, marksEnd: true, title, trackId: `id-${title}` });
const started = (at: number, title = 'song'): KnownPlay =>
  ({ ts: T0 + at, start: T0 + at, end: T0 + at + LENGTH, measured: false, ambiguous: false, marksEnd: false, title, trackId: `id-${title}` });
const fresh = (scrobbles: ScrobbleEvent[], plays: KnownPlay[]) => [...findNewScrobbles(scrobbles, plays)].sort((a, b) => a - b);

describe('findNewScrobbles', () => {
  it('un bucle del que falta la repetición central la recupera, y sólo ésa', () => {
    expect(fresh([scrobble(0), scrobble(200), scrobble(400)], [ended(0), ended(400)])).toEqual([1]);
  });

  it('una repetición suelta (sync incremental) no se confunde con la escucha anterior', () => {
    expect(fresh([scrobble(200)], [ended(0)])).toEqual([0]);
    expect(fresh([scrobble(200)], [started(0)])).toEqual([0]);
  });

  it('arranca en el segundo en que acaba otro tema: es nuevo', () => {
    expect(fresh([scrobble(200, 'next')], [ended(0)])).toEqual([0]);
  });

  it('una pausa a mitad retrasa el arranque deducido y sigue siendo el mismo play', () => {
    expect(fresh([scrobble(0)], [ended(240)])).toEqual([]);
  });

  it('el mismo arranque con otro título es la misma escucha', () => {
    expect(fresh([scrobble(0, 'fake leak')], [started(0, 'mulberry street')])).toEqual([]);
    expect(fresh([scrobble(40, 'fake leak')], [ended(0, 'mulberry street', 240)])).toEqual([]);
  });

  it('un play sin medir de otro tema, que pudo cortarse, no descarta el scrobble', () => {
    expect(fresh([scrobble(60, 'next')], [started(0)])).toEqual([0]);
  });

  it('ni el doble scrobble ni el tema saltado cuentan', () => {
    expect(fresh([scrobble(0), scrobble(40)], [])).toEqual([0]);
    expect(fresh([scrobble(0, 'skipped'), scrobble(10)], [])).toEqual([1]);
  });

  it('el import antiguo sin medir vale como inicio o como fin', () => {
    const old = { ...ended(0), measured: false, ambiguous: true };
    expect(fresh([scrobble(0)], [old])).toEqual([]);
    expect(fresh([scrobble(200)], [old])).toEqual([]);
    // ya responde por el primero, así que su marca era el fin y el siguiente es otra escucha
    expect(fresh([scrobble(0), scrobble(200)], [old])).toEqual([1]);
    expect(fresh([scrobble(0), scrobble(200, 'next')], [old])).toEqual([1]);
  });

  it('el que arranca al parar la música es un fantasma; con algo detrás, o recién enviado, no', () => {
    const judged = (scrobbles: ScrobbleEvent[], plays: KnownPlay[], until = T0 + 86_400) => [...findNewScrobbles(scrobbles, plays, until)];
    const local = { ...scrobble(200, 'next'), trackId: 'local:next' };
    expect(judged([scrobble(200, 'next')], [ended(0)])).toEqual([]);
    expect(judged([local], [ended(0)])).toEqual([]);
    expect(judged([scrobble(200, 'next')], [ended(0), ended(400, 'after')])).toEqual([0]);
    expect(judged([scrobble(200, 'next')], [ended(0)], T0 + 300)).toEqual([0]);
    expect(fresh([scrobble(200, 'next')], [ended(0)])).toEqual([0]);
  });

  it('menos de medio tema no es una escucha, si se sabe cuánto dura', () => {
    // sin medir, para que no lo descarte antes la regla del play que cubre ese rato
    const until = T0 + 86_400, after = started(260, 'after');
    expect([...findNewScrobbles([scrobble(200, 'next')], [ended(0), after], until)]).toEqual([]);
    expect([...findNewScrobbles([scrobble(200, 'next', null)], [ended(0), after], until)]).toEqual([0]);
    expect([...findNewScrobbles([scrobble(200, 'next')], [ended(0), ended(320, 'after')], until)]).toEqual([0]);
    // arranque deducido de un play sin medir, o desmentido por su propio scrobble: no prueban nada
    expect([...findNewScrobbles([scrobble(200, 'next')], [ended(0), { ...ended(260, 'after'), measured: false }], until)]).toEqual([0]);
    expect([...findNewScrobbles([scrobble(200, 'next'), scrobble(370, 'after')], [ended(0), ended(290, 'after')], until)]).toEqual([0]);
  });

  it('el último tema antes de un silencio cuenta si spotify no estaba registrando', () => {
    const until = T0 + 86_400;
    expect([...findNewScrobbles([scrobble(0)], [], until)]).toEqual([0]);
    expect([...findNewScrobbles([{ ...scrobble(1000, 'next'), trackId: 'local:next' }], [ended(0)], until)]).toEqual([0]);
    expect([...findNewScrobbles([scrobble(1000, 'next')], [ended(0)], until)]).toEqual([]);
  });

  it('el título ignora créditos y remasterización, no la versión', () => {
    expect(scrobbleTitle('Song (feat. X) - Remastered 2011')).toBe(scrobbleTitle('SONG'));
    expect(scrobbleTitle('Song (Live)')).not.toBe(scrobbleTitle('Song'));
  });
});
