## Real-time sockets for isitchristmas.com

This app is the socket server for flag/mouse streaming on [isitchristmas.com](https://isitchristmas.com). This server **does not run** isitchristmas.com -- for that code, see [github.com/isitchristmas/web](https://github.com/isitchristmas/web).

This service is meant to be run on a number of parallel nodes, e.g. 30 Heroku dynos or Nodejitsu drones or whatever. It's okay to run on a weak server, and each service can handle something like ~50 active users.

### Setup

* Install [Redis](https://redis.io).
* Install [Node](https://nodejs.org).

* Copy the template config file:

```bash
cp config.js.example config.js
```

* Run the app at at `http://localhost:3000`:

```bash
node app.js
```

#### Deploying to Heroku

The recommended development/deployment path for Heroku is:

* Copy the template environment to `.env` and fill it out:

```bash
cp example.env .env
```

* Test out by running the app with `foreman`, with the port you want:

```bash
foreman start -p 3000
```

* Set the env variables on Heroku (one or more at a time), for example:

```bash
heroku config:set --app=app-name VAR1=value,VAR2=value
```

There's a `Procfile` in this repo already that will run `node app.js`.

### Control Server

Every node connects to a Redis server, and the administrator with access to the Redis server can issue commands that get sent to all server nodes.

Server nodes can then send commands and config changes down to **all** connected users.

#### Commands

An admin can `publish` to a `command` channel to issue commands:

```
publish command refresh
```

Use `:`: to separate arguments:

```
publish command "blast:Testing the emergency broadcast system."
```

Commands include:

* `refresh` - Refresh browsers, using `window.location`. Useful for making client-side code deploys take effect.
* `reconnect` - Cause clients to disconnect and reconnect to the WebSockets endpoint. Useful for making server-side code deploys take effect.
* `blast` - Cause a message to appear in users' developer consoles.

#### Config changes

An admin can `publish` to either the `server` or `client` channel to affect "live" configuration.

`server` changes will be broadcast to every server and only saved there. `client` changes will be broadcast to every server and saved, and then broadcast down from each server to **all** connected clients.

Whether chat is enabled is only controlled server-side. Enable chat:

```
publish server chat:true
```

Slow chat down to one message every 5 seconds per person:

```
publish server chat_rate:5000
```

Turn off server-side rate limits, for example if they're blocking people they shouldn't:

```
publish server rate_limits:false
```

Turn them back on:

```
publish server rate_limits:true
```

Changes to the mouse rate limit need to also be seen client-side. Rate limit mouse events to one every 50ms (20 fps):

```
publish client mouse_rate:50
```

Changes are saved in Redis, so they stay in effect after a restart or deploy until you change them again.

The current state of "live" configuration is given to each client upon connecting to the server, so everyone should stay more or less in sync.

Server config values include:

* `chat`  - Enable the chat system with `true`, turn it off with anything else.
* `chat_rate` - Minimum time, in milliseconds, between chat messages from one person, after a short burst. (Defaults to 2000.)
* `rate_limits` - Set to `false` to turn off the server's message rate limits and its limit on connections per IP address. The cap on message size and the timeout for silent clients stay on. (On by default. See `lib/limits.js`.)

Client config values include:

* `mouse_rate` - Rate limit, in milliseconds, for mouse events. 50ms = 20 "frames per second", and is a good value for high traffic use.
* `heartbeat_interval` - Interval, in milliseconds, where connected clients should "heartbeat" in to tell the server they're still around.
* `death_interval` - Time, in milliseconds, to wait for a heartbeat until a connected user is forcibly disconnected. Suggested value: `60000` (1 minute).
* `ghost_duration` - Time, in milliseconds, for a "ghost" flag to stick around until it disappears. (Defaults to 2000.)
* `ghost_max` - Number of "ghost" flags someone can have on screen at a given time. (Defaults to 10.)

### License

Released under the [MIT License](LICENSE).

-- 
