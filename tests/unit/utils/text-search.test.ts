/**
 * Unit tests for page text chunking and ranking
 */

import { describe, it, expect } from 'vitest';
import { chunkText, rankChunks, parseChunkRange, tokenize } from '@/utils/text-search.js';

const PAGE = [
  'Site menu',
  'Install',
  'Run brew install widget or apt install widget.',
  'Configuration',
  'Settings live in ~/.config/widget/config.toml.',
  'Logging',
  'Set log_level to debug to see every request.',
  'Troubleshooting',
  'If the daemon fails to start, check the socket permissions.',
].join('\n');

const HEADINGS = [
  { level: 2, text: 'Install' },
  { level: 2, text: 'Configuration' },
  { level: 3, text: 'Logging' },
  { level: 2, text: '​\nTroubleshooting' },
];

describe('chunkText', () => {
  it('starts a chunk at each heading and records the section path', () => {
    const chunks = chunkText(PAGE, HEADINGS);
    expect(chunks.map((c) => [c.index, c.path, c.text])).toEqual([
      [0, [], 'Site menu'],
      [1, ['Install'], 'Run brew install widget or apt install widget.'],
      [2, ['Configuration'], 'Settings live in ~/.config/widget/config.toml.'],
      [3, ['Configuration', 'Logging'], 'Set log_level to debug to see every request.'],
      [4, ['Troubleshooting'], 'If the daemon fails to start, check the socket permissions.'],
    ]);
  });

  it('merges lines up to the target size and splits an overlong line at sentences', () => {
    const para = 'A sentence about nothing in particular. '.repeat(60).trim();
    const chunks = chunkText(['short one', 'short two', para].join('\n'));
    expect(chunks[0].text.startsWith('short one\nshort two')).toBe(true);
    expect(chunks.length).toBeGreaterThan(2);
    for (const c of chunks) {
      expect(c.text.length).toBeLessThanOrEqual(1000);
    }
  });

  it('does not take a long paragraph that repeats a heading word for a heading', () => {
    const chunks = chunkText('Install\nInstall the package first.', [
      { level: 2, text: 'Install' },
    ]);
    expect(chunks).toEqual([{ index: 0, path: ['Install'], text: 'Install the package first.' }]);
  });
});

describe('rankChunks', () => {
  const chunks = chunkText(PAGE, HEADINGS);

  it('ranks the chunk that answers the question first', () => {
    expect(rankChunks(chunks, 'where is the config file?')[0].chunk.index).toBe(2);
    expect(rankChunks(chunks, 'daemon will not start')[0].chunk.index).toBe(4);
  });

  it('matches section titles as well as text', () => {
    expect(rankChunks(chunks, 'logging')[0].chunk.index).toBe(3);
  });

  it('returns nothing when no word matches', () => {
    expect(rankChunks(chunks, 'kubernetes')).toEqual([]);
    expect(rankChunks(chunks, 'the and of')).toEqual([]);
  });
});

describe('tokenize', () => {
  it('folds case, accents and simple plurals, and drops stopwords', () => {
    expect(tokenize('The Cafés were installing packages')).toEqual(['cafe', 'install', 'package']);
  });
});

describe('parseChunkRange', () => {
  it('reads a number, a range and an open range, clamped to the text', () => {
    expect(parseChunkRange('3', 10)).toEqual([3, 3]);
    expect(parseChunkRange('3-5', 10)).toEqual([3, 5]);
    expect(parseChunkRange('8-', 10)).toEqual([8, 9]);
    expect(parseChunkRange('8-40', 10)).toEqual([8, 9]);
  });

  it('rejects text it cannot read and a start past the end', () => {
    expect(() => parseChunkRange('two', 10)).toThrow(/expected a number or a range/);
    expect(() => parseChunkRange('12', 10)).toThrow(/has 10 chunks/);
  });
});
