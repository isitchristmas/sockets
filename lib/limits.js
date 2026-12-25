// Limits on what one client can send, so that nobody can flood a server.
//
// People write bots for this site, and they're welcome. These limits are set by
// what would hurt the server, not by what the website sends, which is far less.
//
// Each limit is an allowance that refills over time. `burst` is how much can be
// used at once, and `perSecond` is how quickly it comes back. Anything over a
// limit is dropped, without telling the client.
//
// Two things can be changed on running servers, through Redis:
//   publish server rate_limits:false   turns off everything here except MAX_BYTES
//   publish server chat_rate:5000      milliseconds between chat messages

var LIMITS = {
  // every message of any kind, including flag movement
  total: {perSecond: 200, burst: 400},

  // the ones that write to Redis, get shown to everyone, or send a lot back.
  // chat's perSecond comes from chat_rate
  chat: {burst: 3},
  arrive: {perSecond: 1, burst: 5},
  heartbeat: {perSecond: 2, burst: 10},
  rename: {perSecond: 1, burst: 5},
  recent: {perSecond: 0.2, burst: 3},

  // password guesses
  promote: {perSecond: 1 / 60, burst: 5},

  // messages dropped for going over the total. running out of these means being
  // disconnected, which takes a few seconds of sending several times the limit
  dropped: {perSecond: 100, burst: 2000}
};

var CHAT_RATE = 2000;

// connections from one IP address to one server. schools and offices share one
var MAX_PER_IP = 50;

// how many connections are open from each address. never logged or stored
var addresses = {};

var addressFor = function(connection) {
  // Heroku adds the real address to the end. the client can fake the others
  var forwarded = (connection.headers || {})["x-forwarded-for"];
  return forwarded ? forwarded.split(",").pop().trim() : connection.remoteAddress;
};

module.exports = {

  // the most bytes to accept in one WebSocket message, which can hold several events
  MAX_BYTES: 64 * 1024,

  enabled: function(live) {
    return live.rate_limits != "false";
  },

  // count a new connection. returns false if its address has too many already
  connect: function(connection, live) {
    var address = "ip:" + addressFor(connection);
    var count = addresses[address] || 0;
    if (this.enabled(live) && count >= MAX_PER_IP) return false;

    addresses[address] = count + 1;
    connection.on('close', function() {
      addresses[address] -= 1;
      if (addresses[address] <= 0) delete addresses[address];
    });
    return true;
  },

  // use up some of a connection's allowance. returns false if there's none left
  allow: function(connection, name, live) {
    if (!this.enabled(live)) return true;
    if (!Object.hasOwn(LIMITS, name)) return true;

    var limit = LIMITS[name];
    var perSecond = limit.perSecond;
    if (name == "chat")
      perSecond = 1000 / (parseInt(live.chat_rate, 10) || CHAT_RATE);

    var now = Date.now();
    var used = connection._limits = connection._limits || {};
    var bucket = used[name] = used[name] || {left: limit.burst, at: now};

    bucket.left = Math.min(limit.burst, bucket.left + (perSecond * (now - bucket.at) / 1000));
    bucket.at = now;

    if (bucket.left < 1) return false;
    bucket.left -= 1;
    return true;
  }
};
