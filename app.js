var events = {};
function on(event, func) {events[event] = func;}
function noop() {};

var connections = {};

var welcome = function(connection) {
  if (!limits.connect(connection, live)) {
    log.warn("[limited] too many connections from one address");
    return connection.close();
  }

  connection._user = {
    id: utils.generateId(),
    name: utils.randomName()
    // country gets filled in on arrive
  }
  connections[connection._user.id] = connection;

  send("hello", connection, {
    user: connection._user,
    server: serverId.slice(0,6),
    live: live
  });

  // time out clients that never send anything. until they've sent 'arrive', any
  // message counts as a sign of life. after that, it takes a heartbeat.
  setUserHeartbeat(connection._user.id);

  connection.on('data', function(message) {
    if (!message) return;

    if (!limits.allow(connection, "total", live)) {
      logLimited(connection, "total");
      if (!limits.allow(connection, "dropped", live) && !connection._flooded) {
        connection._flooded = true;
        log.warn("[limited][" + connection._user.id + "] disconnecting for flooding");
        connection.close();
      }
      return;
    }

    if (!connection._arrived) setUserHeartbeat(connection._user.id);
    if (message.length > 1000) return; // 1KB limit

    try {
      var data = JSON.parse(message) || {};
      if (!limits.allow(connection, data._event, live))
        return logLimited(connection, data._event);

      (events[data._event] || noop)(connection, data, message);
    } catch (e) {
      log.error("Error parsing message - " + message);
      log.error(e);
    }
  });

  connection.on('close', function() {
    userLeft(connection._user.id, (connection._timed_out ? "timed out" : "departing"));
  });
};

// only once per connection and limit, so that a flood doesn't fill the logs too
var logLimited = function(connection, name) {
  var logged = connection._limitsLogged = connection._limitsLogged || {};
  if (logged[name]) return;
  logged[name] = true;
  log.warn("[limited][" + connection._user.id + "] " + name);
};

// send a single message to be serialized
var send = function(event, connection, object) {
  object._event = event;
  if (connection)
    connection.write(JSON.stringify(object));
}

// broadcast a single message to be serialized.
//   currently: used only by config changes and chat commands.
//   so: recipients do not need to know the sender 'id'.
var broadcast = function(event, from, object) {
  object._event = event;
  var serialized = JSON.stringify(object);
  for (id in connections) {
    if (id != from)
      connections[id].write(serialized);
  }
}

// even thinner layer, just shuttle the original message to others
//   currently: used to send sender-specific events.
//   so: the 'id' field needs to have been set by the sending client.
var rebroadcast = function(connection, data, original) {
  var from = connection._user.id;
  if (from != data.id) return;

  for (id in connections) {
    if (id != from)
      connections[id].write(original);
  }
}
var userLeft = function(id, cause) {
  delete connections[id];

  broadcast("leave", id, {id: id});
  manager.removeUser(id, cause);
}

var setUserHeartbeat = function(id) {
  if (connections[id]) {
    clearTimeout(connections[id]._heartbeat);
    connections[id]._heartbeat = setTimeout(function() {
      if (connections[id]) {
        log.info("timing out user: " + id);
        connections[id]._timed_out = true;
        connections[id].close();
      }
    }, live.death_interval);
  }
}


// events

// quickly shuttle mouse events through the system
on('motion', rebroadcast);
on('click', rebroadcast);
on('scroll', rebroadcast);

on('arrive', function(connection, data, original) {
  rebroadcast(connection, data, original);

  // country is set here, trusted henceforth
  connection._user.country = utils.validCountry(data.country);

  // register the user
  manager.addUser(connection, data, false);

  // Establish the heartbeat timeout, which needs to be constantly
  // re-cleared upon a client-sent heartbeat event to keep the connection open.
  connection._arrived = true;
  setUserHeartbeat(connection._user.id);
});

on('heartbeat', function(connection, data) {
  send('heartbeat', connections[data.id], data);
  manager.addUser(connection, data, true); // update user
  setUserHeartbeat(connection._user.id);
});

on('here', function(connection, data) {
  var to = connections[data.to];
  if (to) {
    data.country = connection._user.country;
    data.id = connection._user.id;
    send('here', to, data);
  }
});

on('rename', function(connection, data) {
  if (!data.name) return;

  var name = data.name;
  name = name.slice(0,20);
  name = utils.asciiOnly(name);
  name = name.trim();

  var rejected = (!name) || utils.rejectText(name) || utils.ownerOnly(name);
  
  // still send down the name message even if it got rejected.
  // and allow the owner to override name restrictions.
  if (!rejected || connection._user.promoted)
    connection._user.name = name;

  send('rename', connection, {name: connection._user.name});
});

// silent, no feedback given, no timing to measure
on('promote', function(connection, data) {
  if (data.given == config.admin) {
    connection._user.promoted = true;
    log.warn("[promoted][" + connection._user.id + "]");
  } else
    log.warn("[promotion attempt][" + connection._user.id + "][" + data.given + "]");
});

on('chat', function(connection, data) {
  if (live.chat != "true") return;
  // validate here: errors in the async callback below would crash the process
  if (typeof data.message != "string" || !data.message) return;
  if (!connection._user.country) return; // hasn't arrived yet

  var user = connection._user;
  var time = Date.now();

  manager.isBanned(user.id, function(answer) {
    if (answer || (data.message == connection._user.lastMessage) || utils.rejectText(data.message))
      onBannedChat(user.id, user.name, user.country, data.message);
    else
      manager.newChat(user.id, time, user.name, user.country, data.message, user.promoted);

    connection._user.lastMessage = data.message;
  });
});

// client explicitly requested the last X chat messages
on('recent', function(connection, data) {
  if (live.chat != "true") return;
  manager.recentChats(function(chats) {
    if (chats == null) return;

    send('recent', connection, {chats: chats});
  });
});


var express = require('express'),
    http = require('http'),
    sockjs = require('sockjs');

var util = require('util');
var utils = require("./lib/utils"),
    limits = require("./lib/limits"),
    env = (process.env.NODE_ENV || "development"),
    admin = (process.env.IIC_ADMIN == "true");


var config = utils.config(env),
    live = (config.live || {}),
    port = parseInt(process.env.PORT || config.port || 80);


// full server ID is 12 chars long, only first 6 shared with client
var serverId = (admin ? "admin" : utils.generateId(12)),
    log = utils.logger(serverId, config),
    manager = require("./lib/manager")(serverId, config.manager, log);


// start everything

var app = express(),
    server = http.createServer(app);

var sockets = sockjs.createServer({
  log: log,
  faye_server_options: {maxLength: limits.MAX_BYTES}
});
sockets.installHandlers(server, {prefix: '/christmas'});

// used for receiving Slack posts
app.use(express.urlencoded());

app.get('/', function(req, res) {res.send(admin ? "Admin!" : "Up!");});

// this can be used as a separate admin app
if (admin)
  require('./lib/admin')(app, config, manager);

// wipe the users clean on process start, the live ones will heartbeat in
else
  manager.clearUsers();


// if we have Slack hooks configured, wire them up in the manager
// and enable /christmas listening
if (config.slack.hooks && (config.slack.hooks.length > 0)) {
  // allows chat to post to Slack
  manager.slack = config.slack;

  // allows Slack to post to chat
  require('./lib/slack')(app, config, manager);
}


// turn on CORS
app.use(function(req, res, next) {
  res.header("Access-Control-Allow-Origin", "*");
  res.header("Access-Control-Allow-Headers", "X-Requested-With");
  next();
});

// start up express server

app.enable('trust proxy');
app.engine('.html', require('ejs').__express);
app.set('view engine', 'html');
server.listen(port, function(){
  log.warn("Express " + app.settings.env + " server listening on port " + port);
});


/****************************
 handling pub/sub events
*****************************/

// target is 'client' or 'server'
manager.onConfig = function(target, key, value) {
  log.warn("live " + target + " change: " + key + " [" + live[key] + " -> " + value + "]");
  live[key] = value;
  log.warn("live config: " + JSON.stringify(live));

  if (target == "client") {
    broadcast("config", null, {
      key: key,
      value: value
    });
  } else if (target == "server") {
    // nothing targeting server right now that requires additional events
  }
};

manager.onChat = function(id, time, name, country, message, promoted) {
  broadcast("chat", null, {
    id: id,
    time: time,
    name: name,
    country: country,
    message: message,
    promoted: promoted
  });
};

// this should only happen for someone on this server
var onBannedChat = function(id, name, country, message) {
  log.warn("[banned] [" + id + "] [" + country + "] " + name + ": " + message);
  if (connections[id]) {
    send("chat", connections[id], {
      id: id,
      name: name,
      country: country,
      message: message
    });
  }
};

manager.onCommand = function(command, args) {
  log.warn("live command: " + command + " (" + args.join(", ") + ")");
  broadcast("command", null, {
    command: command,
    arguments: args
  });
};


// get current starting configuration and wait for users
log.info("Loading config from manager, and beginning.");
manager.loadConfig(function(initLive, err) {
  if (err) {
    log.error("Couldn't load live config! Crashing myself")
    throw "Oh nooooooo";
  }

  for (var key in initLive)
    live[key] = initLive[key];
  log.info("Starting up with live config: " + JSON.stringify(live));

  sockets.on('connection', welcome);
});
