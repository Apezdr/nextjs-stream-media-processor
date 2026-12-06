# Identity providers

External systems that already know which TMDB entity a library folder is. The
processor asks each configured provider for its claims at the start of every
scan tick and applies them to each folder's `tmdb.config` through one
precedence rule. Managed folders are matched exactly; unmanaged folders keep
the name search. Nothing configured means byte-for-byte today's behaviour.

## Layout

```
integrations/identity/
├── provider.mjs        IdentityProvider contract, claim/event shapes, library-path helpers
├── registry.mjs        PROVIDER_CLASSES — the one list; order is precedence
├── index-builder.mjs   pull every provider once per tick → IdentityIndex (path → claim)
├── reconciler.mjs      apply an index to the library, produce the report
├── routes.mjs          webhook + status/report/reconcile endpoints
├── index.mjs           createIdentityService — what app.mjs uses
└── arr/
    ├── arrProvider.mjs shared *arr base (v3 API, X-Api-Key, root map, webhook shape)
    ├── radarr.mjs      movies
    └── sonarr.mjs      tv
```

The precedence rule itself lives in `utils/tmdbConfig.mjs`
(`resolveIdentityPin`, `pinTmdbIdentity`), because it is about who may change
`tmdb_id` — a property of the file, not of any provider (§4.6 of
`docs/BACKEND_ARCHITECTURE.md`).

## When it runs

Freshness is the service's own job, not the scan tick's. A scan tick can run
for ten minutes after a batch of repairs, so the report would otherwise
describe the tick's start for that long.

| Trigger | Reason | Forced? |
|---|---|---|
| the service's own job, every `IDENTITY_RECONCILE_INTERVAL_SECONDS` (default 60, `0` = off, minimum 15) | `identity-tick` | no |
| top of every scan tick (`runGenerateList`) | `scan-tick` | yes |
| `POST /api/identity/reconcile` | `manual` | yes |
| a provider webhook that names a folder | `<provider>-webhook` | yes |

Unforced runs go through a change detector: every provider list is
fingerprinted over `(path, tmdbId, hasFile)` as it arrives, the library's
folder names are fingerprinted the same way, and if neither moved since the
last real run the report keeps its `at` and gets a fresh `checkedAt` with
`unchanged: true`. Nothing on disk is read or written on such a pass. One
provider failing on an unforced run leaves the last good report untouched
(the failure is on `status.providers[].lastFetch.error`); the next run after a
failure never skips. Concurrent callers share one run.

A repair found outside the scan tick (a write with `replacedId`) requests an
early scan so the title regenerates now.

The report publishes `checkedAt` (last time the providers were compared),
`at` (last time the library was actually reconciled), `unchanged`,
`checkedReason`, and `staleAfterMs` (3 × the job interval; 3 × the scan
cadence when the job is off). A page should judge freshness on `checkedAt`
against `staleAfterMs`, never on a threshold of its own.

## Claims without a TMDB id

A manager can know a folder without knowing its TMDB entity: Sonarr's
metadata comes from TheTVDB and the TVDB-to-TMDB mapping is missing for some
new shows (production 2026-09-22: *The Wayfinders*, tvdb 470313, imdb
tt29712397, tmdbId 0). Such an item is still a claim, with `tmdbId: null` and
its `externalIds`. The index builder offers it to `external-id-resolver.mjs`,
which asks TMDB's `/find` endpoint (IMDb first, then TVDB for tv) — an exact
lookup, cached for a day — and on a hit the claim becomes an ordinary one
(`resolvedVia` says how). Radarr items and future providers get the same
treatment.

The lookup has one rule, the same for a movie and a series. A source is asked
only when the one before it answered that TMDB has no entry; the first source
with anything else to say settles the pull.

| TMDB's answer for the id | What the resolver does |
|---|---|
| one entry | the claim takes that id |
| no entry, or TMDB's own 404 for the id | a miss; the next source is asked |
| several entries | none is taken; the claim stays unidentified until one is pinned by hand |
| the lookup failed, or the answer is not a `/find` result | unknown this pull; the next source is not asked, and the next pull asks again |

Several entries are never narrowed to the first one, because the order of
TMDB's list would then be choosing the title. A failed lookup never falls
through to the next source, because the two can name different entries: the
pin would follow whichever lookup happened to work that minute and flip back
on the next, and each flip is a full repull of the title. Either way the claim
stays unidentified, so nothing is written and the folder keeps the pin it has,
and it carries `unresolved`: `{ reason: 'ambiguous', via, candidates }` or
`{ reason: 'lookup-failed', via, error }`. A claim TMDB simply has no entry
for carries `unresolved: null`.

The provider goes on reporting the title without an id, so every pull (the
job's, once a minute, and each scan tick's) resolves it again from the cache.
The log says so once: `identity: resolved <path> to TMDB <id> via <source>
(<provider>)` is written at info when the answer appears or changes, and at
debug on the pulls that only find it again. The count of titles TMDB cannot
resolve either follows the same rule, keyed on which titles they are. So do
the two that need a look, at warn: `identity: TMDB has <n> entries for <path>
by its <source> id <id> (<candidates>)` and `identity: TMDB find by <source>
<id> failed for <path>`. A lookup that works again shows as the `resolved`
line, so the log has both ends of an outage. The service keeps that memory for
the life of the process, so the lines appear once more after a restart; a
failed pull forgets nothing.

What TMDB cannot resolve either is kept apart in the index and reported
under `managedUnidentified` — the folder, the provider, its external ids, the
availability fields, `localPin` (whatever the folder's own `tmdb.config`
holds), and `unresolved` (null when TMDB has no entry; otherwise the reason
above, with the candidates to choose from when there are several) — never
under `unmanaged`. The reason is part of the change-detector fingerprint (the
error text of a failed lookup is not), so the report is rebuilt when it
changes. The precedence rule has nothing to act on, so nothing is written. An unidentified claim with no folder on disk is an
ordinary provider-only row with `tmdbId: null` and `externalIds` attached.

## Provider-side facts on report rows

Provider-only and managed-unidentified rows forward what the provider says
about the title, unchanged and never guessed: `hasFile`, `released`
(Radarr `isAvailable`; Sonarr `status !== 'upcoming'`), `arrStatus` (the
app's lifecycle word), `monitored`, `externalIds`, and `art`
(`{ poster, backdrop }` — the app's *remote* image URLs from `images[]`,
poster and fanart; its own `/MediaCover` paths are never forwarded, and a
missing image is null). These titles are not in the library, so the admin
page has no local art for them. Only `released` is in the change-detector
fingerprint.

## How a claim becomes a repair

```
tick ─► buildIdentityIndex ─► reconcileIdentities ─► pinTmdbIdentity (per folder)
                                                        │
              write (id changed) ──► tmdb.config mtime moves ──► scanner: stale-by-config
                                                                  ──► generator force-refresh by id
              stamp (source only) ─► mtime preserved ──► nothing downstream re-runs
              keep / conflict ─────► no write; conflicts go in the report
```

The scanner and generator have no identity-specific branches. A write looks to
them exactly like an operator editing the id by hand, which is the path that
already wipes the old id's art and repulls.

## Managed files: which copy plays

When an upgrade imports a new file but the old one stays on disk, the folder
holds two copies and only one is the app's. Before this, the scanner published
whichever came first by container and name and pinned it, so production served
Nobody's leftover 1080p SDR file beside the 4K remux Radarr tracked.

`managedFilesFor(libraryRelativePath)` answers which files the provider
tracks. Radarr's movie list carries `movieFile`, so movies cost nothing extra;
Sonarr's series list carries no files, so `SonarrProvider#managedFiles`
fetches `/api/v3/episodefile?seriesId=` for one series. Answers are cached per
index build, and the scanner asks only for a folder (or show) that has a
choice to make, so Sonarr sees a request only for shows with a doubled
episode. The scanner gets the function as a plain option and never learns
which provider answered.

`pickPrimarySource` (`components/media-scanner/domain/video-sources.mjs`)
then publishes, in order: the managed file; the movie's identity pin; the best
file (HDR, then resolution). When the managed file wins, the movie's pin moves
to it, so a provider outage cannot hand the title back to the leftover.

`GET /api/identity/leftovers` lists the files a provider no longer tracks in
titles where it tracks another one (`keep`), with sizes and whether each is
still the playing copy until the next scan. `betterThanKept` marks a leftover
that beats the kept file (HDR, then resolution): production's Elio, where
Radarr swapped a Dolby Vision release for an SDR one. That is a provider
setting to fix, not a file to delete, and `reclaimableBytes` leaves it out.
It reads the titles the library already knows have several files, so its
cost follows the duplicates.
Titles with several files where the provider vouches for none are counted as
`unverified`, never guessed. Deleting a leftover is left to a person.

## Precedence

| stored `tmdb_id_source` | provider says | result | write-back |
|---|---|---|---|
| `manual` (or no source, default reading) | same id | manual pin | none |
| `manual` | different id | manual pin; **conflict reported** | none |
| `manual` | not managed | manual pin | none |
| `auto` / a provider | same id | that id | source stamped (mtime preserved) |
| `auto` / a provider | different id | provider id (the repair) | id + source |
| `auto` / a provider | not managed | stored id | none |
| nothing | any id | provider id | id + source |
| nothing | not managed | name search (today) | id + `source=auto` |

A human pin is the only thing that beats a provider; a provider is the only
thing that beats an automatic match; a search never overwrites anything.

`IDENTITY_UNSOURCED_PINS=auto` changes the first reading: legacy pins with no
source are treated as automatic and become repairable. Use it for one pass
after checking the conflict report, then remove it.

The admin `PUT /api/admin/metadata/config` marks an id it added or changed as
`manual` (`stampProvenanceForOperatorWrite`), so a hand correction is never
undone by the next tick.

## Configuration

```env
RADARR_URL=http://radarr:7878
RADARR_API_KEY=…
SONARR_URL=http://sonarr:8989
SONARR_API_KEY=…

# Optional. Default: basename(path) under movies/ or tv/.
# RADARR_ROOT_MAP=/processed_movies=movies;/anime_movies=movies
# SONARR_ROOT_MAP=/processed_tv=tv
# RADARR_TIMEOUT_MS=15000
# IDENTITY_UNSOURCED_PINS=manual
# IDENTITY_RECONCILE_INTERVAL_SECONDS=60
```

## Webhook (optional push)

Radarr/Sonarr → Settings → Connect → Webhook:

- URL: `https://<processor>/api/identity/webhook/radarr` (or `/sonarr`)
- Method: POST
- Username: anything; Password: one of the processor's `WEBHOOK_ID_*` values

The processor reconciles the one folder the event names and starts its normal
scan tick early for import/upgrade/rename/add events, so a finished download
reaches the frontend in seconds rather than up to three minutes.

## Endpoints

| Route | Auth | Purpose |
|---|---|---|
| `POST /api/identity/webhook/:provider` | webhook id (header or Basic password) or admin | provider push |
| `GET /api/identity/status` | webhook id or admin | providers, last index, recent events |
| `GET /api/identity/report` | webhook id or admin | last reconcile report (written, conflicts, provider-only, unmanaged) |
| `GET /api/identity/leftovers` | webhook id or admin | files a provider replaced but never deleted |
| `POST /api/identity/reconcile` | webhook id or admin | run a reconcile now |

## Adding a provider

1. Create `integrations/identity/<name>.mjs` (or `<family>/<name>.mjs`).
2. Subclass `IdentityProvider`. For a *arr clone, subclass `ArrProvider` and
   override `listEndpoint`, `webhookSubjectKey`, `eventKinds`, `itemHasFile`.
3. Implement `static fromEnv(env, deps)` → instance or `null` when unset.
   Throw for "set but wrong"; the registry reports it and skips the provider.
4. Implement `fetchClaims()` → `IdentityClaim[]` via `this.makeClaim(...)`.
   Claims are keyed by library-relative path (`movies/<folder>`, `tv/<folder>`).
5. Optionally implement `parseWebhook(body, headers)` → `IdentityEvent[]`.
   If the list carries the files the provider tracks, pass them to
   `makeClaim` as `managedFiles` (relative to the folder); otherwise override
   `managedFiles(claim)` to fetch them, or leave it returning null.
6. Add the class to `PROVIDER_CLASSES` in `registry.mjs`.
7. Tests: a fixture of the provider's list response, `fetchClaims` against an
   injected `fetchImpl`, and (if applicable) one webhook payload per event kind.

The provider's `name` is what gets written as `tmdb_id_source`, so keep it a
short lowercase token and never rename it once shipped.
