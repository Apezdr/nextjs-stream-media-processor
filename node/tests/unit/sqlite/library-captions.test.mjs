/**
 * listCaptionsSince: the caption files the scanner recorded, read from the
 * published rows on a real SQLite file.
 */

import { describe, it, expect, jest, beforeAll, afterAll } from '@jest/globals';
import { promises as fs } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

// Both start things that keep the Jest process alive; neither is used here.
jest.unstable_mockModule('../../../utils/utils.mjs', () => ({
  fileExists: async (path) => fs.access(path).then(() => true, () => false),
}));
jest.unstable_mockModule('../../../lib/mongo.mjs', () => ({ mongoClient: {} }));

const dir = await fs.mkdtemp(join(tmpdir(), 'library-captions-'));
process.env.MEDIA_DB_DIRECTORY = dir;

const SINCE = '2026-12-01T00:00:00.000Z';
const LATER = '2026-12-02T00:00:00.000Z';
const caption = (url, lastModified = LATER) => ({ url, srcLang: 'x', lastModified });

let database;
let listCaptionsSince;
beforeAll(async () => {
  database = await import('../../../sqliteDatabase.mjs');
  ({ listCaptionsSince } = await import('../../../sqlite/libraryCaptions.mjs'));
  const db = await database.initializeDatabase();

  const movie = (name, urls, metadata = null) =>
    db.run('INSERT INTO movies (name, urls, metadata) VALUES (?, ?, ?)', [name, urls, metadata]);
  await movie('Films & Such (2026)', JSON.stringify({
    subtitles: {
      English: caption('/media/movies/Films%20%26%20Such%20(2026)/f.eng.hi.srt'),
      'English - Auto Generated': caption('/media/movies/Films%20%26%20Such%20(2026)/f.en.auto.srt'),
      Spanish: caption('/media/movies/Films%20%26%20Such%20(2026)/f.es.srt', '2026-11-30T23:59:59.999Z'),
    },
  }), JSON.stringify({ original_language: 'fr' }));
  await movie('No Metadata', JSON.stringify({ subtitles: { English: caption('/movies/No%20Metadata/n.en.srt') } }));
  await movie('No Captions', JSON.stringify({ mp4: '/movies/x.mp4' }));
  await movie('Broken Row', '{not json', '{not json');

  const show = (name, seasons, metadata) =>
    db.run('INSERT INTO tv_shows (name, seasons, metadata) VALUES (?, ?, ?)', [name, seasons, metadata]);
  await show('A Show', JSON.stringify({
    'Season 1': {
      episodes: {
        S01E01: {},
        S01E02: { subtitles: { Spanish: caption('/tv/A%20Show/Season%201/a%20S01E02.es.srt') } },
      },
    },
    'Season 2': {},
  }), JSON.stringify({ original_language: 'en' }));
  await show('Broken Show', 'nope', null);
});
afterAll(async () => {
  await database.closeAllDatabaseConnections();
  await fs.rm(dir, { recursive: true, force: true });
});

describe('listCaptionsSince', () => {
  it('gives the files written since, without those this server wrote', async () => {
    expect(await listCaptionsSince(SINCE)).toEqual([
      {
        path: 'movies/Films & Such (2026)/f.eng.hi.srt', mediaType: 'movie', title: 'Films & Such (2026)',
        season: null, episode: null, originalLanguage: 'fr', language: 'en', modified: LATER,
      },
      {
        path: 'movies/No Metadata/n.en.srt', mediaType: 'movie', title: 'No Metadata',
        season: null, episode: null, originalLanguage: null, language: 'en', modified: LATER,
      },
      {
        path: 'tv/A Show/Season 1/a S01E02.es.srt', mediaType: 'tv', title: 'A Show',
        season: 1, episode: 2, originalLanguage: 'en', language: 'es', modified: LATER,
      },
    ]);
  });

  it('gives none when nothing is that new', async () => {
    expect(await listCaptionsSince('2026-12-03T00:00:00.000Z')).toEqual([]);
  });
});
