import { describe, it, expect } from 'vitest';
import { buildTextQuery } from '../src/text-index.js';

describe('buildTextQuery', () => {
  it('asks for any of the words, lower-cased and quoted', () => {
    expect(buildTextQuery('Księgowania VAT', false)).toBe('"księgowania" OR "vat"');
  });

  it('adds the beginning of a longer word, without its ending', () => {
    expect(buildTextQuery('Księgowania VAT', true)).toBe('"księgowania" OR "księgowan"* OR "vat"');
  });

  it('keeps at least 4 characters of a beginning', () => {
    expect(buildTextQuery('redis code', true)).toBe('"redis" OR "redi"* OR "code"');
  });

  it('folds ł as the index does', () => {
    expect(buildTextQuery('Łódź', false)).toBe('"lódź"');
  });

  it('asks for a word once', () => {
    expect(buildTextQuery('Too big to TOO', false)).toBe('"too" OR "big" OR "to"');
  });

  it('adds a compound name as it stands too', () => {
    expect(buildTextQuery('better-sqlite3 binding', false))
      .toBe('"better" OR "sqlite3" OR "binding" OR "better-sqlite3"');
    // A word with a digit gets no beginning.
    expect(buildTextQuery('better-sqlite3 binding', true))
      .toBe('"better" OR "bett"* OR "sqlite3" OR "binding" OR "bindi"* OR "better-sqlite3"');
  });

  it('quotes what FTS5 would read as syntax', () => {
    expect(buildTextQuery('a"b NEAR(x) -y user_message:z', false)).toBe(
      '"a" OR "b" OR "near" OR "x" OR "y" OR "user" OR "message" OR "z" OR "a""b" OR "near(x)" OR "user_message:z"');
  });

  it('searches for the number of 100%', () => {
    expect(buildTextQuery('100%', true)).toBe('"100"');
  });

  it('is null for a query without words', () => {
    expect(buildTextQuery('?! -- "', true)).toBeNull();
    expect(buildTextQuery('   ', true)).toBeNull();
  });

  it('composes a decomposed query', () => {
    expect(buildTextQuery('księgowania'.normalize('NFD'), false)).toBe('"księgowania"');
  });

  it('does not let a NUL end the query early', () => {
    expect(buildTextQuery('alpha\0beta', false)).toBe('"alpha" OR "beta"');
  });

  it('counts only the first 64 distinct words', () => {
    const words = Array.from({ length: 200 }, (_, i) => `w${i}`);

    expect(buildTextQuery(words.join(' '), false)!.split(' OR '))
      .toEqual(words.slice(0, 64).map(word => `"${word}"`));
  });

  it('makes no compound name of words past the first 64', () => {
    const words = Array.from({ length: 64 }, (_, i) => `w${i}`);

    // Short enough to be a phrase, but its words aren't searched for.
    expect(buildTextQuery(`${words.join(' ')} x-y`, false)!.split(' OR ')).toHaveLength(64);
  });

  it('gives the compound names 64 parts between them', () => {
    const words = Array.from({ length: 20 }, (_, i) => `w${i}`);
    const pairs = words.flatMap(first => words.map(second => `${first}-${second}`));

    // 32 pairs use them up.
    expect(buildTextQuery(pairs.join(' '), false)!.split(' OR ')).toHaveLength(words.length + 32);
  });

  it('makes a compound name of 64 parts, not of 65', () => {
    const word = (parts: number) => Array(parts).fill('a').join('-');

    expect(buildTextQuery(word(64), false)).toBe(`"a" OR "${word(64)}"`);
    expect(buildTextQuery(word(65), false)).toBe('"a"');
  });

  it('makes no compound name of one long word of repeated parts', () => {
    expect(buildTextQuery(Array(5000).fill('0,1').join(','), false)).toBe('"0" OR "1"');
  });

  it('skips a compound name that doesn\'t fit what is left, not the shorter ones after it', () => {
    const long = Array(60).fill('a').join('-');

    expect(buildTextQuery(`${long} b-b-b-b-b c-d`, false))
      .toBe(`"a" OR "b" OR "c" OR "d" OR "${long}" OR "c-d"`);
  });
});
