# Movie library: plan

Spec: `docs/superpowers/specs/2026-12-24-movie-library-design.md`

1. **`src/bucket.js`**: S3 client, key names, filename validation, listing. Shared by the server and converter.
2. **`src/server.js`**: replace Postgres with auth, movie, upload and stream routes. Tests in `test/server.test.js` cover login, roles, every route refusing without a cookie, filename validation and playlist signing.
3. **`src/convert.js`**: level choice, ffmpeg arguments, download, convert, upload. Test in `test/convert.test.js` covers level choice.
4. **`public/`**: `index.html`, `css/app.css`, `js/app.js`.
5. **README and `package.json`**.
6. **End to end against the real bucket** in a headless browser: upload MP4 and MKV, convert, play, switch quality, seek, download, delete. Remove all test files.
