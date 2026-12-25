// The bucket is the only store: the server and the converter both work from these key names
require("dotenv").config();
const {S3Client, GetObjectCommand, HeadObjectCommand, paginateListObjectsV2} = require("@aws-sdk/client-s3");

const Bucket = process.env.BUCKET_NAME;
const s3 = new S3Client(
{
    region: "auto",
    endpoint: process.env.BUCKET_ENDPOINT,
    credentials: {accessKeyId: process.env.BUCKET_ACCESS_KEY_ID, secretAccessKey: process.env.BUCKET_SECRET_ACCESS_KEY},

    // The default adds a checksum of an empty body to signed upload links, which then reject the real file
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
});

const TYPES = {mp4: "video/mp4", m4v: "video/mp4", mov: "video/quicktime", webm: "video/webm", mkv: "video/x-matroska"};
const typeOf = name => TYPES[name.split(".").pop().toLowerCase()];

const validName = name => typeof name === "string" && Buffer.byteLength(name) <= 255 && /^[^./\\\p{C}][^/\\\p{C}]*\.\w+$/u.test(name) && Boolean(typeOf(name));

const originalKey = name => "originals/" + name;
const streamPrefix = name => "streams/" + name + "/";
const masterKey = name => streamPrefix(name) + "master.m3u8";
const posterKey = name => streamPrefix(name) + "poster.jpg";
const detailsPrefix = name => "details/" + name + "/";
const infoKey = name => detailsPrefix(name) + "info.json";
const coverKey = name => detailsPrefix(name) + "cover.jpg";
const subtitlesKey = name => detailsPrefix(name) + "subtitles.vtt";

// An upload in progress: upload.json describes it, and each chunk is stored under its number
const uploadPrefix = uploadId => "chunks/" + uploadId + "/";
const uploadKey = uploadId => uploadPrefix(uploadId) + "upload.json";
const chunkKey = (uploadId, number) => uploadPrefix(uploadId) + number;

const isMissing = err => err.$metadata?.httpStatusCode === 404;
const exists = Key => s3.send(new HeadObjectCommand({Bucket, Key})).then(() => true, err =>
{
    if (isMissing(err)) return false;
    throw err;
});

const readText = async Key => (await s3.send(new GetObjectCommand({Bucket, Key}))).Body.transformToString();

const listObjects = async (Prefix) =>
{
    const objects = [];
    for await (const page of paginateListObjectsV2({client: s3}, {Bucket, Prefix})) objects.push(...(page.Contents || []));
    return objects;
};

// The list is requested every minute, so a details file is only read again when it changed
const infoCache = new Map();
const readInfo = async (object) =>
{
    if (!object) return {};
    const cached = infoCache.get(object.Key);
    if (cached?.etag === object.ETag) return cached.info;
    try
    {
        const info = JSON.parse(await readText(object.Key));
        infoCache.set(object.Key, {etag: object.ETag, info});
        return info;
    }
    catch (err)
    {
        // One bad file shouldn't hide the whole library
        console.log("Could not read " + object.Key + ": " + err.message);
        return {};
    }
};

const listMovies = async () =>
{
    const [originals, ...others] = await Promise.all(["originals/", "streams/", "details/"].map(listObjects));
    const files = new Map(others.flat().map(object => [object.Key, object]));

    return Promise.all(originals.map(object => ({...object, name: object.Key.slice("originals/".length)})).filter(object => validName(object.name)).map(async ({name, Size, LastModified}) =>
    {
        const {title, tags, uploadId} = await readInfo(files.get(infoKey(name)));
        return {
            name, uploadId, title: title || name.replace(/\.\w+$/, ""), tags: tags || [], size: Size, date: LastModified,
            ready: files.has(masterKey(name)), poster: files.has(posterKey(name)), cover: files.has(coverKey(name)), subtitles: files.has(subtitlesKey(name)),
        };
    }));
};

module.exports = {s3, Bucket, typeOf, validName, originalKey, streamPrefix, masterKey, posterKey, detailsPrefix, infoKey, coverKey, subtitlesKey, uploadPrefix, uploadKey, chunkKey, isMissing, exists, readText, listObjects, listMovies};
