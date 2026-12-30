## Environment Variables

- TMDB_API_KEY=<your_tmdb_api_key>
- FILE_SERVER_NODE_URL=<your_file_server_url>
- FRONT_END_1=<your_frontend_url>
- WEBHOOK_ID_1=<your_webhook_id>
- MONGODB_URI=<mongodb_uri>
- TZ=America/New_York
# Node.js
- BASE_PATH=<your_base_path>
- DEBUG=TRUE  # Set this to TRUE to enable debugging logs, or omit it/set to false to disable logging

### Alert intake

- ALERT_INTAKE_KEYS=signoz:<key>,uptime-kuma:<key>  # Let other apps send alerts here, relayed as Discord DMs. One key per sender, 32+ of A-Z a-z 0-9 . _ - (unset: off)
- ALERT_INTAKE_BURST=10, ALERT_INTAKE_SOURCE_PER_HOUR=20  # Optional per-sender rate cap, in Discord messages

Alertmanager, SigNoz, Grafana, Gotify and ntfy senders (Sonarr, Radarr, Uptime Kuma, Proxmox, Healthchecks, Watchtower, curl, systemd) work as they are. Setup per tool: [node/integrations/alert-intake/README.md](node/integrations/alert-intake/README.md).

### MongoDB durability & backups

Almost all of this backend's state is derived and rebuildable (SQLite mirrors the filesystem; caches regenerate). Exactly two MongoDB areas are **non-derivable** and must be covered by an external backup/snapshot policy:

- the **auth database** (`MONGODB_AUTH_DB`, default `Users`) — real user identities and sessions, written by the Next.js frontend and only read here;
- the **`app_config` database** — admin-customized settings (`autoSync`, `autoCaptions`, …).

`app_config.settings` documents **self-heal to hardcoded defaults** when missing: convenient on first boot, dangerous afterward — a wipe or a restore from a stale backup silently reverts deliberate admin customization with no error. As a revert-detection audit trail, the backend logs a warn-level `app_config.settings audit: seeded default document …` line every time it seeds a default; seeing that line on an established deployment means stored settings were lost. Deliberate setting *changes* are written by the frontend, so a full change-audit would live there — this backend can only witness the loss/reseed signature.

### AVIF Configuration (for low-resource servers)

- ENABLE_AVIF_CONVERSION=false  # Disable AVIF conversion to prevent server stalls on low-resource servers
- AVIF_CONCURRENCY=1  # Limit concurrent AVIF conversions (default: 1, recommended for most servers)

**Note for low-resource servers:** Set `ENABLE_AVIF_CONVERSION=false` to disable resource-intensive AVIF conversion. The system will automatically fall back to optimized PNG sprite sheets, which provide excellent quality with significantly lower CPU and memory usage. But higher frontend/browser memory requirements for spritesheets.

### Video Clip Configuration

- VIDEO_CLIP_CONCURRENCY=2  # How many `/videoClip` preview clips are encoded at once (default: one per eight logical CPUs, between 2 and 4)
- VIDEO_CLIP_CACHE_MAX_GB=10  # How large the cache of clips may grow before clips are removed from it, in gigabytes (default: 10)
- VIDEO_CLIP_AV1_ENCODER=gpu  # Make AV1 clips (`?codec=av1`) on an Intel GPU through Quick Sync instead of in software (default: software)
- PREFERRED_AUDIO_LANGUAGE=en  # The language your viewers want to hear in a preview clip, as a language code (en, de, ja, ...). Unset: no preference, the file's first audio track

Requests beyond the limit wait their turn, and a waiting clip is dropped if the viewer who asked for it has gone. Lower it on a server where clip encodes compete with the scanner; raise it on one with cores to spare.

An encoded clip is kept until nobody has played it for 30 days. An original-quality copy, which is much larger, and an episode preview (`/videoClip/.../clip.mp4`), which is quick to make again, are kept for two days. Past `VIDEO_CLIP_CACHE_MAX_GB` those two go first, then the encoded clips, and in each case the ones played longest ago before the others. The size is checked every 10 minutes and a clip played in the last 10 minutes is never removed, so leave some room on the disk above the limit.

A file with several audio tracks (a film with its original and a dub) has them in whatever order its release put them. With `PREFERRED_AUDIO_LANGUAGE` set, a clip carries the track tagged with that language when the file has one, passing over commentary and audio-description tracks; otherwise, and always when it is unset, it carries the first track. Nothing is assumed about the language until you set it. Changing it makes new clips for the titles it affects and leaves the rest of the cache alone.

The GPU is opt-in because it is shared with whatever else encodes on it. A single request can also ask for it with `&encoder=gpu`. A server without a usable Intel AV1 encoder makes the clip in software either way.

### Poster Collage

- POSTER_COLLAGE_ENABLED=false  # Stop rebuilding `poster_collage.jpg` (default: on)

`poster_collage.jpg`, at the root of `BASE_PATH`, is the site's background and share image. The processor rebuilds it when it starts and every 30 minutes (at :12 and :42), from every movie's `poster.jpg` and every show's `show_poster.jpg`. With `POSTER_COLLAGE_ENABLED=false` (or `0`, `off`, `no`) it stops: the existing file is left exactly as it is, never deleted or rewritten. Use it to freeze a collage whose contents have been verified, or to skip the job on a server that does not need it.

When `BASE_PATH` has a library `credits.json` that credits the collage (an asset with `"path": "poster_collage.jpg"` and its `derivedFrom` inputs), the collage is made of exactly the inputs it names, in the order the posters are found on disk, so a title added to the library never slips into a collage its credits do not cover. If that file cannot be read, has no collage asset, names no inputs, or names one that is missing or outside the library, the collage is not rebuilt, the existing one is kept, and the reason is logged. Without a library `credits.json`, every poster is used, as before. The credits format is the frontend's `CREDITS_SIDECAR.md` ("Library scope").

### Multi-Frontend Support

For setups with multiple frontends, you can use numbered environment variables:

```
FRONT_END_1=https://subdomain.your-domain.com
WEBHOOK_ID_1=321f131x45912w4d9b8c1q1bbd76c9k
FRONT_END_2=http://localhost:3232
WEBHOOK_ID_2=o4jsi82ksjLowQ910PXosEas5S0eopqS
```

See [.env.example](.env.example) for a complete configuration example.

## Development Setup

### Local Development (Windows)

If you're developing locally on Windows, you'll need to install Python dependencies including the `blurhash-python` package which requires compilation:

1. **Install Microsoft C++ Build Tools**:
   - Download "Build Tools for Visual Studio 2022" from https://visualstudio.microsoft.com/visual-cpp-build-tools/
   - Select: **C++ build tools** workload, **Windows 11 SDK**, and **MSVC v143 build tools**

2. **Install Python dependencies**:
   - Open **"x64 Native Tools Command Prompt for VS 2022"**
   - Navigate to your project directory and run:
   ```cmd
   set INCLUDE=C:\Program Files (x86)\Windows Kits\10\Include\10.0.26100.0\ucrt;C:\Program Files (x86)\Windows Kits\10\Include\10.0.26100.0\shared;C:\Program Files (x86)\Windows Kits\10\Include\10.0.26100.0\um;%INCLUDE%
   set LIB=C:\Program Files (x86)\Windows Kits\10\Lib\10.0.26100.0\ucrt\x64;C:\Program Files (x86)\Windows Kits\10\Lib\10.0.26100.0\um\x64;%LIB%
   set PATH=C:\Program Files (x86)\Windows Kits\10\bin\10.0.26100.0\x64;%PATH%
   pip install -r requirements.txt
   ```

**Note**: Docker users don't need this setup - all dependencies are handled automatically in the container.

## Features

- **Media Processing**: Generate sprite sheets, extract frames, and handle video transcoding
- **Metadata Management**: Extract and manage detailed metadata about media files
- **System Status Monitoring**: Track resource usage and notify frontends about system load issues
- **Webhook Authentication**: Secure communication between backend and frontends

### System Status Monitoring

This server includes a system status monitoring module that:
- Tracks CPU, memory, and disk usage
- Classifies system health (normal, elevated, heavy, critical)
- Sends push notifications when system load is high
- Provides a REST API for checking system status

For details, see [System Status Documentation](docs/SYSTEM_STATUS.md).

### Example build command:

# Windows:
```
Get-Content .env.local | ForEach-Object { if ($_ -notmatch '^#' -and $_ -match '=') { $name, $value = $_ -split '=', 2; Set-Item -Path "Env:$name" -Value ($value.Trim()) } } ; docker build --build-arg DEBUG=${env:DEBUG} --build-arg TMDB_API_KEY=${env:TMDB_API_KEY} --build-arg FILE_SERVER_NODE_URL=${env:FILE_SERVER_NODE_URL} --build-arg FRONT_END_1=${env:FRONT_END_1} --build-arg WEBHOOK_ID_1=${env:WEBHOOK_ID_1} --build-arg MONGODB_URI=${env:MONGODB_URI} --build-arg TZ=${env:TZ} --build-arg BASE_PATH=${env:BASE_PATH} -t membersolo/nextjs-stream-media-processor:2024.11.12 -t membersolo/nextjs-stream-media-processor:latest . ; docker push membersolo/nextjs-stream-media-processor:2024.11.12 ; docker push membersolo/nextjs-stream-media-processor:latest
```

# Linux:
```
export $(grep -v '^#' .env.local | xargs) && \
docker build \
  --build-arg DEBUG="$DEBUG" \
  --build-arg TMDB_API_KEY="$TMDB_API_KEY" \
  --build-arg FILE_SERVER_NODE_URL="$FILE_SERVER_NODE_URL" \
  --build-arg FRONT_END_1="$FRONT_END_1" \
  --build-arg WEBHOOK_ID_1="$WEBHOOK_ID_1" \
  --build-arg MONGODB_URI="$MONGODB_URI" \
  --build-arg TZ="$TZ" \
  --build-arg BASE_PATH="$BASE_PATH" \
  -t membersolo/nextjs-stream-media-processor:2024.11.12 \
  -t membersolo/nextjs-stream-media-processor:latest . && \
docker push membersolo/nextjs-stream-media-processor:2024.11.12 && \
docker push membersolo/nextjs-stream-media-processor:latest
```
