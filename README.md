# watcher

A private movie library. Upload from any browser, stream at 1080p, 720p or 480p, and download the original. The files live in a Railway storage bucket and travel directly between the browser and the bucket.

## Settings

Set these on the Railway service, and in a `.env` file in the project root for running locally:

```
BUCKET_ENDPOINT=
BUCKET_NAME=
BUCKET_ACCESS_KEY_ID=
BUCKET_SECRET_ACCESS_KEY=
APP_PASSWORD=      # watch, download and upload
ADMIN_PASSWORD=    # the same, plus delete
TMDB_TOKEN=        # optional, gets movie posters
```

`PORT` is set by Railway and defaults to 80 locally. Changing either password signs everyone out.

## Bucket

Browsers can only upload to the bucket once it has this rule. The current bucket already has it. For a new one, save this as `cors.json`:

```json
{"CORSRules": [{"AllowedOrigins": ["*"], "AllowedMethods": ["GET", "PUT"], "AllowedHeaders": ["*"], "ExposeHeaders": ["ETag"], "MaxAgeSeconds": 3600}]}
```

Then run it with the bucket's keys: `aws s3api put-bucket-cors --bucket NAME --endpoint-url ENDPOINT --cors-configuration file://cors.json`. Any site is allowed because the signed links are what protect the files.

## Deploying on Railway

One service runs everything. Connect it to this repo, add the six settings above and give it a public address. Railway installs ffmpeg because of `railpack.json`.

On Railway the server also starts the converter, as a separate low-priority process. Keep the service at one replica, because two would convert the same movie twice.

Converting starts while a movie is still uploading. The browser sends the original in chunks straight to the bucket and tells the server about each one, and the converter reads them in order to make 1080p, 720p and 480p. After the last chunk the bucket joins them into the original file. MP4s with their index at the end can only be converted once they're complete. If the service restarts partway through a movie, that conversion starts again.

Up to three movies convert at once. Each needs about 600 MB of memory, and temporary disk space of about 4 GB per hour of film, plus the original's size if it wasn't converted during its upload. That is more than Railway's trial allows.

It also saves a frame of the movie as its picture on the home screen. Until a movie is converted, the site plays the original if the browser can. Only the first audio track is kept in the streaming copies, and HDR colors aren't corrected.

## Running locally

```
npm install
npm start
npm test
```

Locally the website doesn't start the converter. Run it yourself with `npm run convert` if you need it.

The converter needs a current ffmpeg. Set `FFMPEG_PATH` in `.env` if an older copy comes first on your `PATH`: old versions write streams that don't start properly. A local converter works on the same bucket as the one on Railway, so don't run both.

## Posters

With `TMDB_TOKEN` set on Railway, the website looks up each movie's name on TMDB and saves its poster. Get the token for free at themoviedb.org under Settings, API, "API Read Access Token". Add the year to a movie's name, like `Heat (1995)`, if it could match several movies. Without a poster, the card shows a frame from the movie.

This product uses the TMDB API but is not endorsed or certified by TMDB.

## Where things are kept

```
originals/NAME                  the uploaded file
chunks/UPLOAD_ID/               chunks of an upload in progress, deleted once it's joined
converting.json                 how far each conversion is, so a copy running elsewhere can show it
details/NAME/info.json          the title and categories
details/NAME/cover.jpg          the official poster, if TMDB has one
details/NAME/subtitles.vtt      subtitles, if any were added
streams/NAME/                   streaming copies and poster.jpg, made by the converter
```

Continue Watching is kept in each browser, not in the bucket, because everyone shares one login.

## Layout

- `src/server.js`: login, movie list, signed links, upload control, delete and stream playlists.
- `src/bucket.js`: the bucket connection and file names, shared with the converter.
- `src/convert.js`: the converter.
- `public/`: the page (`index.html`, `css/app.css`, `js/app.js`). The rest came with the starter template and isn't used.
- `test/`: run with `npm test`.
