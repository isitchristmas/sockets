// Runs the server against an in-memory Redis stand-in, on localhost only, and
// checks chat and the input that used to break it. Run with: npm test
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

function client() {
  return new Promise((resolve, reject) => {
    const w = new WS.Client(`ws://127.0.0.1:${PORT}/christmas/000/${Math.random().toString(36).slice(2)}/websocket`);
    const o = { log: [], emit: (e, d) => w.send(JSON.stringify([JSON.stringify(Object.assign({ _event: e }, d))])) };
    o.arrive = country => o.emit('arrive', { id: o.id, country, browser: 'x', version: 1, os: 'y', transport: 'websocket' });
    w.on('message', m => {
      if (m.data[0] != 'a') return;
      JSON.parse(m.data.slice(1)).forEach(x => {
        x = JSON.parse(x); o.log.push(x);
        if (x._event == 'hello') { o.id = x.user.id; resolve(o); }
      });
    });
    w.on('error', reject);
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
  } catch (e) { failed++; console.log('ERROR', e.message); }
  console.log('server', exited === null ? 'still running' : 'EXITED ' + exited, '| failures:', failed);
  if (failed) console.log(out.slice(-2500));
  app.kill(); process.exit(failed ? 1 : 0);
})();
