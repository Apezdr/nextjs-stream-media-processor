// utils/linkedSeasons.mjs
//
// One show made of several TMDB series.
//
// TMDB lists some shows that are one series here as a separate series per
// season. `seasons` in tmdb.config says which TMDB season describes a season of
// ours (tmdbConfig.mjs, getSeasonLinks); this puts the show's details together
// from those, in the shape TMDB gives a show that is one series, so nothing
// that reads metadata.json has to know.
//
// The show's own entry (`tmdb_id`) still says what the show is: name,
// description, art, trailer, rating. The seasons say what is in it.

/** Names TMDB gives a season that has none of its own. */
const UNNAMED_SEASON = /^(?:(?:Season|Series) \d+|Miniseries|Limited Series)$/i;

/** "The Dread: Salt and Ash" is "Salt and Ash" among the show's seasons. */
const storyName = (seriesName) => seriesName.replace(/^.*:\s+/, '');

const isOver = ({ status }) => status === 'Ended' || status === 'Canceled';
const airDate = (episode) => episode?.air_date ?? '';
const sum = (numbers) => numbers.reduce((total, number) => total + (number || 0), 0);

/** The people or things the series list in `field`, each once. */
function union(parts, field) {
  const byId = new Map();
  for (const { series } of parts) {
    for (const item of series[field] ?? []) if (!byId.has(item.id)) byId.set(item.id, item);
  }
  return [...byId.values()];
}

/**
 * The casts as one: the first-billed of each season, then the second of each,
 * so that no season's leads come after another's whole cast. Someone in several
 * is listed once, with all their roles, as TMDB does for a show of its own.
 */
function mergeCasts(casts, classifyRole) {
  const byId = new Map();
  for (let place = 0; place < Math.max(0, ...casts.map((cast) => cast.length)); place++) {
    for (const cast of casts) {
      const member = cast[place];
      if (!member) continue;
      const known = byId.get(member.id);
      if (!known) {
        byId.set(member.id, member);
        continue;
      }
      const episodes = known.total_episode_count + member.total_episode_count;
      byId.set(member.id, {
        ...known, roles: [...known.roles, ...member.roles], total_episode_count: episodes, type: classifyRole(episodes),
      });
    }
  }
  return [...byId.values()];
}

/** Fetch what a link names, saying which link it was when TMDB does not have it. */
async function follow(link, fetch) {
  try {
    return await fetch();
  } catch (error) {
    const entry = `${link.tmdbId} season ${link.tmdbSeason}`;
    throw Object.assign(new Error(`season ${link.seasonNumber} is linked to TMDB series ${entry}: ${error.message}`, { cause: error }), {
      entry, status: error.status ?? null,
    });
  }
}

/** One linked season: its series, its entry among our seasons, and its cast. */
const fetchLink = (link, getSeries, getSeasonCast) => follow(link, async () => {
  const [series, cast] = await Promise.all([getSeries(link.tmdbId), getSeasonCast(link.tmdbId, link.tmdbSeason)]);
  const season = series.seasons?.find(({ season_number }) => season_number === link.tmdbSeason);
  if (!season) throw Object.assign(new Error('the series has no such season'), { status: 404 });
  return {
    series,
    cast,
    shownAs: (seasonNumber) => (seasonNumber === link.tmdbSeason ? link.seasonNumber : undefined),
    season: {
      ...season,
      season_number: link.seasonNumber,
      name: link.name ?? (UNNAMED_SEASON.test(season.name) ? storyName(series.name) : season.name),
      // A series of one season often describes itself and leaves the season blank.
      overview: season.overview || series.overview,
      poster_path: season.poster_path || series.poster_path,
      // Where this season is on TMDB, for whoever looks up more of it there.
      source: { tmdb_id: link.tmdbId, season_number: link.tmdbSeason },
    },
  };
});

/**
 * A show's details with its linked seasons in them. All or nothing: throws when
 * any of them cannot be had, with TMDB's `status` and the `entry` it was about.
 *
 * @param {Object} show - its own entry's details, with the formatted cast
 * @param {Array<{seasonNumber: number, tmdbId: number, tmdbSeason: number, name?: string}>} links
 * @param {Object} tmdb - how to ask TMDB (tmdb.mjs)
 * @param {(tmdbId: number) => Promise<Object>} tmdb.getSeries - a series' details
 * @param {(tmdbId: number, season: number) => Promise<Array>} tmdb.getSeasonCast - one season's formatted cast
 * @param {(episodes: number) => string} tmdb.classifyRole
 * @returns {Promise<Object>}
 */
export async function addLinkedSeasons(show, links, { getSeries, getSeasonCast, classifyRole }) {
  const linked = new Map(links.map((link) => [link.seasonNumber, link]));
  const regular = (seasons) => seasons.filter(({ season_number }) => season_number > 0);
  const own = (show.seasons ?? []).filter(({ season_number }) => !linked.has(season_number));
  // A link that takes the place of a season of the show's own takes its people too.
  const replaces = regular(show.seasons ?? []).some(({ season_number }) => linked.has(season_number));

  const [ownCasts, linkedParts] = await Promise.all([
    replaces
      ? Promise.all(regular(own).map(async ({ season_number }) => ({ from: season_number, cast: await getSeasonCast(show.id, season_number) })))
      : [{ from: Math.min(...regular(own).map(({ season_number }) => season_number)), cast: show.cast }],
    Promise.all(links.map((link) => fetchLink(link, async (id) => (id === show.id ? show : getSeries(id)), getSeasonCast))),
  ]);

  const parts = [
    ...(ownCasts.length > 0 ? [{ series: show, shownAs: (seasonNumber) => (linked.has(seasonNumber) ? undefined : seasonNumber) }] : []),
    ...linkedParts,
  ];
  const seasons = [...own, ...linkedParts.map(({ season }) => season)].sort((a, b) => a.season_number - b.season_number);
  const cast = mergeCasts(
    [...ownCasts, ...linkedParts.map((part) => ({ from: part.season.season_number, cast: part.cast }))]
      .sort((a, b) => a.from - b.from)
      .map((group) => group.cast),
    classifyRole
  );

  // An episode a series names, numbered as ours, when it is in a season of ours.
  const episodes = (field) => parts
    .map(({ series, shownAs }) => ({ series, episode: series[field], season: shownAs(series[field]?.season_number) }))
    .filter(({ season }) => season !== undefined)
    .map(({ series, episode, season }) => ({ series, episode: { ...episode, season_number: season } }))
    .sort((a, b) => airDate(a.episode).localeCompare(airDate(b.episode)));
  const last = episodes('last_episode_to_air').at(-1);
  const next = episodes('next_episode_to_air')[0];
  const votes = sum(parts.map(({ series }) => series.vote_count));

  return {
    ...show,
    seasons,
    cast,
    recurring_cast: cast.filter(({ type }) => type === 'Recurring'),
    number_of_seasons: regular(seasons).length,
    number_of_episodes: sum(regular(seasons).map(({ episode_count }) => episode_count)),
    first_air_date: regular(seasons).map(airDate).filter(Boolean).sort()[0] ?? show.first_air_date,
    last_air_date: last?.episode.air_date ?? show.last_air_date,
    last_episode_to_air: last?.episode ?? null,
    next_episode_to_air: next?.episode ?? null,
    // Running while any part of it is; over as its latest part is.
    status: (parts.find(({ series }) => !isOver(series)) ?? last ?? parts[0]).series.status,
    in_production: parts.some(({ series }) => series.in_production),
    created_by: union(parts, 'created_by'),
    genres: union(parts, 'genres'),
    networks: union(parts, 'networks'),
    vote_average: votes
      ? Math.round((sum(parts.map(({ series }) => series.vote_average * series.vote_count)) / votes) * 1000) / 1000
      : show.vote_average,
    vote_count: votes,
  };
}
