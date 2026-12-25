const test = require("node:test");
const assert = require("node:assert");
const {splitTitle, pickPoster} = require("../src/cover");

test("only a year in brackets counts as the year", () =>
{
    assert.deepEqual(splitTitle("Heat (1995)"), {query: "Heat", year: "1995"});
    assert.deepEqual(splitTitle("Blade Runner 2049"), {query: "Blade Runner 2049"});
    assert.deepEqual(splitTitle("(1995)"), {query: "(1995)"});
});

test("the exact title wins over an earlier result", () =>
{
    const results = [{title: "Alita: The Making Of", poster_path: "/a"}, {title: "Alita: Battle Angel", poster_path: null}, {title: "Alita: Battle Angel", poster_path: "/b"}];
    assert.equal(pickPoster(results, "Alita Battle Angel"), "/b");
    assert.equal(pickPoster(results, "Alita"), "/a");
    assert.equal(pickPoster([], "Alita"), undefined);
});
