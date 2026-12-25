// Import stuff
require("dotenv").config();
const os = require("os");
const http = require("http");
const path = require("path");
const crypto = require("crypto");
const {fork} = require("child_process");
const express = require("express");
const {getSignedUrl} = require("@aws-sdk/s3-request-presigner");
const {GetObjectCommand, DeleteObjectCommand, PutObjectCommand, UploadPartCopyCommand, CreateMultipartUploadCommand,
    CompleteMultipartUploadCommand, AbortMultipartUploadCommand, ListMultipartUploadsCommand} = require("@aws-sdk/client-s3");

// Check env vars
const missingEnvVars = ["BUCKET_ENDPOINT", "BUCKET_NAME", "BUCKET_ACCESS_KEY_ID", "BUCKET_SECRET_ACCESS_KEY", "APP_PASSWORD", "ADMIN_PASSWORD"].filter(name => !process.env[name]);
if (missingEnvVars.length > 0)
{
    throw new Error("Missing Environment Variable: " + missingEnvVars.join(", "));
}
const {s3, Bucket, typeOf, validName, originalKey, streamPrefix, masterKey, posterKey, detailsPrefix, infoKey, coverKey, subtitlesKey, uploadPrefix, uploadKey, chunkKey, isMissing, exists, readText, listObjects, listMovies} = require("./bucket");
const {fetchCover} = require("./cover");

const MB = 1024 * 1024;
const LINK_SECONDS = 12 * 60 * 60;
const LOGIN_MS = 30 * 24 * 60 * 60 * 1000;

// App stuff
const app = express();
app.set("trust proxy", 1);
app.use(express.json({limit: "2mb"}));
app.use(express.static(path.join(__dirname, "../public")));
app.get("/js/hls.js", (req, res) => res.sendFile(require.resolve("hls.js/dist/hls.min.js")));

// Express 4 doesn't catch errors from async routes
const route = handler => (req, res, next) => handler(req, res, next).catch(next);

// Login (changing either password signs everyone out)
const hash = text => crypto.createHash("sha256").update(text).digest();
const cookieKey = hash(JSON.stringify([process.env.APP_PASSWORD, process.env.ADMIN_PASSWORD, process.env.BUCKET_SECRET_ACCESS_KEY]));
const sign = text => crypto.createHmac("sha256", cookieKey).update(text).digest("hex");
const same = (a, b) => crypto.timingSafeEqual(hash(a), hash(b));

const roleOf = req =>
{
    const cookie = /(?:^|;\s*)session=(\w+)\.(\d+)\.(\w+)/.exec(req.headers.cookie || "");
    if (!cookie || !same(cookie[3], sign(cookie[1] + "." + cookie[2])) || Number(cookie[2]) < Date.now()) return null;
    return cookie[1];
};

// shortcut: wrong attempts are counted in memory, move them to a shared store if this ever runs as more than one instance
const wrongAttempts = new Map();
setInterval(() => wrongAttempts.clear(), 15 * 60 * 1000).unref();

app.post("/api/login", (req, res) =>
{
    const wrong = wrongAttempts.get(req.ip) || 0;
    if (wrong >= 10) return res.status(429).json({error: "Too many attempts. Try again in 15 minutes."});

    const password = String(req.body.password || "");
    const role = same(password, process.env.ADMIN_PASSWORD) ? "admin" : same(password, process.env.APP_PASSWORD) ? "viewer" : null;
    if (!role)
    {
        wrongAttempts.set(req.ip, wrong + 1);
        return res.status(401).json({error: "Wrong password."});
    }

    const value = role + "." + (Date.now() + LOGIN_MS);
    res.cookie("session", value + "." + sign(value), {httpOnly: true, secure: req.secure, sameSite: "lax", maxAge: LOGIN_MS});
    res.status(204).end();
});

// Everything below needs a login
app.use(["/api", "/stream"], (req, res, next) =>
{
    req.role = roleOf(req);
    if (!req.role) return res.status(401).json({error: "Please sign in."});
    res.set("Cache-Control", "no-store");
    next();
});

// Every route that names a movie takes it from the same places
const checkName = (req, res, next) =>
{
    req.movie = req.params.name || req.query.name || req.body.name;
    if (!validName(req.movie)) return res.status(400).json({error: "Use an MP4, M4V, MOV, WebM or MKV file with a simple name."});
    next();
};

// Movies
app.get("/api/movies", route(async (req, res) =>
{
    // The page shows whether the bucket is reachable, so this failure needs its own status
    const movies = await listMovies().catch(err => console.log("Bucket: " + err.message));
    if (!movies) return res.status(502).json({error: "Can't reach the bucket."});
    const jobs = converts ? converting : await savedJobs();
    res.json({admin: req.role === "admin", movies, converting: Object.fromEntries(movies.filter(movie => !movie.ready).map(movie =>
        [movie.name, converts && !converter ? {failed: "The converter stopped. It starts again within a minute"} : jobs[movie.uploadId || movie.name] || null]))});
}));

app.get("/api/movies/link", checkName, route(async (req, res) =>
{
    const command = {Bucket, Key: originalKey(req.movie)};
    if (req.query.download)
    {
        const encoded = encodeURIComponent(req.movie).replace(/['()*]/g, char => "%" + char.charCodeAt(0).toString(16).toUpperCase());
        command.ResponseContentDisposition = "attachment; filename*=UTF-8''" + encoded;
    }
    res.json({url: await getSignedUrl(s3, new GetObjectCommand(command), {expiresIn: LINK_SECONDS})});
}));

// The redirect is cached so a card keeps the same picture address, and the browser its copy of the picture
app.get("/api/movies/poster", checkName, route(async (req, res) =>
{
    const url = await getSignedUrl(s3, new GetObjectCommand({Bucket, Key: (req.query.cover ? coverKey : posterKey)(req.movie)}), {expiresIn: LINK_SECONDS});
    res.set("Cache-Control", "private, max-age=3600").redirect(url);
}));

app.get("/api/movies/subtitles", checkName, route(async (req, res) =>
{
    res.type("text/vtt").send(await readText(subtitlesKey(req.movie)));
}));

app.delete("/api/movies", checkName, route(async (req, res) =>
{
    if (req.role !== "admin") return res.status(403).json({error: "Only the admin can delete movies."});

    // The original goes last, so a failure partway leaves the movie listed and the delete can be repeated
    const extras = (await Promise.all([streamPrefix(req.movie), detailsPrefix(req.movie)].map(listObjects))).flat();
    for (const Key of [...extras.map(object => object.Key), originalKey(req.movie)]) await s3.send(new DeleteObjectCommand({Bucket, Key}));
    res.status(204).end();
}));

// Browsers only show WebVTT subtitles, and SRT differs in its header and decimal commas
const toVtt = (text) =>
{
    const clean = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").trim();
    if (!/\d\d:\d\d[.,]\d{3} --> /.test(clean)) return null;
    return clean.startsWith("WEBVTT") ? clean : "WEBVTT\n\n" + clean.replace(/(\d\d:\d\d),(\d{3})/g, "$1.$2");
};

const isText = (value, max) => typeof value === "string" && value.trim() === value && value.length > 0 && value.length <= max;

const areTags = tags => Array.isArray(tags) && tags.length <= 10 && tags.every(tag => isText(tag, 30));
const BAD_TAGS = "Use up to 10 categories of up to 30 characters.";

app.put("/api/movies/tags", checkName, route(async (req, res) =>
{
    if (!areTags(req.body.tags)) return res.status(400).json({error: BAD_TAGS});
    if (!await exists(originalKey(req.movie))) return res.status(404).json({error: "This movie doesn't exist anymore."});

    // Only a missing file counts as empty. After any other failure, saving would lose the title
    const text = await readText(infoKey(req.movie)).catch(err =>
    {
        if (isMissing(err)) return "{}";
        throw err;
    });
    const info = {...JSON.parse(text), tags: [...new Set(req.body.tags)]};
    await s3.send(new PutObjectCommand({Bucket, Key: infoKey(req.movie), Body: JSON.stringify(info), ContentType: "application/json"}));
    res.status(204).end();
}));

// Sent when an upload starts, so mistakes show before gigabytes are sent, and again when it finishes, which is when it's saved
const checkDetails = (req, res, next) =>
{
    const {title, tags, subtitles} = req.body;
    if (!isText(title, 200)) return res.status(400).json({error: "Enter a name of up to 200 characters."});
    if (!areTags(tags)) return res.status(400).json({error: BAD_TAGS});
    req.info = {title, tags: [...new Set(tags)]};
    req.vtt = subtitles ? toVtt(String(subtitles)) : "";
    if (req.vtt === null) return res.status(400).json({error: "The subtitles need to be an SRT or VTT file."});
    next();
};

// Uploads. The browser sends the chunks straight to the bucket and reports each one, so converting can start before the last one is in
const alreadyExists = res => res.status(409).json({error: "A movie with this name already exists."});

const checkUpload = (req, res, next) =>
{
    if (!/^[\da-f-]{36}$/.test(req.body.uploadId)) return res.status(400).json({error: "Bad upload."});
    next();
};

const checkPart = (req, res, next) =>
{
    const number = req.body.partNumber;
    if (!Number.isInteger(number) || number < 1 || number > 10000) return res.status(400).json({error: "Bad part number."});
    next();
};

// Joining and deleting a big movie's chunks one by one would take minutes
const tenAtATime = async (list, work) =>
{
    const results = [];
    for (let i = 0; i < list.length; i += 10) results.push(...await Promise.all(list.slice(i, i + 10).map(work)));
    return results;
};

const deleteUpload = async (uploadId) =>
{
    await tenAtATime(await listObjects(uploadPrefix(uploadId)), ({Key}) => s3.send(new DeleteObjectCommand({Bucket, Key})));
};

app.post("/api/uploads", checkName, checkDetails, route(async (req, res) =>
{
    const size = req.body.size;
    if (!Number.isSafeInteger(size) || size <= 0) return res.status(400).json({error: "This file is empty."});
    if (await exists(originalKey(req.movie))) return alreadyExists(res);

    // S3 allows at most 10000 parts in the joined file
    const uploadId = crypto.randomUUID();
    const partSize = Math.max(16 * MB, Math.ceil(size / 10000));
    const upload = {name: req.movie, size, partSize, info: {...req.info, uploadId}, vtt: req.vtt};
    await s3.send(new PutObjectCommand({Bucket, Key: uploadKey(uploadId), Body: JSON.stringify(upload), ContentType: "application/json"}));
    tellConverter("movie");
    res.json({uploadId, partSize});
}));

app.post("/api/uploads/part", checkUpload, checkPart, route(async (req, res) =>
{
    const Key = chunkKey(req.body.uploadId, req.body.partNumber);
    res.json({url: await getSignedUrl(s3, new PutObjectCommand({Bucket, Key}), {expiresIn: 60 * 60})});
}));

app.post("/api/uploads/chunk", checkUpload, checkPart, (req, res) =>
{
    tellConverter("chunk");
    res.status(204).end();
});

app.post("/api/uploads/complete", checkUpload, route(async (req, res) =>
{
    const {uploadId} = req.body;
    const {name, size, partSize, info, vtt} = JSON.parse(await readText(uploadKey(uploadId)));

    // Someone else may have finished the same name while this one was uploading
    const Key = originalKey(name);
    if (await exists(Key))
    {
        await deleteUpload(uploadId);
        return alreadyExists(res);
    }

    const sizes = new Map((await listObjects(uploadPrefix(uploadId))).map(object => [object.Key, object.Size]));
    const chunks = Array.from({length: Math.ceil(size / partSize)}, (_, index) => ({key: chunkKey(uploadId, index + 1), PartNumber: index + 1, size: Math.min(partSize, size - index * partSize)}));
    if (!chunks.every(chunk => sizes.get(chunk.key) === chunk.size)) return res.status(400).json({error: "Part of the movie didn't arrive. Upload it again."});

    // Saved first so the movie never appears in the list without its details
    if (vtt) await s3.send(new PutObjectCommand({Bucket, Key: subtitlesKey(name), Body: vtt, ContentType: "text/vtt"}));
    await s3.send(new PutObjectCommand({Bucket, Key: infoKey(name), Body: JSON.stringify(info), ContentType: "application/json"}));

    // The bucket joins the chunks itself, so the movie doesn't pass through here
    const {UploadId} = await s3.send(new CreateMultipartUploadCommand({Bucket, Key, ContentType: typeOf(name)}));
    const Parts = await tenAtATime(chunks, async ({key, PartNumber}) =>
    {
        const {CopyPartResult} = await s3.send(new UploadPartCopyCommand({Bucket, Key, UploadId, PartNumber, CopySource: Bucket + "/" + key}));
        return {PartNumber, ETag: CopyPartResult.ETag};
    });
    await s3.send(new CompleteMultipartUploadCommand({Bucket, Key, UploadId, MultipartUpload: {Parts}}));
    tellConverter("movie");
    res.status(204).end();
    saveCovers();

    // The movie is safe by now, and whatever this leaves behind is cleared at the next start
    deleteUpload(uploadId).catch(err => console.log("Could not delete chunks: " + err.message));
}));

app.post("/api/uploads/abort", checkUpload, route(async (req, res) =>
{
    await deleteUpload(req.body.uploadId);
    tellConverter("chunk");
    res.status(204).end();
}));

// Streaming (only the small text playlists come from here, the video itself comes from the bucket)
const signPlaylist = (playlist, urls) => playlist.replace(/^(\w+\.m4s)$|(?<=URI=")(\w+\.m4s)(?=")/gm, file => urls[file]);

app.get("/stream/:name/:playlist(master|1080p|720p|480p).m3u8", checkName, route(async (req, res) =>
{
    const level = req.params.playlist;
    const Key = level === "master" ? masterKey(req.movie) : streamPrefix(req.movie) + level + ".m3u8";
    const playlist = await readText(Key);
    const file = level + ".m4s";
    const url = await getSignedUrl(s3, new GetObjectCommand({Bucket, Key: streamPrefix(req.movie) + file}), {expiresIn: LINK_SECONDS});
    res.type("application/vnd.apple.mpegurl").send(signPlaylist(playlist, {[file]: url}));
}));

// Only on Railway: a second converter on a laptop would work on the same bucket and mix up the files
const converts = Object.keys(process.env).some(name => name.startsWith("RAILWAY_"));

// The converter also looks by itself now and then, so a message lost while it restarts only costs time
let converter = null;
let converting = {};
const tellConverter = message => converter?.connected && converter.send(message);

// Saved in the bucket so a copy of the website that doesn't convert can show the progress too
const PROGRESS_KEY = "converting.json";
let savedText;
const saveJobs = async () =>
{
    // Written again while something converts, even if unchanged, because its age shows that the converter still runs
    const Body = JSON.stringify(converting);
    if (Body === savedText && Object.values(converting).every(job => job.failed)) return;
    await s3.send(new PutObjectCommand({Bucket, Key: PROGRESS_KEY, Body, ContentType: "application/json"}));
    savedText = Body;
};

// Progress that stopped being saved means the converter stopped, but a failure stays true
const currentJobs = (jobs, savedAt) => Date.now() - savedAt < 60 * 1000 ? jobs : Object.fromEntries(Object.entries(jobs).filter(([, job]) => job.failed));

const savedJobs = async () =>
{
    try
    {
        const {Body, LastModified} = await s3.send(new GetObjectCommand({Bucket, Key: PROGRESS_KEY}));
        return currentJobs(JSON.parse(await Body.transformToString()), LastModified);
    }
    catch (err)
    {
        // The movies matter more than their progress
        if (!isMissing(err)) console.log("Could not read the progress: " + err.message);
        return {};
    }
};

// Not found (anything no route above matched)
app.use((req, res) =>
{
    res.status(404).end("Not found.");
});

// Errors thrown in a route (express would send the stack trace to the browser)
app.use((errorInRoute, req, res, next) =>
{
    console.log(errorInRoute.message);

    // Bad json from the browser is their fault (express marks it 400), anything else is a bug here
    res.status(errorInRoute instanceof SyntaxError || errorInRoute.status == 400 ? 400 : isMissing(errorInRoute) ? 404 : 500).end();
});

// Exported for tests
module.exports = {app, signPlaylist, toVtt, currentJobs};

// Abandoned uploads still cost storage. Joins that never finished aren't listed as files
// shortcut: clears at most 1000 unfinished joins per start, add paging if that many ever pile up
const clearOldUploads = async () =>
{
    const isOld = date => Date.now() - date > 48 * 60 * 60 * 1000;
    const {Uploads = []} = await s3.send(new ListMultipartUploadsCommand({Bucket}));
    for (const {Key, UploadId, Initiated} of Uploads)
    {
        if (isOld(Initiated)) await s3.send(new AbortMultipartUploadCommand({Bucket, Key, UploadId}));
    }

    const newest = new Map();
    for (const {Key, LastModified} of await listObjects("chunks/"))
    {
        const uploadId = Key.split("/")[1];
        newest.set(uploadId, Math.max(newest.get(uploadId) || 0, LastModified));
    }
    for (const [uploadId, date] of newest) if (isOld(date)) await deleteUpload(uploadId);
};

// Official posters for movies that don't have one yet. A movie TMDB doesn't know is tried again after a restart
const noCover = new Set();
const saveCovers = async () =>
{
    if (!process.env.TMDB_TOKEN) return;
    try
    {
        for (const {name, uploadId, title, cover} of await listMovies())
        {
            const id = uploadId || name;
            if (cover || noCover.has(id)) continue;
            const Body = await fetchCover(title);
            if (Body) await s3.send(new PutObjectCommand({Bucket, Key: coverKey(name), Body, ContentType: "image/jpeg"}));
            else noCover.add(id);
        }
    }
    catch (err)
    {
        console.log("Could not get posters: " + err.message);
    }
};

// Its own process at the lowest priority, so converting can't slow down or crash the website
const startConverter = () =>
{
    converter = fork(path.join(__dirname, "convert.js"));
    converter.on("spawn", () => os.setPriority(converter.pid, os.constants.priority.PRIORITY_LOW));
    converter.on("error", err => console.log("Converter: " + err.message));
    converter.on("message", jobs => converting = jobs);
    converter.on("exit", () =>
    {
        converter = null;
        converting = {};
        console.log("Converter stopped, starting it again in a minute");
        setTimeout(startConverter, 60 * 1000);
    });
};

// Start server (only when run with node, not when a test requires this file)
if (require.main === module)
{
    const port = process.env.PORT || 80;
    http.createServer(app).listen(port);
    console.log("Server started " + port + "!");
    clearOldUploads().catch(err => console.log("Could not clear old uploads: " + err.message));

    if (converts)
    {
        startConverter();
        saveCovers();
        setInterval(() => saveJobs().catch(err => console.log("Could not save the progress: " + err.message)), 5000);
    }
}
