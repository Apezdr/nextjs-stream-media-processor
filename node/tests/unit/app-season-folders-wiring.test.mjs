/**
 * Seasons in other shows' folders (utils/seasonFolders.mjs), read off the
 * source of app.mjs, which cannot be loaded in a test, and of the routes.
 *
 * What a client is told and what it can then ask for must agree: the published
 * list has the seasons placed, and every route that takes a published show and
 * season finds the folder the files are in.
 */

import { describe, it, expect } from '@jest/globals';
import { readFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const NODE_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (file) => readFileSync(join(NODE_DIR, file), 'utf8');
const APP = read('app.mjs');

describe('seasons in other shows\' folders', () => {
  it('are placed in the /media/tv body before the caption stubs name the show and season', () => {
    const place = APP.indexOf('placeSeasonFolders(await getTVShows())');
    expect(place).toBeGreaterThan(0);
    expect(APP.indexOf('injectTvStubs(shows, langMap)')).toBeGreaterThan(place);
  });

  it.each(['app.mjs', 'sprite-route.mjs'])('every route by show and season in %s finds the folder first', (file) => {
    const routes = read(file).match(/^.*\.(?:get|post|put|use)\("[^"]*:showName\/:season[^\n]*$/gm);
    expect(routes.length).toBeGreaterThan(0);
    for (const route of routes) expect(route).toMatch(/", inSeasonFolder, /);
  });
});
