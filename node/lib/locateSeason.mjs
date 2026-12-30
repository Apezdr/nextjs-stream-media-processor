// lib/locateSeason.mjs
//
// Where the files of a published season are. A season may be published under
// another show than the folder it is in (utils/seasonFolders.mjs), and clients
// ask by what is published.

import { getTVShowByName, getTVShowSeasonFolders } from '../sqliteDatabase.mjs';
import { findSeasonEntry } from '../utils/mediaResolution.mjs';

/**
 * The folder, and the season's number in it, that have a published season.
 *
 * The show's own season comes first, as in placeSeasonFolders. A season no link
 * names is given back as it was asked for, so the caller answers for one that
 * does not exist as it always did.
 *
 * @param {string} showName - The show as published
 * @param {string|number} season - The season as published
 * @returns {Promise<{showName: string, season: string}>}
 */
export async function locateSeason(showName, season) {
  const asked = { showName, season: String(season) };
  const link = (await getTVShowSeasonFolders(showName))[parseInt(season, 10)];
  if (!link || findSeasonEntry(await getTVShowByName(showName), season)) return asked;
  return { showName: link.folder, season: String(link.season) };
}

/**
 * Express middleware for the /:showName/:season/... routes: the handler, and
 * every cache name it makes, see the folder that has the files. A season's
 * frames and sprites are then the same ones whichever show has it.
 */
export async function inSeasonFolder(req, res, next) {
  Object.assign(req.params, await locateSeason(req.params.showName, req.params.season));
  next();
}
