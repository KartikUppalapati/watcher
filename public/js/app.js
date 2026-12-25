const $ = id => document.getElementById(id);
const PARALLEL_CHUNKS = 3;
const TRIES = 8;
const CATEGORIES = ["Action", "Comedy", "Documentary", "Drama", "Family", "Horror", "Romance", "Sci-Fi", "Thriller"];

let movies = [];
let converting = {};
let admin = false;
let loaded = false;
let hls = null;
let playing = null;
let pending = 0;
let uploadQueue = Promise.resolve();

const api = async (method, url, body) =>
{
    const res = await fetch(url, {method, body: body && JSON.stringify(body), headers: body ? {"Content-Type": "application/json"} : {}});
    if (res.status === 401 && url !== "/api/login") showLogin();
    if (!res.ok)
    {
        const {error} = await res.json().catch(() => ({}));
        throw Object.assign(new Error(error || "Something went wrong. Try again."), {status: res.status});
    }
    return res.status === 204 ? null : res.json();
};

const element = (tag, className, text) =>
{
    const made = document.createElement(tag);
    if (className) made.className = className;
    if (text) made.textContent = text;
    return made;
};

const icon = (name) =>
{
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
    use.setAttribute("href", "#icon-" + name);
    svg.setAttribute("aria-hidden", "true");
    svg.append(use);
    return svg;
};

const iconButton = (name, label, onClick) =>
{
    const made = element("button", "icon");
    made.setAttribute("aria-label", label);
    made.title = label;
    made.append(icon(name));
    made.onclick = onClick;
    return made;
};

const sizeText = bytes => bytes >= 1e9 ? (bytes / 1e9).toFixed(1) + " GB" : Math.max(1, Math.round(bytes / 1e6)) + " MB";
const movieUrl = (path, name) => "/api/movies" + path + "?name=" + encodeURIComponent(name);

const timeText = (seconds) =>
{
    const [hours, minutes, rest] = [seconds / 3600, seconds / 60 % 60, seconds % 60].map(Math.floor);
    const pad = number => String(number).padStart(2, "0");
    return hours ? `${hours}:${pad(minutes)}:${pad(rest)}` : `${minutes}:${pad(rest)}`;
};

// Where each movie was left. Kept in this browser because everyone shares one login
let progress = {};
try
{
    progress = JSON.parse(localStorage.getItem("progress")) || {};
}
catch {}

const setProgress = (name, entry) =>
{
    if (entry) progress[name] = entry;
    else delete progress[name];
    try
    {
        localStorage.setItem("progress", JSON.stringify(progress));
    }
    catch {}
};

const saveProgress = () =>
{
    const {currentTime: time, duration} = $("video");

    // The first seconds are skipped so opening a movie doesn't lose the old place before the player jumps to it
    if (!playing || !(duration > 0) || time < 5) return;

    // The last part is credits, so it counts as watched
    setProgress(playing.name, time > duration * .95 ? null : {time, duration, at: Date.now()});
};

// Login
const showLogin = () =>
{
    $("library").hidden = true;
    $("login").hidden = false;
    $("loginError").textContent = "";
    $("password").focus();
};

$("login").onsubmit = async (event) =>
{
    event.preventDefault();
    $("loginError").textContent = "";
    try
    {
        await api("POST", "/api/login", {password: $("password").value});
        $("password").value = "";
        await load();
    }
    catch (err)
    {
        $("loginError").textContent = err.message;
    }
};

// Home
const leftText = (seconds) =>
{
    const minutes = Math.ceil(seconds / 60);
    if (minutes <= 1) return "About a minute left";
    return (minutes < 60 ? minutes + " min" : Math.floor(minutes / 60) + " hr " + minutes % 60 + " min") + " left";
};

const showState = (made) =>
{
    const state = converting[made.dataset.converting];
    const [title, detail] = !state ? ["Waiting to convert"]
        : state.failed ? ["Failed", state.failed]
        : state.saving ? ["Almost ready"]

        // The first percent is too early to guess the time from
        : state.percent > 0 ? [`Converting ${state.percent}%`, leftText(state.secondsLeft)] : ["Converting"];

    made.classList.toggle("failed", Boolean(state?.failed));
    made.replaceChildren(element("strong", "", title), element("span", "", detail));
    if (state && !state.failed)
    {
        const done = element("progress");
        done.setAttribute("aria-label", "Converting");
        done.value = state.saving ? 1 : (state.percent || 0) / 100;
        made.append(done);
    }
};

// Posters are upright like the cards. The sheet is wide, so it uses a frame from the movie
const art = (movie, cover) =>
{
    const made = element("div", "art");
    if (movie.ready && (movie.poster || cover))
    {
        const image = element("img");
        image.src = movieUrl("/poster", movie.name) + (cover ? "&cover=1" : "");
        image.alt = "";
        image.loading = "lazy";
        image.onerror = () => image.remove();
        made.append(image);
    }
    else if (!movie.ready)
    {
        const state = element("div", "state");
        state.dataset.converting = movie.name;
        showState(state);
        made.append(state);
    }
    return made;
};

const bar = ({time, duration}) =>
{
    const made = element("div", "watched");
    made.append(element("div"));
    made.firstChild.style.width = time / duration * 100 + "%";
    return made;
};

const playLabel = movie => progress[movie.name] ? "Resume " + timeText(progress[movie.name].time) : "Play";

const card = (movie, row) =>
{
    const made = element("button", "card");
    const picture = art(movie, movie.cover);
    made.dataset.key = row + "/" + movie.name;
    made.append(picture, element("span", "name", movie.title));

    const watched = progress[movie.name];
    if (row === "Continue watching")
    {
        picture.append(bar(watched));
        made.append(element("span", "detail", timeText(watched.time)));
        made.setAttribute("aria-label", `Resume ${movie.title} at ${timeText(watched.time)}`);
        made.onclick = () => openPlayer(movie);
    }
    else made.onclick = () => openSheet(movie);
    return made;
};

// An invisible card, so the row keeps its space while nothing has been started
const emptyCard = () =>
{
    const made = element("div", "card");
    made.style.visibility = "hidden";
    made.append(element("div", "art"), element("span", "name", "\u00a0"), element("span", "detail", "\u00a0"));
    return made;
};

const section = (name, list) =>
{
    const made = element("section");
    const row = element("div", "row");
    row.dataset.row = name;
    row.append(...(list.length ? list.map(movie => card(movie, name)) : [emptyCard()]));
    made.append(element("h2", "", name), row);
    return made;
};

const NEW_COUNT = 10;
const sections = () =>
{
    const watching = movies.filter(movie => progress[movie.name]).sort((a, b) => progress[b.name].at - progress[a.name].at);
    const newest = [...movies].sort((a, b) => b.date.localeCompare(a.date)).slice(0, NEW_COUNT);
    const tags = [...new Set(movies.flatMap(movie => movie.tags))].sort((a, b) => a.localeCompare(b));

    // In a small library this row would only repeat the ones below it
    const rows = [["Continue watching", watching.slice(0, 20)], ["Recently added", movies.length > NEW_COUNT ? newest : []],
        ...tags.map(tag => [tag, movies.filter(movie => movie.tags.includes(tag))]), [tags.length ? "Other" : "All movies", movies.filter(movie => !movie.tags.length)]];
    return rows.filter(([name, list]) => list.length || name === "Continue watching").map(([name, list]) => section(name, list));
};

const render = () =>
{
    const wanted = $("search").value.trim().toLowerCase();
    const found = movies.filter(movie => [movie.title, ...movie.tags].some(text => text.toLowerCase().includes(wanted)));

    // Redrawing would otherwise drop the keyboard focus and scroll every row back to its start
    const focused = document.activeElement?.dataset.key;
    const scrolled = new Map([...document.querySelectorAll("[data-row]")].map(row => [row.dataset.row, row.scrollLeft]));

    $("home").className = wanted ? "grid" : "";
    $("home").replaceChildren(...(wanted ? found.map(movie => card(movie, "Results")) : sections()));
    $("empty").hidden = found.length > 0;
    $("empty").textContent = movies.length ? "No matches" : "No movies yet. Upload one to get started.";

    for (const row of document.querySelectorAll("[data-row]")) row.scrollLeft = scrolled.get(row.dataset.row) || 0;
    if (focused) [...document.querySelectorAll("[data-key]")].find(made => made.dataset.key === focused)?.focus({preventScroll: true});
};

const showStatus = (className, text) =>
{
    $("status").className = className;
    if ($("status").textContent !== text) $("status").textContent = text;
};

const showLibrary = () =>
{
    $("login").hidden = true;
    $("library").hidden = false;
};

// Every load plans the next one, sooner while a movie isn't ready so its progress or failure is never old
let nextLoad;
const planLoad = () =>
{
    clearTimeout(nextLoad);
    nextLoad = setTimeout(refresh, Object.keys(converting).length ? 5000 : 60 * 1000);
};

const load = async () =>
{
    let result;
    try
    {
        result = await api("GET", "/api/movies");
    }
    catch (err)
    {
        if (err.status !== 401)
        {
            planLoad();
            showStatus("failed", err.status === 502 ? "Can't reach the bucket" : "Can't reach the website");
            if (err.status === 502) showLibrary();
            document.querySelectorAll(".skeleton").forEach(made => made.remove());
        }
        throw err;
    }

    showStatus("connected", "Connected to bucket");

    // Changed in place, because redrawing the whole page every few seconds would flicker
    converting = result.converting;
    planLoad();
    for (const state of document.querySelectorAll("[data-converting]")) showState(state);

    result.movies.sort((a, b) => a.title.localeCompare(b.title, undefined, {numeric: true}));
    showLibrary();
    if (loaded && admin === result.admin && JSON.stringify(movies) === JSON.stringify(result.movies)) return;
    loaded = true;
    admin = result.admin;
    movies = result.movies;
    render();
};

const linkTo = async (name, download) => (await api("GET", movieUrl("/link", name) + (download ? "&download=1" : ""))).url;
const download = async name => location.assign(await linkTo(name, true));

$("search").oninput = render;
const refresh = () =>
{
    if (!document.hidden && !$("library").hidden) load().catch(() => {});
};
document.addEventListener("visibilitychange", refresh);


// Movie sheet
// One scrolling line of categories, used for a new movie and an existing one. Returns a function that adds a typed category
const showTags = (line, chosen, onChange = () => {}) =>
{
    const typing = element("input");
    typing.placeholder = "New";
    typing.setAttribute("aria-label", "New category");
    typing.maxLength = 30;
    typing.autocomplete = "off";
    typing.enterKeyHint = "done";

    // Chosen ones first, because the end of the line is out of view
    const draw = () =>
    {
        const known = [...new Set([...chosen, ...CATEGORIES, ...movies.flatMap(movie => movie.tags)])];
        for (const old of line.querySelectorAll(".tag")) old.remove();
        line.append(...known.map(tag =>
        {
            const made = element("button", "tag", tag);
            made.type = "button";
            made.setAttribute("aria-pressed", chosen.has(tag));
            made.onclick = () =>
            {
                if (!chosen.delete(tag)) chosen.add(tag);
                made.setAttribute("aria-pressed", chosen.has(tag));
                onChange();
            };
            return made;
        }));
        line.scrollLeft = 0;
    };

    const addTyped = () =>
    {
        const typed = typing.value.trim();
        if (!typed) return;

        // "drama" should pick the existing Drama rather than start a second row
        const existing = [...line.querySelectorAll(".tag")].map(made => made.textContent).find(tag => tag.toLowerCase() === typed.toLowerCase());
        chosen.add(existing || typed);
        typing.value = "";
        draw();
        onChange();
    };
    typing.onchange = addTyped;
    typing.onkeydown = (event) =>
    {
        if (event.key !== "Enter") return;
        event.preventDefault();
        addTyped();
    };

    line.replaceChildren(typing);
    draw();
    return addTyped;
};

// Saved one after the other, so quick taps can't arrive in the wrong order
let savingTags = Promise.resolve();
const showMovieTags = ({name, tags}) =>
{
    const chosen = new Set(tags);
    showTags($("sheetCategories"), chosen, () =>
    {
        const wanted = [...chosen];
        savingTags = savingTags.then(async () =>
        {
            try
            {
                await api("PUT", "/api/movies/tags", {name, tags: wanted});
                $("sheetError").textContent = "";
                const movie = movies.find(movie => movie.name === name);
                if (movie) movie.tags = wanted;
                render();
            }
            catch (err)
            {
                $("sheetError").textContent = "The categories weren't saved. " + err.message;
            }
        });
    });
};

const openSheet = (movie) =>
{
    const failed = err => $("sheetError").textContent = err.message;
    $("sheetError").textContent = "";
    $("sheetArt").replaceChildren(...art(movie).childNodes);
    $("sheetTitle").textContent = movie.title;
    $("sheetInfo").textContent = [movie.subtitles && "Subtitles", sizeText(movie.size)].filter(Boolean).join(", ");
    $("sheetPlay").replaceChildren(icon("play"), playLabel(movie));
    $("sheetPlay").onclick = () =>
    {
        $("sheet").close();
        openPlayer(movie);
    };
    $("sheetDownload").onclick = () => download(movie.name).catch(failed);
    $("sheetDelete").hidden = !admin;
    $("sheetDelete").onclick = async () =>
    {
        if (!confirm(`Delete "${movie.title}"? This can't be undone.`)) return;
        try
        {
            await api("DELETE", movieUrl("", movie.name));
            setProgress(movie.name, null);
            $("sheet").close();
            await load();
        }
        catch (err)
        {
            failed(err);
        }
    };
    $("sheet").showModal();
    showMovieTags(movie);
};

// A click on the dimmed area outside a sheet lands on the dialog itself
for (const [sheet, close] of [["sheet", "sheetClose"], ["uploader", "uploaderClose"]])
{
    $(close).onclick = () => $(sheet).close();
    $(sheet).addEventListener("click", event => event.target === $(sheet) && $(sheet).close());
}

// Player
const playerFailed = () =>
{
    if (!playing) return;
    const {name, ready} = playing;
    const save = element("button", "primary", "Download");
    save.onclick = () => download(name).catch(() => {});
    $("playerError").replaceChildren(ready ? "This movie stopped playing. Close it and try again, or download it." : "This browser can't play the original file. It will play here once it's converted.", save);
};

const openPlayer = async (movie) =>
{
    playing = movie;
    $("playing").textContent = movie.title;
    $("playerError").textContent = "";
    $("quality").hidden = true;
    $("player").showModal();

    const video = $("video");
    const start = progress[movie.name]?.time || 0;
    const addSubtitles = () =>
    {
        if (!movie.subtitles) return;
        const track = element("track");
        Object.assign(track, {kind: "subtitles", label: "Subtitles", src: movieUrl("/subtitles", movie.name), default: true});
        video.append(track);
    };
    const stream = "/stream/" + encodeURIComponent(movie.name) + "/master.m3u8";
    if (movie.ready && Hls.isSupported())
    {
        // The player library clears subtitle tracks it didn't add, unless its own are off and ours come after it starts
        hls = new Hls({startPosition: start || -1, enableWebVTT: false, enableIMSC1: false, enableCEA708Captions: false});
        hls.on(Hls.Events.MANIFEST_PARSED, () =>
        {
            const levels = hls.levels.map((level, index) => ({index, name: /(\d+p)\.m3u8/.exec(level.url[0])[1]})).reverse();
            $("quality").replaceChildren(...[{index: -1, name: "Auto"}, ...levels].map(({index, name}) =>
            {
                const choice = element("button", "", name);
                choice.setAttribute("aria-pressed", index === -1);
                choice.onclick = () =>
                {
                    hls.nextLevel = index;
                    for (const other of $("quality").children) other.setAttribute("aria-pressed", other === choice);
                };
                return choice;
            }));
            $("quality").hidden = false;
            addSubtitles();
            video.play().catch(() => {});
        });
        hls.on(Hls.Events.ERROR, (event, data) => data.fatal && playerFailed());
        hls.loadSource(stream);
        hls.attachMedia(video);
        return;
    }

    try
    {
        // iPhones without the needed browser feature play these playlists themselves, and choose the quality themselves
        const source = movie.ready ? stream : await linkTo(movie.name);
        if (playing !== movie) return;
        video.onloadedmetadata = () => video.currentTime = start;
        video.src = source;
        addSubtitles();
        video.play().catch(() => {});
    }
    catch (err)
    {
        $("playerError").textContent = err.message;
    }
};

$("video").onerror = () => !hls && playerFailed();
$("close").onclick = () => $("player").close();

let lastSave = 0;
$("video").ontimeupdate = () =>
{
    if (Date.now() - lastSave < 5000) return;
    lastSave = Date.now();
    saveProgress();
};
$("video").onpause = $("video").onended = saveProgress;
window.addEventListener("pagehide", saveProgress);

$("player").onclose = () =>
{
    saveProgress();
    playing = null;
    if (hls) hls.destroy();
    hls = null;
    $("video").onloadedmetadata = null;
    $("video").pause();
    $("video").replaceChildren();
    $("video").removeAttribute("src");
    $("video").load();
    render();
};

// Upload form
let addTypedTag;
const chosenTags = new Set();

$("upload").onclick = () =>
{
    $("uploadForm").reset();
    $("movieLabel").textContent = "Choose file";
    $("subtitlesLabel").textContent = "Optional";
    $("uploaderError").textContent = "";
    chosenTags.clear();
    $("uploader").showModal();
    addTypedTag = showTags($("categories"), chosenTags);
    $("movieName").focus();
};

$("movieFile").onchange = () =>
{
    $("movieLabel").textContent = $("movieFile").files[0]?.name || "Choose file";
};
$("subtitlesFile").onchange = () => $("subtitlesLabel").textContent = $("subtitlesFile").files[0]?.name || "Optional";

const readSubtitles = async (file) =>
{
    if (!file) return "";
    if (file.size > 1e6) throw new Error("This subtitles file is too big.");
    const bytes = await file.arrayBuffer();
    try
    {
        return new TextDecoder("utf-8", {fatal: true}).decode(bytes);
    }
    catch
    {
        // Older subtitle files often use this encoding
        return new TextDecoder("windows-1252").decode(bytes);
    }
};

$("uploadForm").onsubmit = async (event) =>
{
    event.preventDefault();
    addTypedTag();
    const file = $("movieFile").files[0];
    const title = $("movieName").value.trim();
    try
    {
        const subtitles = await readSubtitles($("subtitlesFile").files[0]);
        if (subtitles && !subtitles.includes("-->")) throw new Error("The subtitles need to be an SRT or VTT file.");

        // The file is stored under its name, where slashes and a leading dot aren't allowed
        const name = title.replace(/[/\\]/g, "-").replace(/^\.+/, "") + "." + file.name.split(".").pop();
        addUpload({file, name, details: {title, tags: [...chosenTags], subtitles}});
        $("uploader").close();
    }
    catch (err)
    {
        $("uploaderError").textContent = err.message;
    }
};

// Uploads
const putChunk = (url, chunk, onProgress, signal) => new Promise((resolve, reject) =>
{
    const xhr = new XMLHttpRequest();
    const stop = () => xhr.abort();
    signal.addEventListener("abort", stop);
    xhr.onloadend = () => signal.removeEventListener("abort", stop);
    xhr.upload.onprogress = event => onProgress(event.loaded);
    xhr.onload = () => xhr.status === 200 ? resolve() : reject(new Error("The upload was interrupted."));
    xhr.onerror = xhr.onabort = () => reject(new Error("The upload was interrupted."));
    xhr.open("PUT", url);
    xhr.send(chunk);
});

const uploadFile = async ({file, name, details}, onProgress, signal) =>
{
    const {size} = file;
    const {uploadId, partSize} = await api("POST", "/api/uploads", {name, size, ...details});
    const arrived = new Array(Math.ceil(size / partSize)).fill(false);
    const sent = arrived.map(() => 0);
    const failed = new AbortController();
    const stop = AbortSignal.any([signal, failed.signal]);
    let next = 0;

    const sendChunks = async () =>
    {
        while (next < arrived.length)
        {
            const index = next++;
            const chunk = file.slice(index * partSize, (index + 1) * partSize);
            for (let attempt = 1; !arrived[index]; attempt++)
            {
                stop.throwIfAborted();
                try
                {
                    const {url} = await api("POST", "/api/uploads/part", {uploadId, partNumber: index + 1});
                    await putChunk(url, chunk, loaded =>
                    {
                        sent[index] = loaded;
                        onProgress(sent.reduce((a, b) => a + b) / size);
                    }, stop);
                    arrived[index] = true;

                    // Only speeds up converting, so a lost message isn't worth sending the chunk again
                    api("POST", "/api/uploads/chunk", {uploadId, partNumber: index + 1}).catch(() => {});
                }
                catch (err)
                {
                    if (stop.aborted || err.status === 401 || attempt === TRIES) throw err;
                    await new Promise(resolve => setTimeout(resolve, Math.min(30, 2 ** attempt) * 1000));
                }
            }
        }
    };

    try
    {
        await Promise.all(Array.from({length: PARALLEL_CHUNKS}, sendChunks));
        await api("POST", "/api/uploads/complete", {uploadId});
    }
    catch (err)
    {
        failed.abort();
        await api("POST", "/api/uploads/abort", {uploadId}).catch(() => {});
        throw err;
    }
};

const addUpload = (upload) =>
{
    const {title} = upload.details;
    const row = element("li");
    const done = element("progress");
    const percent = element("span", "detail", "Waiting");
    const cancel = new AbortController();
    done.value = 0;
    done.setAttribute("aria-label", "Uploading " + title);
    const stop = iconButton("close", "Cancel " + title, () => cancel.abort());
    row.append(element("span", "name", title), percent, stop, done);
    $("uploads").append(row);
    pending++;

    uploadQueue = uploadQueue.then(async () =>
    {
        try
        {
            cancel.signal.throwIfAborted();
            await uploadFile(upload, part =>
            {
                done.value = part;
                percent.textContent = Math.floor(part * 100) + "%";
            }, cancel.signal);
            row.remove();
            await load().catch(() => {});
        }
        catch (err)
        {
            if (cancel.signal.aborted) return row.remove();
            done.remove();
            percent.textContent = err.message;
            stop.replaceWith(iconButton("close", "Dismiss " + title, () => row.remove()));
        }
        finally
        {
            pending--;
        }
    });
};
window.addEventListener("beforeunload", event => pending && event.preventDefault());

// Start
$("library").hidden = false;
const placeholders = element("div", "row skeleton");
for (let i = 0; i < 6; i++)
{
    const made = element("div", "card");
    made.append(element("div", "art"));
    placeholders.append(made);
}
$("home").append(placeholders);
load().catch(() => {});
