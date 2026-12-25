// Started by the server on Railway: finds movies in the bucket that have no streaming copies yet and makes them
const fs = require("fs");
const os = require("os");
const path = require("path");
const {promisify} = require("util");
const {pipeline} = require("stream/promises");
const {Readable} = require("stream");
const {EventEmitter} = require("events");
const run = promisify(require("child_process").execFile);
const {Upload} = require("@aws-sdk/lib-storage");
const {GetObjectCommand} = require("@aws-sdk/client-s3");
const {s3, Bucket, originalKey, streamPrefix, infoKey, uploadKey, chunkKey, isMissing, exists, readText, listObjects, listMovies} = require("./bucket");

// A path copied from another computer would otherwise stop every conversion
const FFMPEG = fs.existsSync(process.env.FFMPEG_PATH || "") ? process.env.FFMPEG_PATH : "ffmpeg";
const FFPROBE = path.join(path.dirname(FFMPEG), "ffprobe");

const LEVELS = [
    {name: "1080p", width: 1920, height: 1080, maxrate: 5000},
    {name: "720p", width: 1280, height: 720, maxrate: 2800},
    {name: "480p", width: 854, height: 480, maxrate: 1400},
];

// Skip a level when the one below it already holds the whole picture
const levelsFor = (width, height) => LEVELS.filter((level, index) =>
{
    const below = LEVELS[index + 1];
    return !below || width > below.width || height > below.height;
});

const ffmpegArgs = (input, output, levels, hasAudio) =>
{
    const scale = level => `scale=w='min(iw,${level.width})':h='min(ih,${level.height})':force_original_aspect_ratio=decrease:force_divisible_by=2`;
    const filter = `[0:V:0]format=yuv420p,split=${levels.length}${levels.map((_, i) => `[s${i}]`).join("")};`
        + levels.map((level, i) => `[s${i}]${scale(level)}[v${i}]`).join(";");

    return ["-v", "error", "-nostdin", "-y", "-i", input, "-filter_complex", filter,
        ...levels.flatMap((level, i) => ["-map", `[v${i}]`, ...(hasAudio ? ["-map", "0:a:0"] : []), `-maxrate:v:${i}`, level.maxrate + "k", `-bufsize:v:${i}`, level.maxrate * 2 + "k"]),

        // Constant quality up to the limit, so simple scenes take less space. Threads are capped because each one costs memory
        "-c:v", "libx264", "-preset", "veryfast", "-crf", "22", "-threads", "4", "-force_key_frames", "expr:gte(t,n_forced*6)",
        "-c:a", "aac", "-ac", "2", "-b:a", "128k",
        "-f", "hls", "-hls_time", "6", "-hls_playlist_type", "vod", "-hls_segment_type", "fmp4", "-hls_flags", "single_file",
        "-master_pl_name", "master.m3u8",
        "-var_stream_map", levels.map((level, i) => `v:${i},${hasAudio ? `a:${i},` : ""}name:${level.name}`).join(" "),
        path.join(output, "%v.m3u8")];
};

const probe = async (file) =>
{
    const {stdout} = await run(FFPROBE, ["-v", "error", "-show_entries", "stream=width,height,codec_type:stream_disposition=attached_pic:format=duration", "-of", "json", file]);
    const {streams, format} = JSON.parse(stdout);
    return {
        video: streams.find(stream => stream.codec_type === "video" && !stream.disposition.attached_pic),
        hasAudio: streams.some(stream => stream.codec_type === "audio"),
        duration: Number(format.duration) || 0,
    };
};

// Read from the .m4s because ffmpeg before version 9 can't jump ahead in our .m3u8 files (seen in 5.0, 6.0 and 7.1)
// The thumbnail filter picks a typical frame, which avoids black ones. A fifth of the way in is past the opening titles
const posterArgs = (output, level, duration) => ["-v", "error", "-nostdin", "-y", "-ss", String(duration / 5), "-i", path.join(output, level.name + ".m4s"),
    "-vf", "thumbnail=100,scale=w='min(iw,1280)':h=-2", "-frames:v", "1", "-q:v", "4", path.join(output, "poster.jpg")];

const CONTENT_TYPES = {".m4s": "video/mp4", ".jpg": "image/jpeg", ".m3u8": "application/vnd.apple.mpegurl"};

// MP4 and MOV files can only be read from the start if their index comes before the video
const canStream = (name, start) =>
{
    if (!/\.(mp4|m4v|mov)$/i.test(name)) return true;
    for (let offset = 0; offset + 16 <= start.length;)
    {
        const type = start.toString("latin1", offset + 4, offset + 8);
        if (type === "moov") return true;
        if (type === "mdat") return false;
        const size = start.readUInt32BE(offset);
        const length = size === 1 ? Number(start.readBigUInt64BE(offset + 8)) : size;
        if (length < 8) return false;
        offset += length;
    }
    return false;
};

// Waiting for chunks ends when the server says one arrived, or after a while in case the message was lost
const news = new EventEmitter().setMaxListeners(0);
const nextNews = (event, ms) => new Promise(resolve =>
{
    const done = () =>
    {
        clearTimeout(timer);
        news.off(event, done);
        resolve();
    };
    const timer = setTimeout(done, ms);
    news.on(event, done);
});

const GIVE_UP_MS = 10 * 60 * 1000;
const waitFor = async (check) =>
{
    for (const start = Date.now(); Date.now() - start < GIVE_UP_MS;)
    {
        const result = await check();
        if (result) return result;
        await nextNews("chunk", 5000);
    }
    throw new Error("the upload stopped");
};

const readBytes = async (Key, Range) =>
{
    try
    {
        return Buffer.from(await (await s3.send(new GetObjectCommand({Bucket, Key, Range}))).Body.transformToByteArray());
    }
    catch (err)
    {
        if (isMissing(err)) return null;
        throw err;
    }
};

// The upload ID tells apart two movies uploaded under the same name
const isFinished = async (name, uploadId) =>
{
    const info = await readBytes(infoKey(name));
    return Boolean(info) && JSON.parse(info).uploadId === uploadId && await exists(originalKey(name));
};

const readChunk = ({name, size, partSize, uploadId}, number) => waitFor(async () =>
{
    const chunk = await readBytes(chunkKey(uploadId, number));
    if (chunk) return chunk;

    // Chunks are deleted once they're joined, and then the same bytes are in the original
    const start = (number - 1) * partSize;
    if (await isFinished(name, uploadId)) return readBytes(originalKey(name), `bytes=${start}-${Math.min(start + partSize, size) - 1}`);
    if (!await exists(uploadKey(uploadId)) && !await isFinished(name, uploadId)) throw new Error("the upload was cancelled");
});

// ffmpeg prints how far into the movie it is about twice a second
const readProgress = (stdout, duration, onProgress) =>
{
    const start = Date.now();
    let last = 0;
    stdout.on("data", (text) =>
    {
        const done = Number(/.*out_time_us=(\d+)/s.exec(text)?.[1]) / 1e6 / duration;
        if (!(done > 0 && done <= 1) || Date.now() - last < 2000) return;
        last = Date.now();
        onProgress({percent: Math.floor(done * 100), secondsLeft: Math.round((last - start) / 1000 * (1 - done) / done)});
    });
};

const makeStreams = async (input, output, {video, hasAudio, duration}, onProgress, chunks) =>
{
    const levels = levelsFor(video.width, video.height);
    await fs.promises.mkdir(output);
    const converting = run(FFMPEG, ["-progress", "pipe:1", ...ffmpegArgs(input, output, levels, hasAudio)], {maxBuffer: 64 * 1024 * 1024});
    readProgress(converting.child.stdout, duration, onProgress);
    try
    {
        // One chunk is read ahead at most, because each is held in memory
        await Promise.all([converting, chunks && pipeline(Readable.from(chunks, {highWaterMark: 1}), converting.child.stdin)]);
    }
    finally
    {
        converting.child.kill("SIGKILL");
        await converting.catch(() => {});
    }
    onProgress({saving: true});

    // A missing picture isn't worth losing the whole conversion
    await run(FFMPEG, posterArgs(output, levels[0], duration)).catch(err => console.log("Could not make a picture: " + err.message));
};

const saveStreams = async (name, output) =>
{
    // The master playlist goes last because it marks the movie as ready
    console.log("Saving " + name);
    const files = (await fs.promises.readdir(output)).sort((a, b) => (a === "master.m3u8") - (b === "master.m3u8"));
    for (const file of files)
    {
        const Body = fs.createReadStream(path.join(output, file));
        const ContentType = CONTENT_TYPES[path.extname(file)];
        await new Upload({client: s3, partSize: 16 * 1024 * 1024, params: {Bucket, Key: streamPrefix(name) + file, Body, ContentType}}).done();
    }
    console.log("Ready " + name);
};

const inFolder = async (work) =>
{
    const folder = await fs.promises.mkdtemp(path.join(os.tmpdir(), "watcher-"));
    try
    {
        await work(path.join(folder, "input"), path.join(folder, "output"));
    }
    finally
    {
        await fs.promises.rm(folder, {recursive: true, force: true});
    }
};

// Converts while the browser is still sending
const convertUpload = (uploadId, onProgress) => inFolder(async (input, output) =>
{
    const upload = {...JSON.parse(await readText(uploadKey(uploadId))), uploadId};
    const {name, size, partSize} = upload;
    const first = await readChunk(upload, 1);
    if (!canStream(name, first)) throw new Error("it can only be read once it's complete");

    await fs.promises.writeFile(input, first);
    const details = await probe(input);
    if (!details.video) throw new Error("no video in the first chunk");

    console.log("Converting during upload " + name);
    const chunks = async function* ()
    {
        yield first;
        for (let number = 2; number <= Math.ceil(size / partSize); number++) yield await readChunk(upload, number);
    };
    await makeStreams("pipe:0", output, details, onProgress, chunks());
    await waitFor(() => isFinished(name, uploadId));
    await saveStreams(name, output);
});

// Converts a movie that is already complete
const convertMovie = ({name, uploadId}, onProgress) => inFolder(async (input, output) =>
{
    console.log("Converting " + name);
    const object = await s3.send(new GetObjectCommand({Bucket, Key: originalKey(name)}));
    await pipeline(object.Body, fs.createWriteStream(input));
    try
    {
        const details = await probe(input);
        if (!details.video) throw new Error("no video in this file");
        await makeStreams(input, output, details, onProgress);
    }
    catch (err)
    {
        throw Object.assign(err, {unreadable: true});
    }

    // It may have been deleted while converting
    if ((await listMovies()).some(movie => movie.name === name && movie.uploadId === uploadId)) await saveStreams(name, output);
});

// Each conversion uses about 600 MB of memory. A slow upload holds its place while it waits for chunks
const MAX_JOBS = 3;
const jobs = new Map();
const given = new Set();

// The website shows how far each one is
const failures = new Map();
const reportJobs = () => process.send?.(Object.fromEntries([...failures, ...jobs]));

const reasonFor = (err) =>
{
    if (err.code === "ENOENT") return "ffmpeg isn't installed on the server";
    if (err.signal === "SIGKILL") return "The server ran out of memory";
    const reason = (err.stderr || err.message).trim();
    if (err.code === "ENOSPC" || /no space left/i.test(reason)) return "The server ran out of disk space";

    // Only the last line, because ffmpeg repeats itself and the card is small
    return "Can't be converted: " + reason.split("\n").pop().slice(0, 150);
};

const startJob = (id, name, work, isFinal) =>
{
    if (jobs.size >= MAX_JOBS || jobs.has(id) || given.has(id + isFinal)) return;
    const onProgress = (progress) =>
    {
        jobs.set(id, progress);
        reportJobs();
    };
    onProgress({});
    work(onProgress).then(() =>
    {
        jobs.delete(id);
        reportJobs();
        news.emit("movie");
    }, err =>
    {
        console.log(`Could not convert ${name}: ${err.message}`);
        jobs.delete(id);
        if (isFinal && err.unreadable) failures.set(id, {failed: reasonFor(err)});
        reportJobs();

        // A complete movie is tried again after a network failure, at the next regular check so it doesn't retry nonstop
        if (isFinal && !err.unreadable) return;

        // An upload gets its second try as a complete movie
        given.add(id + isFinal);
        news.emit("movie");
    });
};

const startJobs = async () =>
{
    // Movies first: one could otherwise wait behind uploads that keep coming
    for (const movie of (await listMovies()).filter(movie => !movie.ready)) startJob(movie.uploadId || movie.name, movie.name, onProgress => convertMovie(movie, onProgress), true);
    for (const {Key} of await listObjects("chunks/"))
    {
        const [, uploadId, file] = Key.split("/");
        if (file === "upload.json") startJob(uploadId, "upload " + uploadId, onProgress => convertUpload(uploadId, onProgress), false);
    }
};

module.exports = {FFMPEG, levelsFor, ffmpegArgs, posterArgs, canStream, readProgress, reasonFor};

if (require.main === module) (async () =>
{
    // The server sends "chunk" when a chunk arrived and "movie" when an upload started or finished
    process.on("message", message => news.emit(message));

    // Don't outlive the server that started this
    process.on("disconnect", () => process.exit());

    console.log("Looking for new movies");
    while (true)
    {
        // Listening starts first, so news during the check isn't missed
        const waiting = nextNews("movie", 60 * 1000);
        await startJobs().catch(err => console.log(err.message));
        await waiting;
    }
})();
