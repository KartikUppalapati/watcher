# Movie library: design

## Intent
A private website, hosted on Railway, for uploading, streaming and downloading movies the owner already has. Files live in a Railway storage bucket. Other people use it too, on any device. The collection is mostly MP4 with some MKV.

## Goals
- Upload multi-GB files from any browser with progress, surviving a brief network drop.
- Play in the browser at 1080p, 720p or 480p, switching automatically or by choice.
- Download the original file.
- Nobody without the password can see or fetch anything. Only the owner can delete.

## Non-goals
Separate accounts, watch history shared between devices, editing a movie's details after upload, choosing an audio track, HDR color conversion, resuming an upload after the tab is closed.

## Must not happen
- Movie bytes passing through the server (paid egress, request time limits).
- Bucket keys reaching the browser or git.
- An upload silently replacing an existing movie.

## Approaches
Moving files:
- **Direct to bucket (picked by the owner):** the server checks the login and signs temporary links. Streaming is free.
- **Relay through the server:** about $0.05/GB and each request limited to 5 minutes.

Converting:
- **On Railway, started by the web server (picked by the owner):** starts after every upload without anyone's computer. Costs processor time plus transfer to the bucket.
- **On the owner's Mac:** used at first because it was free. Dropped because movies waited until the Mac was on.
- **By hand before uploading:** rejected, because people on phones and other computers couldn't add movies.

## Tested against the real bucket and Mac, 2026-12-24
- Browser uploads need a CORS rule on the bucket (applied, see README). Range requests work, signed links can force a filename, unsigned reads get 403.
- ffmpeg 9.1 makes all three levels about 6 times faster than playback (generated 1080p clip). The 2020 build in `/usr/local/bin` writes a broken first segment, so it must not be used.

## Design
**Bucket layout:** the bucket is the only store. There is no database.

    originals/Heat.mkv
    streams/Heat.mkv/master.m3u8     uploaded last, so its presence means ready
    streams/Heat.mkv/720p.m3u8
    streams/Heat.mkv/720p.m4s        one file per level, read in 6-second ranges

**Server** (`src/server.js`): login, movie list, signed links, chunked upload control, delete, and the stream playlists. Playlists are small text files, sent by the server with the media filename replaced by a signed link. Links last 12 hours so a paused film keeps working. Unfinished uploads older than 48 hours are cleared at start.

**Login:** one password box. `APP_PASSWORD` gives access, `ADMIN_PASSWORD` also allows deleting. Signed HttpOnly cookie for 30 days. 10 wrong attempts per address per 15 minutes.

**Uploads:** each 16 MB chunk is its own object, `chunks/UPLOAD_ID/NUMBER`, because the parts of a normal multipart upload can't be read until it's complete. The browser reports each chunk to the server, which wakes the converter. On completion the server checks every chunk's size and has the bucket join them with server-side copies.

**Converter** (`src/convert.js`): started by the server on Railway. Feeds the chunks in order into one ffmpeg run that makes all levels from the original, never enlarging. Chunks already joined are read from the original instead. If converting during the upload isn't possible or fails, the complete movie is converted afterwards. A complete movie ffmpeg can't read is skipped until restart. Network failures are retried.

**Browser** (`public/`): light mode only, a minimal iOS take on the Netflix home screen.
- Top bar with bucket status, search and Upload.
- Rows of small cards: Continue watching always first, then Recently added once there are more than 10 movies, then one per category.
- A movie without streaming copies shows its state on the card: percentage and time left, or why it failed.
- Upload pop-up: movie file, name, categories (one scrolling line), optional SRT or VTT subtitles.
- Continue Watching shows the time each movie was left at and resumes there. It is kept per browser. A movie leaves the row after 95%.
- Player with a quality control and subtitles. An unconverted movie plays its original if the browser can, otherwise the player says so and offers the download.

Categories can be changed later from the movie's pop-up, by anyone signed in.

**Details:** `details/NAME/info.json` holds the title and categories, `details/NAME/subtitles.vtt` the subtitles. Both are saved just before the upload completes. The converter adds `streams/NAME/poster.jpg`.
