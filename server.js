// Import stuff
const pg = require('pg');
require('dotenv').config();
const http = require('http');
const path = require('path');
const express = require('express');
let initalPath = path.join(__dirname, "public");

// Check env vars (only the ones this file uses)
const missingEnvVars = ["POSTGRES_URL"].filter(name => !process.env[name]);
if (missingEnvVars.length > 0)
{
    throw new Error("Missing Environment Variable: " + missingEnvVars.join(", "));
}

// App stuff
const app = express();
app.use(express.json());
app.use(express.static(initalPath));
app.use(express.urlencoded({extended: false}));

// Jobs and the server only start when run with node, not when a test requires this file
const runningServer = require.main === module;

// Postgres setup
const con = new pg.Pool(
{
    max: 20,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 2500,
    connectionString: process.env.POSTGRES_URL,
});

// The database closing an idle connection is normal (with no listener node treats it as a crash)
con.on("error", errorWithPool =>
{
    console.log(errorWithPool.message);
});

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
    res.status(errorInRoute instanceof SyntaxError || errorInRoute.status == 400 ? 400 : 500).end();
});

// Exported for tests
module.exports = {app, con};

// Start server
if (runningServer)
{
    const port = process.env.PORT || 80;
    http.createServer(app).listen(port);
    console.log("Server started " + port + "!");
}

// Check database
if (runningServer) con.connect((err, connection) =>
{
    if (err)
    {
        console.log(err.message);
    }
    else
    {
        console.log("Database connected!");
        connection.release();
    }
});
