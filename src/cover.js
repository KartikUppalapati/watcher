// Finds a movie's official poster on TMDB
const plain = text => text.normalize("NFKD").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

// "Heat (1995)" searches for Heat from 1995. Only in brackets, because "Blade Runner 2049" is a whole title
const splitTitle = (title) =>
{
    const match = /^(.+?)\s*\((\d{4})\)$/.exec(title);
    return match ? {query: match[1], year: match[2]} : {query: title};
};

// Results come most relevant first, but a longer title can come before the exact one
const pickPoster = (results, query) =>
{
    const withPoster = results.filter(movie => movie.poster_path);
    return (withPoster.find(movie => plain(movie.title) === plain(query)) || withPoster[0])?.poster_path;
};

const get = async (url, headers) =>
{
    const res = await fetch(url, {headers, signal: AbortSignal.timeout(15 * 1000)});
    if (!res.ok) throw new Error("TMDB answered " + res.status);
    return res;
};

// Returns null when TMDB doesn't know the movie
const fetchCover = async (title) =>
{
    const {query, year} = splitTitle(title);
    const search = new URLSearchParams({query, ...(year && {year})});
    const {results} = await (await get("https://api.themoviedb.org/3/search/movie?" + search, {Authorization: "Bearer " + process.env.TMDB_TOKEN})).json();
    const poster = pickPoster(results, query);
    return poster ? Buffer.from(await (await get("https://image.tmdb.org/t/p/w500" + poster)).arrayBuffer()) : null;
};

module.exports = {splitTitle, pickPoster, fetchCover};
