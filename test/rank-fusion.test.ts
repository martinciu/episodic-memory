import { describe, it, expect } from 'vitest';
import { fuseByRank } from '../src/rank-fusion.js';

interface Row {
  id: string;
  is_sidechain: number;
  distance?: number;
}

const main = (id: string): Row => ({ id, is_sidechain: 0 });
const side = (id: string): Row => ({ id, is_sidechain: 1 });
const ids = (rows: Row[]) => rows.map(row => row.id);

describe('fuseByRank', () => {
  it('a row in both lists beats one at the same rank in a single list', () => {
    expect(ids(fuseByRank([main('a'), main('b')], [main('b'), main('c')]))).toEqual(['b', 'a', 'c']);
  });

  it('rows from only one list are kept', () => {
    expect(ids(fuseByRank([main('a')], [main('b')])).sort()).toEqual(['a', 'b']);
  });

  it('an empty list changes nothing', () => {
    const rows = [main('a'), side('b'), main('c')];

    expect(ids(fuseByRank(rows, []))).toEqual(['a', 'b', 'c']);
    expect(ids(fuseByRank([], rows))).toEqual(['a', 'b', 'c']);
  });

  it('on equal scores the main thread comes first, then the vector row', () => {
    expect(ids(fuseByRank([side('side')], [main('main')], 1))).toEqual(['main', 'side']);
    expect(ids(fuseByRank([main('a')], [main('b')], 1))).toEqual(['a', 'b']);
    // The same two ranks, the other way round.
    expect(ids(fuseByRank([main('a'), main('b')], [main('b'), main('a')], 1))).toEqual(['a', 'b']);
  });

  it('a row in both lists keeps the object from the vector list', () => {
    const fromVector = { ...main('a'), distance: 0.4 };

    const fused = fuseByRank([fromVector], [main('a')]);

    expect(fused).toHaveLength(1);
    expect(fused[0]).toBe(fromVector);
  });

  it('a lower text weight favours the vector list', () => {
    const vector = [main('a'), main('b')];
    const text = [main('c')];

    expect(ids(fuseByRank(vector, text, 1))).toEqual(['a', 'c', 'b']);
    expect(ids(fuseByRank(vector, text, 0.5))).toEqual(['a', 'b', 'c']);
  });
});
