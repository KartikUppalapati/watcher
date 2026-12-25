const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const {EventEmitter} = require("node:events");
const path = require("node:path");
const {spawnSync} = require("node:child_process");
const {FFMPEG, levelsFor, ffmpegArgs, posterArgs, canStream, readProgress, reasonFor} = require("../src/convert");

const names = (width, height) => levelsFor(width, height).map(level => level.name).join(" ");

test("quality levels never go above the original", () =>
{
    assert.equal(names(3840, 2160), "1080p 720p 480p");
    assert.equal(names(1920, 800), "1080p 720p 480p");
    assert.equal(names(1280, 720), "720p 480p");
    assert.equal(names(640, 360), "480p");
});

test("only files with their index first are converted during upload", () =>
{
    const box = (type, length) =>
    {
        const made = Buffer.alloc(length);
        made.writeUInt32BE(length);
        made.write(type, 4);
        return made;
    };
    assert.ok(canStream("a.mp4", Buffer.concat([box("ftyp", 32), box("free", 8), box("moov", 100)])));
    assert.ok(!canStream("a.MP4", Buffer.concat([box("ftyp", 32), box("mdat", 100)])));
    assert.ok(!canStream("a.mov", Buffer.alloc(64)));
    assert.ok(canStream("a.mkv", Buffer.alloc(64)));
});

test("progress comes from the newest time ffmpeg printed", () =>
{
    const stdout = new EventEmitter();
    const seen = [];
    readProgress(stdout, 200, progress => seen.push(progress.percent));
    stdout.emit("data", "out_time_us=N/A\nprogress=continue\n");
    stdout.emit("data", "out_time_us=10000000\nprogress=continue\nout_time_us=50000000\nprogress=continue\n");
    assert.deepEqual(seen, [25]);

    // Some files don't say how long they are
    readProgress(stdout, 0, () => assert.fail());
    stdout.emit("data", "out_time_us=50000000\n");
});

const hasFfmpeg = !spawnSync(FFMPEG, ["-version"]).error;
for (const hasAudio of [true, false]) test("ffmpeg makes complete streams " + (hasAudio ? "with" : "without") + " sound", {skip: !hasFfmpeg}, () =>
{
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), "watcher-test-"));
    try
    {
        const input = path.join(folder, "input.mkv");
        const run = args => assert.equal(spawnSync(FFMPEG, args, {encoding: "utf8"}).stderr, "");
        run(["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=1280x720:r=24", ...(hasAudio ? ["-f", "lavfi", "-i", "sine"] : []), "-t", "13", input]);
        run(ffmpegArgs(input, folder, levelsFor(1280, 720), hasAudio));

        const read = file => fs.readFileSync(path.join(folder, file), "utf8");
        assert.deepEqual(read("master.m3u8").match(/^\w+\.m3u8$/gm), ["720p.m3u8", "480p.m3u8"]);
        for (const level of ["720p", "480p"])
        {
            const segments = [...read(level + ".m3u8").matchAll(/^#EXT-X-BYTERANGE:(\d+)@(\d+)$/gm)].map(match => [Number(match[1]), Number(match[2])]);
            assert.equal(segments.length, 3);

            // Old ffmpeg versions write an empty first segment
            assert.ok(segments.every(([size]) => size > 0));
            const [size, start] = segments.at(-1);
            assert.equal(start + size, fs.statSync(path.join(folder, level + ".m4s")).size);
        }
        run(posterArgs(folder, {name: "720p"}, 13));
        assert.ok(fs.statSync(path.join(folder, "poster.jpg")).size > 0);
    }
    finally
    {
        fs.rmSync(folder, {recursive: true, force: true});
    }
});

test("a failure says what went wrong", () =>
{
    assert.equal(reasonFor({code: 228, stderr: "[hls] failed\nout.m4s: No space left on device\n"}), "The server ran out of disk space");
    assert.equal(reasonFor({code: 1, stderr: "warning\ninput: Invalid data found when processing input\n"}), "Can't be converted: input: Invalid data found when processing input");
    assert.equal(reasonFor(new Error("no video in this file")), "Can't be converted: no video in this file");
});
