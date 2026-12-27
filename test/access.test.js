/**
 * Tests for who may use the settings routes. Runs the real server on a
 * temporary config, and calls it over loopback and over a LAN address.
 */

var fs = require('fs');
var http = require('http');
var net = require('net');
var os = require('os');
var path = require('path');
var spawn = require('child_process').spawn;
var access = require('../server/access');

console.log('=== Access Tests ===\n');

var SECRET = 'private-abc123';
var dir = fs.mkdtempSync(path.join(os.tmpdir(), 'liveboard-access-'));
var children = [];
var tests = [];
function test(name, fn) { tests.push({ name: name, fn: fn }); }
function assertEqual(actual, expected, msg) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(msg + ': expected ' + JSON.stringify(expected) + ', got ' + JSON.stringify(actual));
  }
}

function lanAddress() {
  var all = os.networkInterfaces();
  var found = [].concat.apply([], Object.keys(all).map(function(k) { return all[k]; }))
    .filter(function(a) { return !a.internal && (a.family === 'IPv4' || a.family === 4); })[0];
  if (!found) throw new Error('no LAN IPv4 address, so refusing remote clients cannot be tested');
  return found.address;
}

function freePort() {
  return new Promise(function(resolve) {
    var s = net.createServer().listen(0, function() {
      var port = s.address().port;
      s.close(function() { resolve(port); });
    });
  });
}

function settingsWith(settingsApi) {
  var s = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config', 'settings.default.json'), 'utf8'));
  s.calendars = [{ name: 'Test', badge: 'T', url: 'https://calendar.invalid/' + SECRET + '/basic.ics' }];
  if (settingsApi !== undefined) s.settingsApi = settingsApi;
  return s;
}

async function startServer(name, settings) {
  var config = path.join(dir, name + '.json');
  fs.writeFileSync(config, JSON.stringify(settings));
  var port = await freePort();
  var child = spawn(process.execPath, ['-r', path.join(__dirname, 'no-network.js'), path.join(__dirname, '..', 'server', 'index.js')], {
    env: Object.assign({}, process.env, { LIVEBOARD_CONFIG: config, PORT: String(port) })
  });
  children.push(child);
  await new Promise(function(resolve, reject) {
    var log = '';
    function onData(d) { log += d; if (log.indexOf('server running') !== -1) resolve(); }
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('exit', function() { reject(new Error('server exited: ' + log)); });
  });
  return { port: port, config: config };
}

function call(server, host, method, route, body, headers) {
  return new Promise(function(resolve, reject) {
    var req = http.request({
      host: host, port: server.port, method: method, path: route, timeout: 5000,
      headers: Object.assign({ 'Content-Type': 'application/json' }, headers)
    }, function(res) {
      var data = '';
      res.on('data', function(c) { data += c; });
      res.on('end', function() { resolve({ status: res.statusCode, body: data }); });
    });
    req.on('timeout', function() { req.destroy(new Error('timed out')); });
    req.on('error', reject);
    req.end(body);
  });
}

// Statuses of every settings route, called from the given address
async function statuses(server, host, settings) {
  return [
    (await call(server, host, 'GET', '/api/settings')).status,
    (await call(server, host, 'POST', '/api/settings', JSON.stringify(settings))).status
  ];
}

test('isLocal accepts only loopback addresses', function() {
  ['127.0.0.1', '127.1.2.3', '::1', '::ffff:127.0.0.1'].forEach(function(a) {
    assertEqual(access.isLocal(a), true, a);
  });
  ['192.168.1.5', '::ffff:192.168.1.5', '10.127.0.1', '::127.0.0.1', '::', 'fe80::1', '127.0.0.1.example.com', '', undefined].forEach(function(a) {
    assertEqual(access.isLocal(a), false, String(a));
  });
});

test('by default the settings routes answer localhost and refuse the LAN', async function() {
  var settings = settingsWith();
  var server = await startServer('default', settings);
  var lan = lanAddress();
  var changed = settingsWith({ allowRemote: true });

  assertEqual(await statuses(server, lan, changed), [403, 403], 'LAN');
  assertEqual(JSON.parse(fs.readFileSync(server.config, 'utf8')), settings, 'config after a refused save');
  assertEqual((await call(server, lan, 'GET', '/api/settings', null, { 'X-Forwarded-For': '127.0.0.1' })).status, 403, 'LAN with a forged header');
  assertEqual((await call(server, lan, 'GET', '/API/Settings/')).status, 403, 'LAN with another spelling');
  assertEqual((await call(server, lan, 'POST', '/api/settings', '{bad')).status, 403, 'LAN with a malformed body, refused before parsing');

  assertEqual((await call(server, lan, 'GET', '/')).status, 200, 'dashboard from the LAN');
  assertEqual((await call(server, lan, 'GET', '/status')).status, 200, 'status from the LAN');
  assertEqual(await statuses(server, '127.0.0.1', settings), [200, 200], 'localhost');

  // Turning it on applies without a restart
  assertEqual((await call(server, '127.0.0.1', 'POST', '/api/settings', JSON.stringify(changed))).status, 200, 'local save');
  assertEqual((await call(server, lan, 'GET', '/api/settings')).status, 200, 'LAN after turning it on');
});

test('no settings route returns a full calendar URL', async function() {
  var server = await startServer('masked', settingsWith());
  var shown = await call(server, '127.0.0.1', 'GET', '/api/settings');
  assertEqual(JSON.parse(shown.body).calendars[0].hasUrl, true, 'calendar listed');
  assertEqual(shown.body.indexOf(SECRET), -1, 'calendar URL in /api/settings');
  assertEqual((await call(server, '127.0.0.1', 'GET', '/api/settings/full')).status, 404, '/api/settings/full');
});

test('allowRemote: true opens them to the LAN', async function() {
  var settings = settingsWith({ allowRemote: true });
  assertEqual(await statuses(await startServer('open', settings), lanAddress(), settings), [200, 200], 'LAN');
});

test('only a literal true opens them', async function() {
  var settings = settingsWith({ allowRemote: 'false' });
  assertEqual(await statuses(await startServer('string', settings), lanAddress(), settings), [403, 403], 'LAN');
});

(async function() {
  var failed = 0;
  await Promise.all(tests.map(async function(t) {
    try { await t.fn(); console.log('✓ ' + t.name); }
    catch (e) { console.log('✗ ' + t.name + '\n  ' + e.message); failed++; }
  }));
  children.forEach(function(c) { c.kill(); });
  fs.rmSync(dir, { recursive: true, force: true });
  console.log('\n' + (tests.length - failed) + ' passed, ' + failed + ' failed');
  process.exit(failed > 0 ? 1 : 0);
})();
