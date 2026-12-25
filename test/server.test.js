const test = require("node:test");
const assert = require("node:assert");
Object.assign(process.env, {BUCKET_ENDPOINT: "http://127.0.0.1:9", BUCKET_NAME: "test", BUCKET_ACCESS_KEY_ID: "id", BUCKET_SECRET_ACCESS_KEY: "secret", APP_PASSWORD: "viewer-pass", ADMIN_PASSWORD: "admin-pass"});
const {app, signPlaylist, toVtt, currentJobs} = require("../src/server");
const {validName} = require("../src/bucket");

let base, server;
test.before(async () =>
{
    server = app.listen(0, "127.0.0.1");
    await new Promise(resolve => server.once("listening", resolve));
    base = "http://127.0.0.1:" + server.address().port;
});
test.after(() => server.close());

const send = (method, url, body, headers = {}) => fetch(base + url, {method, body: body && JSON.stringify(body), headers: {"Content-Type": "application/json", ...headers}});
const login = async (password, ip) =>
{
    const res = await send("POST", "/api/login", {password}, {"X-Forwarded-For": ip});
    return {status: res.status, cookie: (res.headers.get("set-cookie") || "").split(";")[0]};
};

test("every route refuses without a login", async () =>
{
    const routes = [["GET", "/api/movies"], ["GET", "/api/movies/link?name=a.mp4"], ["GET", "/api/movies/poster?name=a.mp4"], ["GET", "/api/movies/subtitles?name=a.mp4"], ["DELETE", "/api/movies?name=a.mp4"], ["PUT", "/api/movies/tags"], ["POST", "/api/uploads"],
        ["POST", "/api/uploads/part"], ["POST", "/api/uploads/chunk"], ["POST", "/api/uploads/complete"], ["POST", "/api/uploads/abort"], ["GET", "/stream/a.mp4/master.m3u8"]];
    for (const [method, url] of routes) assert.equal((await send(method, url)).status, 401, method + " " + url);
});

test("a changed cookie is refused", async () =>
{
    const {cookie} = await login("viewer-pass", "1.1.1.1");
    assert.equal((await send("GET", "/api/movies/link?name=a.mp4", null, {cookie})).status, 200);
    assert.equal((await send("GET", "/api/movies/link?name=a.mp4", null, {cookie: cookie.replace("viewer", "admin")})).status, 401);
});

test("an unreachable bucket is reported as 502", async () =>
{
    const {cookie} = await login("viewer-pass", "1.1.1.1");
    assert.equal((await send("GET", "/api/movies", null, {cookie})).status, 502);
});

test("viewers can't delete", async () =>
{
    const {cookie} = await login("viewer-pass", "1.1.1.1");
    assert.equal((await send("DELETE", "/api/movies?name=a.mp4", null, {cookie})).status, 403);
});

test("wrong passwords are limited per address", async () =>
{
    for (let i = 0; i < 10; i++) assert.equal((await login("nope", "2.2.2.2")).status, 401);
    assert.equal((await login("viewer-pass", "2.2.2.2")).status, 429);
    assert.equal((await login("admin-pass", "3.3.3.3")).status, 204);
});

test("only plain movie names are accepted", () =>
{
    for (const name of ["Heat.mp4", "Amélie (2001).MKV", "What's Up, Doc?.mov"]) assert.ok(validName(name), name);
    for (const name of ["", "a.txt", "../a.mp4", "a/b.mp4", "a\\b.mp4", "a\n.mp4", ".mp4", undefined, ["a.mp4"], "x".repeat(300) + ".mp4"]) assert.ok(!validName(name), String(name));
});

test("bad details are refused before an upload starts", async () =>
{
    const {cookie} = await login("viewer-pass", "1.1.1.1");
    const good = {name: "a.mp4", size: 1, title: "A", tags: ["Drama"]};
    for (const bad of [{title: ""}, {title: " A"}, {title: 5}, {title: "x".repeat(201)}, {tags: "Drama"}, {tags: [""]}, {tags: Array(11).fill("a")}, {subtitles: "not subtitles"}])
    {
        assert.equal((await send("POST", "/api/uploads", {...good, ...bad}, {cookie})).status, 400, JSON.stringify(bad));
    }
});

test("uploads can't reach other files in the bucket", async () =>
{
    const {cookie} = await login("viewer-pass", "1.1.1.1");
    const uploadId = "0b9b7a3e-3c5b-4a57-9c39-1f1f7b0f8a11";
    for (const body of [{}, {uploadId: "../originals", partNumber: 1}, {uploadId: [uploadId], partNumber: "1"}, {uploadId, partNumber: 0}, {uploadId, partNumber: 10001}, {uploadId, partNumber: "../1"}])
    {
        assert.equal((await send("POST", "/api/uploads/part", body, {cookie})).status, 400, JSON.stringify(body));
    }
    for (const action of ["complete", "abort"]) assert.equal((await send("POST", "/api/uploads/" + action, {uploadId: "/"}, {cookie})).status, 400);
});

test("subtitles become WebVTT", () =>
{
    assert.equal(toVtt("\uFEFF1\r\n00:00:01,500 --> 00:00:02,000\r\nHi, 1,234\r\n"), "WEBVTT\n\n1\n00:00:01.500 --> 00:00:02.000\nHi, 1,234");
    assert.equal(toVtt("WEBVTT\n\n00:01.500 --> 00:02.000\nHi"), "WEBVTT\n\n00:01.500 --> 00:02.000\nHi");
    assert.equal(toVtt("hello"), null);
});

test("signed upload links don't carry a checksum", async () =>
{
    const {cookie} = await login("viewer-pass", "1.1.1.1");
    const {url} = await (await send("POST", "/api/uploads/part", {uploadId: "0b9b7a3e-3c5b-4a57-9c39-1f1f7b0f8a11", partNumber: 1}, {cookie})).json();
    assert.ok(url.includes("/chunks/0b9b7a3e-3c5b-4a57-9c39-1f1f7b0f8a11/1?") && !/checksum/i.test(url), url);
});

test("playlists get signed links for the header and every segment", () =>
{
    const signed = signPlaylist('#EXT-X-MAP:URI="720p.m4s",BYTERANGE="9@0"\n#EXTINF:6,\n720p.m4s\n', {"720p.m4s": "https://x/?a=$&b"});
    assert.equal(signed, '#EXT-X-MAP:URI="https://x/?a=$&b",BYTERANGE="9@0"\n#EXTINF:6,\nhttps://x/?a=$&b\n');
});

test("old progress is dropped but failures stay", () =>
{
    const jobs = {a: {percent: 40}, b: {failed: "This file can't be converted"}};
    assert.deepEqual(currentJobs(jobs, new Date()), jobs);
    assert.deepEqual(currentJobs(jobs, new Date(Date.now() - 2 * 60 * 1000)), {b: jobs.b});
});
