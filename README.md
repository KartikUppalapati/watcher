# server_template

A bare Express + Postgres server to start new projects from. It serves a hello world page styled with the Mono Bootstrap theme.

## Setup

1. Install dependencies:
   ```
   npm install
   ```
2. Create a `.env` file in the project root:
   ```
   POSTGRES_URL=postgresql://user:password@host:5432/database
   PORT=80
   ```
   `POSTGRES_URL` is required (the server throws at startup without it). `PORT` is optional and defaults to 80.
3. Start the server:
   ```
   npm start
   ```
   You should see `Server started 80!` and `Database connected!`, and the page at http://localhost.

## Layout

- `server.js`: the whole backend. Express setup, the `pg` connection pool (`con`), the 404 and error handlers, and the server start. Add routes above the "Not found" handler.
- `public/`: static files served as is.
  - `index.html`: the hello world page.
  - `css/`: theme styles (`dashboard.css` is the Mono theme, `auth.css` is for login style pages).
  - `js/`: theme scripts (`mono.js`, `custom.js`, `map.js`).
  - `plugins/`: frontend libraries (jQuery, Bootstrap, ApexCharts, DataTables, FullCalendar, Select2 and more).
  - `images/`: the favicon.
- `test/`: for tests. `server.js` exports `app` and `con`, and only starts the server and the database check when run with `node`, so a test can `require("../server")` without opening a port.

## Running queries

Use parameterized values, never string-built SQL:

```js
const getUser = async (userId) =>
{
    const QUERY = {text: "SELECT * FROM users WHERE id = $1", values: [userId]};
    return con.query(QUERY);
}
```
