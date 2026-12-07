# Media Payload Contract — Containers, Identity, and JIT Transcoding

**Status: living document.** This is the implementation truth for what the media endpoints
emit about video sources. Its companion is
[`nextjs-stream/docs/jit-transcoder/backend-jit-url-emission.md`](../../nextjs-stream/docs/jit-transcoder/backend-jit-url-emission.md),
which states the *mission*; where the two disagree, this file describes what the code
actually does.

Each field below carries a **Status** marking the phase that ships it. Fields marked
`planned` are specified so the frontend can build against them before the backend lands
them — they are not in the payload yet.

| Phase | Branch | Ships |
|---|---|---|
| P0 | `epic/p0-scanner-baseline` | Scan concurrency bound, dead code removed |
| P1 | `epic/p1-media-resolution` | Container-agnostic discovery (§1–§3) |
| P2 | `epic/p2-info-sidecar` | `.info` sidecar v1.0011 — probe fields for eligibility (§8) |
| P3 | `epic/p3-media-identity` | `mediaIdentity` + `.mediaid.json` sidecar (§4) |
| P4 | `epic/p4-container-sources` | `urls.sources[]`; MKV/MOV titles become visible (§7) |
| P5 | — (frontend) | Identity cutover + WatchHistory remediation — in progress |
| P6 | `epic/p6-jit-emission` | `jitEligible`, `jitKey`, `jitUrl` (§9) — ships disabled |
| **P7** | `epic/p7-payload-emission-fixes` | **Emit movie `mediaIdentity`; hash the new episode fields; rename-vs-duplicate** |

---

## 1. What we pivoted away from

| Was | Why it broke | Now |
|---|---|---|
| **MP4-only discovery.** `findMp4File()` plus eight inline `.endsWith('.mp4')` filters | An `.mkv` or `.mov` title was invisible: no URL, no length, no dimensions, no `_id`, and therefore absent from the incremental hash sweep | One module, [`node/utils/mediaResolution.mjs`](../node/utils/mediaResolution.mjs), driven by `VIDEO_EXTENSIONS` |
| **Four different episode matchers.** Two supported legacy `03 - Name` keys, two silently did not | The full-video route and the clip route disagreed about whether an episode existed | `matchesEpisodeKey()` — the union of all four |
| **Literal `` `Season ${n}` `` joins** in five places | Missed `Season 01` and `Season 2 - Pilot Arc` entirely | `findSeasonFolder()` / `resolveSeasonDir()`, matched numerically |
| **Chapter path rebuilt by string surgery** — stripped the real extension, re-appended `.mp4` | 404'd for any non-mp4 title *even when its stored URL was correct* | Resolve the real file, then derive the chapter name from it |
| **`-original.mp4` clip cache** — remuxed source bytes into a hardcoded `.mp4` name | An `.mkv` source produced matroska bytes in a `.mp4` file served as `video/mp4`; three-way mismatch | Extension derived from the source container, with a matching eviction predicate |
| **3-entry MIME table** | `.mov` / `.m4v` / `.avi` served as `application/octet-stream`, which browsers refuse to play | One entry per `VIDEO_EXTENSIONS` member |
| **Identity derived from the played URL** | A rename, remux, or container swap orphaned watch history — and it already did once in production | `mediaIdentity.id`, derived from the folder path and persisted to a sidecar on the media volume (§4) |
| **Frontend-constructed JIT URLs** | The backend is co-located with the transcoder and already knows the library layout, so making every client re-derive the base64 encoding was pointless indirection | Backend emits `jitUrl` and `jitKey` (§9) |

---

## 2. Supported containers · Status: **shipped P1**

`VIDEO_EXTENSIONS` in [`node/utils/utils.mjs`](../node/utils/utils.mjs) is the single source
of truth:

```js
export const VIDEO_EXTENSIONS = ['.mp4', '.m4v', '.mov', '.mkv', '.webm', '.avi'];
```

**The order is load-bearing.** It orders `sources[]` (which the movie hash folds in) and breaks
ties when choosing "the" video file of a folder that holds more than one (see "Which source is
primary" below). `.mp4` stays first because that is what the scanner has always chosen, and
today's watch-history identity is derived from the published URL — reordering would repoint
existing titles. New containers are appended or inserted *after* `.mp4`, never in front of it.

Matching is case-insensitive (`Movie.MKV` works). Files containing `-TdarrCacheFile-` are
excluded: they are valid containers written mid-transcode, so an extension filter alone would
happily return one.

---

## 3. Resolution rules · Status: **shipped P1**

Every "which file is this?" question goes through `mediaResolution.mjs`.

**Selecting a file** — three tiers, in order:

1. **Exact filename match** against the caller's stored filename.
2. **Stem match across containers.** The stored filename says `Show.S01E03.mp4` but Tdarr
   remuxed it to `.mkv`. This resolves and logs at info level. It used to 404.
3. **`VIDEO_EXTENSIONS` priority order**, constrained by an episode pattern for TV.

**A miss returns `null`, never a wrong file.** The old `findMp4File` fell back to "any `.mp4`
in this directory", which for TV meant requesting a missing episode silently served a
*different* episode. That is now a `null` and a 404.

**Episode identification** accepts both the standard `S01E03` token and the legacy
`03 - Episode Name` form, in filenames and in stored blob keys, with padded or unpadded input.

**Season folders** are matched by the numeric value of their first digit run, over
directories only — a stray `Season 1 notes.txt` beside a real `Season 1` folder is ignored.

**Path safety.** `resolveMovieVideo` / `resolveSeasonDir` / `resolveEpisodeVideo` take
untrusted title names and route them through `safeJoin`, which throws `PathTraversalError`.
Previously only the admin routes were guarded; the video, frame, clip, sprite, and chapter
routes were not.

---

## 4. Identity · Status: **shipped P3**

**`mediaIdentity.id` is what watch history joins on.** Do not derive identity from a URL, a
filename, or `_id`.

Two constraints decided the design: it must survive a database refresh (so SQLite cannot be
the source of truth), and it must not depend on a service the operator may not have configured
(so TMDB cannot be the anchor). What is left is the media volume.

**The id is derived from the library-relative folder path, then persisted to a
`.mediaid.json` sidecar beside the media.** Derivation makes it self-healing; persistence makes
it rename-proof.

| Change | Survives | Why |
|---|---|---|
| Remux `.mkv` → `.mp4`, re-encode in place | ✅ | Identity is folder-level |
| Add / remove a container | ✅ | Same |
| Episode file rename | ✅ | Episode id is `showId` + coordinate, never the filename |
| **DB drop / rebuild / refresh** | ✅ | Sidecars are read back; ids are byte-identical |
| **Folder rename** | ✅ | The sidecar travels with the folder and wins over re-derivation |
| Sidecar deleted, folder unchanged | ✅ | Re-derives identically |
| Sidecar deleted **and** folder renamed | ❌ | The one accepted gap — needs an admin remap |
| TMDB re-points, or was never configured | ✅ | No TMDB dependency at all |

```jsonc
// movies/Dune (2021)/.mediaid.json   —   tv/Breaking Bad/.mediaid.json
{
  "v": 1,
  "id": "mid:a91c04f7e2b6d558",         // sha256(library-relative path)[0:16], frozen at first sight
  "derivedFrom": "movies/Dune (2021)",  // provenance; stale after a rename, and that is fine
  "primarySource": "Dune.2021.mkv",     // which file publishes as urls.mp4
  "firstSeen": "2026-07-25T18:02:11.000Z",
  "previousIds": []                     // appended on a repoint, never by a normal scan
}
```

`firstSeen` is when the folder entered the library, published as `mediaIdentity.firstSeen`. It
is set once and a replaced or upgraded file does not move it. What moves it is an **arrival**: a
movie folder (or an episode) that held no video for longer than `VIDEO_RETURN_GRACE_HOURS`
(default 24) and then holds a file it did not hold before is dated the scan that finds the file.
While the gap lasts the sidecar records it, with the name and size of each file that went, which
is how a return is told from an arrival:

```jsonc
{
  "videoGone": { "since": "2026-10-05T05:53:10.000Z", "lost": [{ "name": "Dune.2021.mkv", "size": 734003200 }] },
  "previousFirstSeen": ["2026-07-25T18:02:11.000Z"],  // every date an arrival replaced, for the record
  "arrivalReplaced": "2026-07-25T18:02:11.000Z",      // the last one, until the folder is next found without a video
  // a show's sidecar keeps the same per episode, beside its `episodes` date map:
  "episodesGone": { "s01e03": { "since": "…", "lost": [{ "name": "…", "size": 1 }] } },
  "episodesReplaced": { "s01e03": "2026-07-25T18:02:11.000Z" }
}
```

The date moves on evidence only:

- **The gap record is trusted only as far as the title's row agrees with it.** The row is what the
  last scan published. A gap is recorded by the scan that sees it start, from the files the row
  names. A folder found empty whose row published a video starts its gap at that scan, whatever
  record its sidecar already carries (a sidecar restored from a backup, a gap whose end could not
  be written). The gap ends in an arrival only when the row published no video. A new folder with
  no video in it yet starts its gap with nothing lost (as do the gaps recorded once for a library
  older than this rule, below).
- **The gap runs to the moment the new file landed**, read from the file's change time, not to the
  scan that found it. A processor that was down for two days after it caught an upgrade mid-swap
  measures the eleven minutes the folder was empty.
- **"The same file" is a file of the same size**, whatever it is called now.

| Found where there was no video | `firstSeen` |
|---|---|
| A different file that landed after the grace period | **moves** to the scan that finds it |
| A different file that landed inside the grace period (an upgrade caught mid-swap), however late it is found | unchanged |
| The same file (same size, under any name), however long it was gone | unchanged |
| A file that cannot be read | unchanged |
| A file that was already there before the gap began (another disk mounted in its place) | unchanged |
| Any file, after a gap no scan saw the start of (the folder was already empty when this record began; the database was rebuilt) | unchanged (but see a library older than this rule, below) |
| Any file, in a folder whose row published a video last scan (a sidecar restored from a backup) | unchanged |
| An episode whose coordinate two season folders hold ("Season 1" beside "Season 01") | unchanged |

**A library that is older than this rule** holds titles that were already without a video when
the rule arrived: a placeholder folder, an episode that was deleted. No scan saw those gaps
start, so they had no record, and the first video to land there would have kept the old date.
They are recorded once. One scan on a processor that has the step gives every such title a gap
record that starts at that scan, with nothing lost (`"videoGone": { "since": "…", "lost": [] }`):
a movie folder its row published without a video and that holds none, and an episode a show's
sidecar knows that its row does not publish. From then on the rules above apply to them, with one
difference: a record that names no file cannot tell the file that went, copied back, from a new
one, so after the grace period either is an arrival. (A file that cannot be read is still never
one, and neither is a file that was there before the record began.) The grace period for these
titles runs from that scan.

The step runs once per library, at the first scan that finds the library there. Until then it
waits and records nothing: while the library folder cannot be read or holds none of the folders
the database knows (a media mount that is not up, a disk being restored), while the database has
no rows for the library (a new database runs it at its second scan, once the first has filled the
rows), and while the media volume takes no write at all (tried again once an hour). That it ran
is kept in two places, and either one is enough: a marker file in the library folder
(`movies/.mediaid-unseen-gaps.json`, `tv/.mediaid-unseen-gaps.json`), written before any record,
and a row in the database (`library_state`, keys `unseen-gaps:movies` and `unseen-gaps:tv`). A
rebuilt database still has the marker, a library whose titles were moved to another folder still
has the database, and whichever is missing is written again. Only a library that loses both runs
the step a second time. A title the run could not look at (no sidecar that can be read, a folder
that is not there or cannot be read, a show whose row publishes none of the videos its folder
holds) and a record it could not write are named in the log (`unseen gaps (movies): …`,
`unseen gaps (tv): …`) and are not tried again: they keep the date they have, as they did before
the step existed. A marker that says `started` and nothing more is a run that did not finish, or
whose result could not be written to it; the log says which. A library folder the processor may
not write in takes no marker: the step runs all the same and only the database says so, which
the log notes.

A movie whose date an arrival has just moved publishes the date it replaced beside it:
`mediaIdentity: { id, scheme, firstSeen, replacedFirstSeen }`. The key is there from the scan
that moved the date until the folder is next found without a video, and absent on every other
title, so it changed no existing entry or hash and needed no payload-version bump. It is how a
consumer tells a date this processor **moved** from one it merely holds: a consumer that keeps an
earlier date of its own (the frontend does, for every title older than the sidecars) must not
take a later `firstSeen` without it. It ends with the next gap on purpose: a marker that outlived
its gap would hand an old arrival to whichever later upgrade a consumer happened to see the
folder empty in. The sidecar states it as `arrivalReplaced`, written in the same write as the
moved date, so a scan that fails before it saves the title's row does not lose it; the
`movies.first_seen_replaced` column is its cache. Episodes publish no such key; the frontend
re-creates an episode's document when it comes back.

- **Movie id** — the sidecar's `id`.
- **Episode id** — `` `${showId}:s${SS}e${EE}` ``, e.g. `mid:3e88b1049fc7a2d1:s01e03`. One
  sidecar per *show*, not per episode.
- Separators are normalised before hashing so a Windows host and a Linux host derive the same
  id — a host migration must not fork watch history.

**Emitted as** `mediaIdentity: { id, scheme: "mid" }`, at the movie level and flat on each
episode. `null` when identity could not be resolved this pass.

**`mediaIdentity` vs `_id`** — do not conflate them. `mediaIdentity` is *location* identity:
one per title, stable across re-encodes. `_id` is `info.uuid`, a mediainfo header hash: **per
file**, so it differs between containers and rotates whenever the bytes change. The video and
sprite caches key on `_id` precisely because it rotates.

**Scanner behaviour**

| State | Action |
|---|---|
| Sidecar present and parseable | Use its `id`. Never re-derive. |
| No sidecar | Derive, write it, log `identity established` |
| Sidecar unparseable or a future `v` | **Do not overwrite** — derive for this pass only, log `identity sidecar unreadable` |
| Same id presented under a **different name in a later scan** | **Rename.** Follow it — update the index row, keep the id. |
| Same id claimed by two titles **within one scan** | **Duplicate** (a copied folder with a cloned sidecar). Re-derive the second from its own path, record the displaced id in `previousIds`, log `identity duplicate` + `identity repointed` |
| Media volume read-only | Use the derived id, log `identity sidecar write failed`, retry next scan |

> The last two rows are the same observation separated only by **time**, and
> conflating them is a trap worth naming. A rename and a copied folder both present
> a familiar id under an unfamiliar name; comparing against the *stored* row cannot
> tell them apart, and treating a rename as a duplicate repoints identity on the
> first scan after any rename — discarding the one thing persisting the id buys over
> deriving it. Only two titles claiming one id **in the same pass** prove a duplicate,
> because only then are both folders known to exist.

`primarySource` is seeded **once**, from the row's already-stored `urls.mp4`, and never
recomputed. Today's scanner picks the *last* `.mp4` in a multi-mp4 folder while priority-order
selection picks the *first*; recomputing would silently repoint those titles' published URL,
which the frontend still derives its legacy watch-history key from until its cutover lands.

**`media_identity_index` in SQLite is a rebuildable cache**, not authoritative state — its only
active job is the duplicate check. `DROP TABLE media_identity_index` and rescan reproduces it
exactly. Likewise `movies.media_id` / `tv_shows.media_id` are cached copies of the sidecar
value. Nothing here needs backing up; the media volume already is the backup.

**Where the id surfaces.** `movies.media_id` is a column, and the movie readers
(`getMovies` / `getMovieById` / `getMovieByName`) reshape rows into an explicit allowlist — a
column missing from that list is invisible to `/media/movies` regardless of what the scanner
stored. Episode identity instead rides inside the `seasons` JSON blob, which passes through
untouched. If a new identity field ever fails to appear on movies but works on TV, that
allowlist is the first place to look.

---

## 5. Movie payload

`GET /media/movies` → `urls`:

| Field | Type | Status | Notes |
|---|---|---|---|
| `mp4` | string | shipped | **Legacy name.** The primary source URL, whatever its container — for an MKV-only title this ends in `.mkv`. It is a *locator*, never a container claim. New code should read `identityUrl` and `sources[]`. |
| `mediaLastModified` | ISO string | shipped | mtime of the primary source. Drives the incremental hash sweep. |
| `subtitles`, `chapters`, `poster`, `backdrop`, `logo`, `metadata` | — | shipped | Unchanged by this pivot |
| `sources[]` | array | **shipped P4** | Every video file for this title — see §7 |

`mediaIdentity` (object, **shipped P3** — see §4) sits at the movie level beside `urls`.
`jitEligible` / `jitUrl` (**shipped P6** — see §9) live *inside* `urls`, beside `urls.mp4`.

## 6. TV payload

`GET /media/tv` → `seasons[<Season Name>].episodes[<key>]`:

| Field | Type | Status | Notes |
|---|---|---|---|
| `filename` | string | shipped | Basename with extension |
| `videoURL` | string | shipped | Primary source URL — the TV counterpart of `urls.mp4` |
| `_id` | string | shipped | `info.uuid`, a mediainfo header hash. **Per file**, so it varies by container and rotates on re-encode. Not identity — see §4. |
| `mediaIdentity` | object | **shipped P3** | `{ id, scheme }`, flat on the episode. `id` is `` `${showId}:s##e##` `` |
| `sources[]` | array | **shipped P4** | Every container for this episode — see §7 |
| `jitEligible`, `jitUrl` | boolean / string\|null | **shipped P6** | Flat on the episode, describing the primary source — see §9 |

**Episodes carry flat fields by design and will not gain a `urls` bag.** Nesting them would
reshape a hot payload and change the input shape of `generateTVShowHashes`, forcing a resync
for no benefit.

---

## 7. `sources[]` · Status: **shipped P4**

One entry per video file in the title's folder. Present on movies as
`urls.sources[]` and flat on each episode as `sources[]`.

```jsonc
{
  "url": "string",                // as served, percent-encoded
  "filename": "string",           // decoded basename
  "container": "mp4|m4v|mov|mkv|webm|avi",
  "formatName": "string|null",    // ffprobe format.format_name, verbatim
  "size": "number|null",          // bytes
  "length": "number|null",        // duration, ms
  "dimensions": "string|null",    // "1920x1080"
  "videoCodec": "string|null",
  "pixFmt": "string|null",
  "fieldOrder": "string|null",    // null = unknown; treat as progressive
  "hdr": "string|null",
  "audioTrackCount": "number",
  "audioLanguages": "string[]",   // distinct, normalized, sorted; [] when untagged
  "mediaLastModified": "string",
  "uuid": "string|null",          // info.uuid of THIS file, not of the title
  "isPrimary": "boolean",         // exactly one true
  "jitEligible": "boolean",       // see §9
  "jitReason": "string|null",     // why not, when ineligible
  "jitKey": "string|null",
  "jitUrl": "string|null"
}
```

**Ordering is a hard contract**, not cosmetic: `movies.urls` is folded wholesale into the
movie hash, so a `readdir`-order-dependent array would make that hash flap between scans and
force a permanent resync loop. Sorted by `VIDEO_EXTENSIONS` index, then by filename.

**Invariants:** exactly one `isPrimary: true` when the array is non-empty; that entry's `url`
equals `urls.mp4` (movies) or `videoURL` (episodes); an empty array means neither is emitted.

**Which source is primary** (`pickPrimarySource`, payload v9) — the file Radarr/Sonarr tracks
when the folder has a choice; otherwise the identity sidecar's pinned `primarySource` when that
file is still present (movies); otherwise the best file, HDR first and then resolution class,
with ties going to `VIDEO_EXTENSIONS` priority order. The pin is what keeps an existing title
publishing the same URL it published before this shipped; it moves only to follow the
manager's file, so an upgrade that leaves the old file behind no longer keeps serving it.

**An unprobeable file is still a source.** If ffprobe cannot read it, the entry is published
with null facts rather than dropped — a file that exists and can be served should not vanish
from the catalog because a probe failed.

**Multiple containers of the same episode collapse to one entry.** A season holding both
`S01E01.mp4` and `S01E01.mkv` yields a single episode with both in `sources[]`; its primary is
the one Sonarr tracks, else the better one, else the `.mp4`. Previously the two would have written to the same episode key
and the winner would have flipped with readdir order, moving that episode's URL on every scan.

**`directPlayLikely` is deliberately not emitted.** Whether the transcoder can remux rather
than re-encode depends on `JIT_DIRECT_PLAY`, `JIT_HDR`, segment-size floors, and a keyframe
map — all transcoder-side config this backend cannot observe. The raw facts above let any
consumer recompute it; a derived boolean would silently rot.

---

## 8. `.info` sidecar v1.0011 · Status: **shipped P2**

Each video file has a `<filename>.info` sidecar next to it, written by
[`node/infoManager.mjs`](../node/infoManager.mjs). It is a **cache**, not a source of truth —
delete one and it regenerates. A trimmed copy of `additionalMetadata` is published to the
frontend: a movie's `additional_metadata` keeps duration, dimensions, width, height, size, the
first video track's codec, bitrate and frame_rate, and the first audio track's codec and
channels; an episode's `additionalMetadata` keeps its size (`node/lib/mediaPayload.mjs`). The
caption stubs and the metadata hashes still read the full record.

v1.0011 adds the facts needed to decide whether the transcoder can serve a file without
losing anything, at **zero extra subprocess cost** — the existing
`ffprobe -show_format -show_streams` call already returned them and threw them away.

```jsonc
additionalMetadata: {
  format: {                       // NEW — null when probing failed
    formatName: "matroska,webm",  // ffprobe format_name, verbatim (comma-joined family)
    formatLongName: "Matroska / WebM",
    bitrate: 8000000
  },
  video: [{
    codec, frame_rate, bitrate, aspect_ratio, width, height,
    pix_fmt, field_order,                            // NEW — gate the remux path
    color_transfer, color_primaries, color_space,    // NEW — HDR10 / HLG / SDR
    profile, level                                   // NEW
  }],
  audio: [{
    codec, channels, sample_rate, bitrate,
    language,      // UNCHANGED, and NOT a language code — see below
    languageTag,   // NEW — strict code, lowercased; null for absent/"und"
    title,         // NEW
    disposition: { default, comment, visual_impaired, descriptions }  // NEW
  }]
}
```

**`language` vs `languageTag`.** The pre-existing `language` field falls back to
`tags.title` when no language tag is present, so it can hold `"Director Commentary"` or
`"English [DTS-HD MA 5.1]"`. It is left exactly as-is in the sidecar (it is no longer
published: the frontend never read it). **Any policy decision about how many languages a file carries must use
`languageTag`**, which comes only from `tags.language|LANGUAGE|lang`. A three-track file with
one tagged language yields 3 distinct `language` values and 1 distinct `languageTag`.

**Probe failure writes a shaped empty**, not `{}` — every key present, values null.
`validateInfo` tests for the *presence* of `format`, so a bare `{}` would fail validation,
regenerate, fail again, on every `getInfo` call forever. There is a regression test pinning
this.

**Convergence.** Movies re-probe through `needsInfoRegeneration`, which covers every container
as of P4. It had to stay `.mp4`-only until then: it decides whether to *reprocess*, while
`processVideoFiles` is what actually calls `getInfo`, so widening the first without the second
makes every folder containing an `.mkv` reprocess on every scan tick forever. They widened
together. TV has no equivalent check and converges via the payload-signature bump instead.

---

## 9. JIT emission · Status: **shipped P6**, addressability split in **v4**, audio groups in **v5**

Four fields per source, plus `jitEligible`/`jitUrl` at title level describing the primary:

| Field | Meaning |
|---|---|
| `jitEligible` | **Recommendation.** The transcoder can serve this file **without the viewer losing anything** |
| `jitReason` | Why not recommended, when `jitEligible` is false. `null` when it is. Doubles as the "what you'd lose" label for override UIs. |
| `jitKey` | **Addressability.** base64url of the transcoder-relative path — build variant/init URLs without re-deriving the encoding |
| `jitUrl` | `{base}/stream/{jitKey}/master.m3u8`. Emitted for every **addressable** file when a public base URL is configured — eligible or not. |

Movies carry `urls.jitEligible` / `urls.jitUrl` beside `urls.mp4`; episodes carry them flat
beside `videoURL`. Each follows its own container's existing convention.

### Three separate facts

| Fact | Field | Answers |
|---|---|---|
| Recommendation | `jitEligible` + `jitReason` | "Does routing this through JIT lose the viewer anything?" |
| Addressability | `jitKey` / `jitUrl` | "Can the transcoder reach and serve this file at all?" |
| Liveness | *nobody's* | "Is the transcoder up right now?" — **the client health-checks at serve time and falls back to the raw URL.** |

These were two fields, and URL emission was gated on eligibility. That made the frontend's
per-title "Always JIT" override unimplementable: an admin could force the serve-time *decision*
but there was no manifest URL to point at, because the payload had declined to carry one. See
[`jit-url-addressability.md`](./jit-url-addressability.md).

`jitEligible: false` **with a non-null `jitUrl`** is the intended combination for
probe-incomplete sources, not a contradiction. **Nothing downstream may derive one from the
other.** Default serve modes still require `jitEligible === true` to auto-swap; only an explicit
per-title override uses the URL regardless.

> Multi-audio was the motivating case for this split and, as of v5, no longer produces that
> combination — those titles are plainly eligible. The split stays: probe-incomplete still needs
> it, and the override needs a URL for whatever it is pointed at.

Emission rule (`node/components/media-scanner/domain/video-sources.mjs`):

```
jitKey/jitUrl emitted  ⟺  JIT_ELIGIBILITY_ENABLED
                          && JIT_TRANSCODER_URL configured
                          && container ∈ {mp4, m4v, mov, mkv, webm, avi}
```

Every container the scanner discovers is addressable. `.avi` joined in payload v12, once the
transcoder had been run against the library's AVI files and fixed for them: it decodes their
MPEG-4 Part 2 video in software (no GPU here decodes it), and it needed two timeline fixes
those files exposed. This host must not publish v12 ahead of a transcoder that carries them
(its cache epoch 19): an older transcoder answers the master for an `.avi` and then fails every
segment. The container rule stays for whatever container is discovered next. The host toggle
remains the master switch: off ⇒ no flags and **no URLs**, anywhere.

### The predicate

Deliberately narrower than "can the ladder decode this?", which is nearly always yes and
therefore useless. It asks whether routing the file through JIT is a strict improvement. This
governs `jitEligible` only — since payload v4 it no longer gates the URL.

1. `!hostEnabled` → `host-disabled`
2. Container ∉ {mp4, m4v, mov, mkv, webm, avi} → `container-unsupported`. No discovered container is outside the set today; the rule guards the next one added to `VIDEO_EXTENSIONS`.
3. No `videoCodec` or no `formatName` → `probe-incomplete`. **Fails closed.** A pre-v1.0011 sidecar cannot supply these, so the flag simply does not appear until it converges — which is why the probe bump and this rollout need no sequencing between them. Still addressable: the transcoder runs its own probe at serve time.
4. Otherwise eligible.

Only rule 1 (`host-disabled`) and rule 2 (`container-unsupported`) also suppress `jitKey`/`jitUrl`.

**Multi-language audio no longer disqualifies (v5).** It was rule 4, and the original reason this
predicate existed: the transcoder collapsed multi-audio to a single language chosen by a
process-global, so JIT silently cost the viewer a track that direct play gave them. It now
publishes **every audio track as an HLS audio group** and the player picks, so nothing is lost
and those titles auto-swap under the default serve modes like any other. `audioLanguages` is no
longer an input to this predicate at all — it stays in `sources[]` for consumers that surface
which languages a file has.

**HDR and Dolby Vision do not disqualify** — the tone-map path is always present and PQ
passthrough is additive. **Interlaced does not disqualify** — `field_order` gates only the
zero-cost remux rung, never the ladder.

### Configuration

| Var | Default | Effect |
|---|---|---|
| `JIT_ELIGIBILITY_ENABLED` | `false` | Advertise capability at all. Folded into `payload_signature`, so flipping it plus one scan converges the library — and flipping back is the rollback. |
| `JIT_TRANSCODER_URL` | unset | **Public** base URL, reachable by end clients. Unset ⇒ no `jitUrl` anywhere, even for eligible files. |
| `JIT_SOURCE_PREFIX` | `''` | Prefix when `BASE_PATH` here and `JIT_SOURCE_DIR` there are not rooted alike. Empty is correct for the standard shared-volume topology. |

**`JIT_AUDIO_LANG` is set on the transcoder, not here** — this backend never reads it, which is
why it has no row above. It used to decide which language *survived* a collapse; now that every
track is published as an audio group, it selects the **default** track and the player can switch
away from it. That demotion from "silently destroys the other languages" to "picks a default" is
what made rule 4 removable.

> **Security.** The transcoder is unauthenticated with permissive CORS, and `jitKey` is
> reversible base64. Publishing `JIT_TRANSCODER_URL` makes everything under its media root
> fetchable by anyone who can reach that host. Front it with something that authenticates, or
> keep it on a network where that is acceptable. Confirm this before enabling.

---

## 10. Non-goals and known gaps

- **`.avi` plays only through the transcoder.** No browser or TV decodes the container, so its
  raw URL is published like any other source's but is not a fallback a client can use.
- **`.ts` / `.m2ts` are not discovered at all.** Adding them is a one-line change to
  `VIDEO_EXTENSIONS` plus a MIME entry, deliberately deferred.
- **Subtitles are entirely this backend's job.** The transcoder emits no
  `EXT-X-MEDIA:TYPE=SUBTITLES` and no WebVTT — sidecar SRT only. A client playing through JIT
  must attach subtitle tracks itself.
- ~~**Multi-audio collapses to one language**~~ **Resolved (v5).** The transcoder publishes every
  audio track as an HLS audio group; `JIT_AUDIO_LANG` now picks the default rather than
  discarding the rest, and multi-language sources are `jitEligible: true`.
- **DASH is a 501 stub** in the transcoder. HLS only.
- **A title with several containers publishes ONE playable URL** (`urls.mp4` /
  `videoURL`) — the primary. The primary is the file Radarr/Sonarr tracks; without one, a
  movie's identity pin, else the best file (HDR, then resolution); see `pickPrimarySource` in
  `video-sources.mjs`. The others are described in `sources[]`; choosing among them for
  playback is the client's call. There is no per-source playback endpoint.
- **`fileNames` / `lengths` / `dimensions` are informational.** They are keyed by filename and
  now cover every container. `sources[].length` and `sources[].dimensions` are authoritative.

---

## 11. Payload versioning

Every scanned row stores a `payload_signature` — currently `` `${MEDIA_PAYLOAD_VERSION}:jit0|jit1` ``,
at **v12** (see [`node/lib/payloadVersion.mjs`](../node/lib/payloadVersion.mjs)).

| Version | Change |
|---|---|
| 2 | `mediaIdentity` added (P3) |
| 3 | `urls.sources[]` / `episode.sources[]` added; non-mp4 containers discovered (P4) |
| 4 | `jitKey`/`jitUrl` decoupled from `jitEligible` (§9) — nothing changes on disk, so the bump is the *only* thing that converges it |
| 5 | `multi-audio-language` rule dropped (§9): multi-language titles flip to `jitEligible: true` and lose their `jitReason`. Again nothing on disk changes. |
| 6 | `mediaIdentity.firstSeen` added on movies and episodes; the show-level `mediaIdentity` published for the first time |
| 7 | `hdr` and `mediaQuality` recomputed by the HDR detection fix (`.info` sidecar v1.0012). Shows regenerate their sidecars only because this bump reprocesses them. |
| 8 | `hdr` and `mediaQuality` recomputed by the HDR10+ fix (`.info` sidecar v1.0013), for the same reason. |
| 9 | A title with several video files publishes the one Radarr/Sonarr tracks (else the best: HDR, then resolution) as its primary, instead of the first by container and name. Titles whose leftover copy is still on disk change nothing the directory hash sees, so only this bump moves them. |
| 10 | A logo gets no blurhash: a movie's `urls.logoBlurhash` is no longer published. |
| 11 | A credits sidecar value published on every movie, show and episode (`credits`: url + hash, absent, or an error). |
| 12 | `.avi` sources are addressable and JIT-eligible (§9): they gain `jitKey`/`jitUrl` and lose `container-unsupported`. Nothing on disk changes. Deploy after the transcoder that serves them. |

It exists because the scanner's change-guard only fires when a title's `directory_hash` moves,
i.e. when the library changed **on disk**. A payload-shape change — a new field, or the JIT
toggle flipping — changes nothing on disk, so without the signature the scanner would compute
the new payload and then decline to store it. The bug looks like "works on my machine": a fresh
development database has no converged rows to skip.

Comparing the signature turns a version bump into **exactly one** library-wide convergence
pass, which then settles. It is also the only convergence driver for TV, which has no
equivalent of the movie scanner's `needsInfoRegeneration` check.

Bumping `MEDIA_PAYLOAD_VERSION`, or flipping `JIT_ELIGIBILITY_ENABLED`, therefore costs one
full re-scan and one full frontend resync. Schedule off-peak. Rollback is the same operation in
reverse.

The convergence pass is greppable: `media pivot: reprocessing <title> for payload signature
<old> -> <new>`. It must appear **once** per release, not on every scheduled tick — if it
recurs, something is rewriting a hashed input on every pass.

---

## 12. Change process

Any change to `sources[]`, to `mediaIdentity` semantics, or to the transcoder's route shape
requires a coordinated update to **both**
`nextjs-stream/docs/jit-transcoder/backend-jit-url-emission.md` and
`nextjs-stream/src/utils/videoIdentity.js`. The frontend parses these structures to key watch
history; an uncoordinated change orphans user progress.
