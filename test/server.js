// Runs the server against an in-memory Redis stand-in, on localhost only, and
// checks chat, rate limits, and the input that used to break it. Run with: npm test
const net = require('net'), { spawn } = require('child_process');
const APP = require('path').join(__dirname, '..');
const WS = require(APP + '/node_modules/faye-websocket');
const REDIS = 16399, PORT = 13999;
const wait = ms => new Promise(r => setTimeout(r, ms));

const subs = [], lists = {};
const bulk = s => `$${Buffer.byteLength('' + s)}\r\n${s}\r\n`;
const arr = a => `*${a.length}\r\n` + a.map(x => typeof x == 'number' ? `:${x}\r\n` : bulk(x)).join('');
function handle(c, a) {
  const k = a[0].toLowerCase();
  if (k == 'info') return c.write(bulk('redis_version:6.0.0\r\nloading:0\r\n'));
  if (k == 'hgetall' || k == 'smembers') return c.write('*0\r\n');
  if (k == 'subscribe') { if (!subs.some(s => s[0] == c && s[1] == a[1])) subs.push([c, a[1]]); return c.write(arr(['subscribe', a[1], 1])); }
  if (k == 'publish') { subs.filter(s => s[1] == a[1]).forEach(s => s[0].write(arr(['message', a[1], a[2]]))); return c.write(':1\r\n'); }
  if (k == 'rpush') { (lists[a[1]] = lists[a[1]] || []).push(a[2]); return c.write(':1\r\n'); }
  if (k == 'lrange') return c.write(arr(lists[a[1]] || []));
  c.write(':0\r\n');
}
const redis = net.createServer(c => {
  let buf = '';
  c.on('error', () => {});
  c.on('data', d => {
    buf += d;
    for (;;) {
      const m = /^\*(\d+)\r\n/.exec(buf);
      if (!m) return;
      let p = m[0].length; const a = [];
      for (let i = 0; i < +m[1]; i++) {
        const e = buf.indexOf('\r\n', p);
        if (e < 0) return;
        const n = +buf.slice(p + 1, e);
        if (buf.length < e + 4 + n) return;
        a.push(buf.substr(e + 2, n)); p = e + 4 + n;
      }
      buf = buf.slice(p);
      handle(c, a);
    }
  });
});

function client(ip) {
  return new Promise((resolve, reject) => {
    const w = new WS.Client(`ws://127.0.0.1:${PORT}/christmas/000/${Math.random().toString(36).slice(2)}/websocket`, null, ip ? { headers: { 'X-Forwarded-For': ip } } : {});
    const o = { log: [], closed: false, emit: (e, d) => w.send(JSON.stringify([JSON.stringify(Object.assign({ _event: e }, d))])) };
    o.arrive = country => o.emit('arrive', { id: o.id, country, browser: 'x', version: 1, os: 'y', transport: 'websocket' });
    w.on('message', m => {
      if (m.data[0] != 'a') return;
      JSON.parse(m.data.slice(1)).forEach(x => {
        x = JSON.parse(x); o.log.push(x);
        if (x._event == 'hello') { o.id = x.user.id; resolve(o); }
      });
    });
    w.on('error', reject);
    w.on('close', () => { o.closed = true; resolve(o); });
  });
}

(async () => {
  await new Promise(r => redis.listen(REDIS, '127.0.0.1', r));
  let exited = null, out = '';
  const app = spawn(process.execPath, ['app.js'], { cwd: APP, env: {
    PATH: process.env.PATH, DEPLOYMENT: 'env', NODE_ENV: 'development', LOG_LEVEL: '1', PORT: '' + PORT,
    MANAGER_HOST: '127.0.0.1', MANAGER_PORT: '' + REDIS, ADMIN_PASSWORD: 'test-only', LIVE_CHAT: 'true',
    LIVE_DEATH_INTERVAL: '60000', LIVE_HEARTBEAT_INTERVAL: '35000' } });
  app.stdout.on('data', d => out += d); app.stderr.on('data', d => out += d);
  app.on('exit', c => exited = c);
  let failed = 0;
  const check = (name, ok, extra) => { if (!ok) failed++; console.log(ok ? 'PASS' : 'FAIL', name, extra || ''); };
  try {
    await wait(2000);
    const watcher = await client(); watcher.arrive('US');
    const run = async (name, country, msg, verify, before) => {
      const c = await client();
      if (country !== 'SKIP') c.arrive(country);
      if (before) before(c);
      await wait(100); watcher.log.length = 0;
      c.emit('chat', msg); await wait(250);
      const chats = watcher.log.filter(x => x._event == 'chat');
      check(name, exited === null && verify(chats), JSON.stringify(chats.map(x => [x.country, x.message, x.promoted])));
    };
    const none = c => c.length == 0;
    const one = (country, message, promoted) => c => c.length == 1 && c[0].country == country && c[0].message == message && c[0].promoted == promoted;
    await run('normal chat', 'FR', { message: 'hi there' }, one('FR', 'hi there', ''));
    await run('promoted chat', 'US', { message: 'from owner' }, one('US', 'from owner', 'true'), c => c.emit('promote', { given: 'test-only' }));
    await run('emoji country', '../emojis/tree', { message: 'emoji' }, one('../emojis/tree', 'emoji', ''));
    await run('pipe in country (fake star)', 'US|hello|1', { message: 'real' }, one('US/hello/1', 'real', ''));
    await run('pipe in message', 'US', { message: 'a|1' }, one('US', 'a/1', ''));
    await run('missing country', undefined, { message: 'no country' }, one('US', 'no country', ''));
    await run('object country', { a: 1 }, { message: 'obj country' }, one('US', 'obj country', ''));
    await run('long country', 'x'.repeat(800), { message: 'long' }, one('x'.repeat(50), 'long', ''));
    await run('missing message', 'US', {}, none);
    await run('object message', 'US', { message: { toString: 1 } }, none);
    await run('number message', 'US', { message: 5 }, none);
    await run('chat before arrive', 'SKIP', { message: 'early' }, none);
    await run('normal chat afterwards', 'DE', { message: 'still up' }, one('DE', 'still up', ''));

    // limits. publishing to the "server" channel changes them live
    const publish = message => subs.filter(s => s[1] == 'server').forEach(s => s[0].write(arr(['message', 'server', message])));
    const count = (o, event) => o.log.filter(x => x._event == event).length;
    const burst = async (o, n, event, data) => { for (let i = 0; i < n; i++) o.emit(event, data ? data(i) : {}); await wait(300); };

    const chatty = await client(); chatty.arrive('US'); await wait(50); watcher.log.length = 0;
    await burst(chatty, 10, 'chat', i => ({ message: 'spam ' + i }));
    check('chat burst is limited to 3', count(watcher, 'chat') == 3, count(watcher, 'chat'));
    await wait(2000); await burst(chatty, 1, 'chat', () => ({ message: 'later' }));
    check('chat works again after waiting', count(watcher, 'chat') == 4);

    const curious = await client();
    await burst(curious, 10, 'recent');
    check('history requests are limited to 3', count(curious, 'recent') == 3, count(curious, 'recent'));
    await burst(curious, 10, 'promote', () => ({ given: 'wrong' })); await burst(curious, 1, 'promote', () => ({ given: 'test-only' }));
    curious.arrive('US'); await wait(50); watcher.log.length = 0; await burst(curious, 1, 'chat', () => ({ message: 'am I the owner' }));
    check('password guesses stop working after 5', watcher.log.some(x => x._event == 'chat' && !x.promoted));

    const mover = await client(); mover.arrive('US'); await wait(50); mover.arrive('FR'); await wait(50); watcher.log.length = 0;
    await burst(mover, 1, 'chat', () => ({ message: 'moved' }));
    check('a bot can change country by arriving again', watcher.log.some(x => x.message == 'moved' && x.country == 'FR'));
    watcher.log.length = 0;
    for (let i = 0; i < 100; i++) { mover.emit('motion', { id: mover.id, x: -5, y: -5, c: 'FR' }); await wait(6); }
    await wait(200);
    check('a fast bot loses no movement', count(watcher, 'motion') == 100 && !mover.closed, count(watcher, 'motion'));

    const flooder = await client();
    for (let i = 0; i < 40 && !flooder.closed; i++) await burst(flooder, 200, 'motion', () => ({ id: flooder.id })).then(() => {}, () => {});
    check('a flooder is disconnected', flooder.closed);

    const big = await client(); big.emit('chat', { message: 'x'.repeat(100 * 1024) }); await wait(300);
    check('an oversized message is refused', big.closed);

    const same = await Promise.all(Array.from({ length: 52 }, (_, i) => client('fake' + i + ', 203.0.113.9'))); await wait(300);
    check('one address gets 50 connections', same.filter(o => !o.closed).length == 50, same.filter(o => !o.closed).length);
    const other = await client('203.0.113.10'); check('another address still gets in', !!other.id && !other.closed);

    publish('rate_limits:false'); await wait(100); watcher.log.length = 0;
    await burst(chatty, 10, 'chat', i => ({ message: 'unlimited ' + i }));
    check('limits can be turned off live', count(watcher, 'chat') == 10, count(watcher, 'chat'));
    publish('rate_limits:true');

    publish('death_interval:500'); await wait(100);
    const silent = await client(), lurker = await client();
    for (let i = 0; i < 5; i++) { await wait(200); lurker.emit('hi', {}); }
    check('a silent client times out, one that sends anything does not', silent.closed && !lurker.closed);
  } catch (e) { failed++; console.log('ERROR', e.message); }
  console.log('server', exited === null ? 'still running' : 'EXITED ' + exited, '| failures:', failed);
  if (failed) console.log(out.slice(-2500));
  app.kill(); process.exit(failed ? 1 : 0);
})();
