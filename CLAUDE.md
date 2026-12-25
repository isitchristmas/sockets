# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

The real-time socket server for **Is It Christmas?** (isitchristmas.com). It
streams visitors' flag/mouse movements to each other and runs the chat that
happens in the browser's developer console.

It doesn't serve the website. That's the separate `web` app, usually checked
out next to this one at `../web`, which has its own `CLAUDE.md`.

## Commands

```bash
# Install dependencies
npm install

# First-time setup, then run on port 3000 (needs Redis on localhost:6379)
cp config.js.example config.js
node app.js

# More logging (1: error/warn, 2: info, 3: debug)
LOG=3 node app.js

# Run as the admin instance, which adds /dashboard?admin=<password>
IIC_ADMIN=true PORT=3001 node app.js

# Check chat and malformed input, against an in-memory Redis stand-in
npm test
```

No lint or build commands exist.

**Check which Redis you're pointed at before starting the app.** On startup,
every non-admin process deletes the shared `users` hash (`clearUsers()`), and
it writes to Redis from then on. The `production` block in a local `config.js`,
or a filled-in `.env`, can point at a real server. `node app.js` doesn't read
`.env`; `foreman start` does.

To try it with the web app, start this server, then run `web` with
`STREAMING_URLS=http://localhost:3000`, or open the page with
`?streaming=http://localhost:3000`. The client appends `/christmas` itself.

## Architecture

**Tech stack:** Node 26, Express 5, SockJS, Redis (`redis` 3.x, callback API),
EJS for the dashboard. Old-style JavaScript throughout: `var`, callbacks,
prototypes, no transpiling.

**Key files:**
- `app.js` - Startup, SockJS connection handling, all client event handlers,
  and the handlers for messages arriving from Redis
- `lib/manager.js` - Everything that touches Redis (presence, chat, bans, live
  config, analytics counters), plus outgoing Slack posts
- `lib/utils.js` - Config loading, ID generation, logger, name and text filters
- `lib/limits.js` - Rate limits for each connection, and connections per IP
- `lib/admin.js`, `views/dashboard.html` - Dashboard, only when `IIC_ADMIN=true`
- `lib/slack.js` - `POST /slack/chat`, only when Slack hooks are configured
- `lib/names.js` - List of random default names

### Rooms versus shared state

The app runs as many parallel nodes, and each process is its own "room":

- **Local to a process:** motion, clicks, scrolls, arrivals and departures. They
  go only to the other sockets in that process's `connections` object and never
  touch Redis.
- **Shared by every node, via Redis pub/sub:** chat, live config changes, and
  admin commands. A chat message is published to Redis, and each node
  (including the sender's) broadcasts it when it comes back.

### Client protocol

The browser side is inline JavaScript in `../web/views/index.html`, so protocol
changes usually need matching edits in both repos. SockJS is mounted at
`/christmas`, and the client allows only the `websocket` transport by default.

Messages are JSON objects with an `_event` field. Both sides register handlers
with a small `on(event, fn)` helper that keeps **one handler per event**; a
second `on()` replaces the first. The server ignores messages over 1000
characters and events it doesn't know.

| Event | Direction | Server handling |
|---|---|---|
| `hello` | to client | Sent on connect: assigned user (`id`, `name`), short server ID, live config |
| `arrive` | both | Rebroadcast to the room; records country, registers the user, starts the heartbeat timeout |
| `here` | both | Relayed to the client named in `to`; the client sends it in reply to an `arrive` |
| `leave` | to client | Broadcast to the room on disconnect |
| `heartbeat` | both | Echoed; refreshes the user in Redis and resets the timeout |
| `motion`, `click`, `scroll` | both | Original string rebroadcast to the room, if `id` matches the connection |
| `chat` | both | Checked against bans, repeats and `badwords`, then published to Redis |
| `recent` | both | Returns up to the last 100 chat messages, minus banned users' |
| `rename` | both | Name filtered to a limited ASCII set and 20 characters; the resulting name is sent back |
| `promote` | to server | Marks the connection as the owner if `given` matches the admin password; no reply |
| `config`, `command` | to client | Broadcast when an admin publishes to Redis |

- `rebroadcast()` forwards the sender's original string to keep motion cheap.
  `broadcast()` and `send()` serialize an object and overwrite its `_event`.
- A rejected chat message is echoed only to its sender, so it looks sent.
- The client limits its own rate (`mouse_rate`, chat, clicks, scrolls). The
  server has looser limits of its own in `lib/limits.js`, and drops anything
  over them silently. People run bots here and they should keep working, so set
  limits by what would hurt the server, not by what the website sends.
- Country comes from the client's `arrive`. Emoji paths such as
  `../emojis/<name>` in place of a country code are a tolerated easter egg, so
  don't assume a two-letter code. `utils.validCountry()` makes it a non-empty
  string of up to 50 characters with no pipes (default `US`), but doesn't check
  that it's a real country or emoji. The rebroadcast `arrive` still carries the
  client's raw value.
- Validate chat input before the `isBanned()` callback. The `try/catch` around
  event handlers doesn't cover Redis callbacks, so an error there exits the
  process.

### Redis

| Key | Type | Contents |
|---|---|---|
| `users` | hash | `deployed:serverId:userId` -> `country:transport:browser:version:os:time` |
| `system` | hash | `serverId` -> memory and load snapshot, every 5 seconds |
| `live` | hash | Saved live config; overrides the defaults at startup |
| `chat` | list | `id\|time\|name\|country\|message\|promoted`; never trimmed by the app |
| `banned` | set | Banned connection IDs; the app only reads it, so bans are added by hand |
| `connections`, `t-*`, `b-*`, `bt-*`, `reconnects:*`, `*timeouts` | counters | Anonymous analytics |

Channels: `chat` uses the same pipe-delimited format as the list; `client`,
`server` and `command` are colon-delimited. `heartbeat` is only re-subscribed to
periodically, to keep the subscriber connection active.

These are hand-rolled delimited strings read by position. When adding a field,
append it, and update every place that writes or splits the format.

Admins control running nodes by publishing from `redis-cli`, for example
`publish server chat:true` or `publish command reconnect`. The README lists the
commands and live config values.

## Configuration

`utils.config()` picks one of two sources:

- `DEPLOYMENT=env`: environment variables, listed in `example.env`
- otherwise: `config.js` (gitignored), using the block named by `NODE_ENV`
  (default `development`)

When adding a setting, update `utils.config()`, `config.js.example` and
`example.env`. `PORT` and `LOG` override either source.

Live config values changed through Redis are always **strings**, which is why
the code compares `live.chat != "true"`.

`config.js` and `.env` can hold real credentials. Don't print their values or
commit them.

## Deployment

Deploys to Heroku; `Procfile` runs `node app.js`. Git remotes point to two
Heroku apps built from this same repo:

- `iic-sockets` - the streaming servers (the `heroku` remote is the same app)
- `iic-admin` - the admin instance

After a deploy, `publish command reconnect` makes clients reconnect, and
`publish command refresh` makes them reload the page to pick up `web` changes.

## Gotchas

- SockJS is unmaintained and asks for old WebSocket packages with known
  vulnerabilities, so `overrides` in `package.json` forces newer ones. After
  changing dependencies, check that `npm audit` is clean. If it isn't, try again
  without `node_modules` and `package-lock.json`, since npm can hold on to old
  versions.
- `redis` is deliberately still 3.x. Later versions use promises instead of
  callbacks, so upgrading means rewriting most of `lib/manager.js`.
- `origin/update-packages` is an old, unmerged branch. Its `package.json` is
  behind `master` (older `ejs`, for example), so don't base upgrades on it.
- `LIVE_MOUSE_RATE` doesn't exist: with `DEPLOYMENT=env`, `mouse_rate` comes only
  from Redis, or else the client's own default.
