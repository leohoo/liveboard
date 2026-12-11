/**
 * Tests for client profile resolution
 */

var profiles = require('../server/profiles');

console.log('=== Profile Tests ===\n');

var tests = [];
function test(name, fn) { tests.push({ name: name, fn: fn }); }
function assertEqual(actual, expected, msg) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(msg + ': expected ' + JSON.stringify(expected) + ', got ' + JSON.stringify(actual));
  }
}

var settings = {
  profiles: {
    'default': { modules: ['date', 'weather'] },
    desk: { modules: ['date', 'weather', 'calendar', 'quota'] }
  }
};

test('named profile is used', function() {
  var p = profiles.resolveProfile(settings, 'desk');
  assertEqual(p.name, 'desk', 'name');
  assertEqual(p.modules, ['date', 'weather', 'calendar', 'quota'], 'modules');
});

test('missing profile name falls back to default', function() {
  assertEqual(profiles.resolveProfile(settings, undefined).modules, ['date', 'weather'], 'modules');
});

test('unknown profile name falls back to default', function() {
  var p = profiles.resolveProfile(settings, 'kitchen');
  assertEqual(p.name, 'default', 'name');
  assertEqual(p.modules, ['date', 'weather'], 'modules');
});

test('inherited object keys are not profiles', function() {
  assertEqual(profiles.resolveProfile(settings, 'toString').name, 'default', 'name');
});

test('no profiles block shows built-in modules (no quota)', function() {
  var p = profiles.resolveProfile({}, 'desk');
  assertEqual(p.modules, ['date', 'weather', 'calendar'], 'modules');
  assertEqual(profiles.hasModule(p, 'quota'), false, 'quota hidden');
});

test('empty module list is honoured, not replaced by built-ins', function() {
  var p = profiles.resolveProfile({ profiles: { 'default': { modules: [] } } }, null);
  assertEqual(p.modules, [], 'modules');
});

test('dimAfterSeconds defaults to 60', function() {
  assertEqual(profiles.resolveProfile(settings, 'desk').dimAfterSeconds, 60, 'profile without the key');
  assertEqual(profiles.resolveProfile({}, null).dimAfterSeconds, 60, 'no profiles block');
});

test('dimAfterSeconds comes from the resolved profile', function() {
  var s = { profiles: { 'default': { modules: [], dimAfterSeconds: 30 }, desk: { modules: [], dimAfterSeconds: 300 } } };
  assertEqual(profiles.resolveProfile(s, 'desk').dimAfterSeconds, 300, 'desk');
  assertEqual(profiles.resolveProfile(s, 'kitchen').dimAfterSeconds, 30, 'fallback to default');
});

test('invalid dimAfterSeconds falls back to 60', function() {
  [0, -5, '300', null, NaN].forEach(function(v) {
    var s = { profiles: { 'default': { modules: [], dimAfterSeconds: v } } };
    assertEqual(profiles.resolveProfile(s, null).dimAfterSeconds, 60, String(v));
  });
});

test('dimAfterSeconds is capped at what setTimeout can hold', function() {
  var s = { profiles: { 'default': { modules: [], dimAfterSeconds: 1e9 } } };
  assertEqual(profiles.resolveProfile(s, null).dimAfterSeconds, 2147483, 'capped');
});

var displaySettings = {
  display: { dayStart: '07:00', nightStart: '22:00', dayBrightness: 100, nightBrightness: 30 },
  profiles: {
    'default': { modules: [] },
    office: { modules: [], display: { dayStart: '08:00', nightStart: '24:00' } },
    dark: { modules: [], display: { nightBrightness: 0 } },
    broken: { modules: [], display: { dayStart: '0800', nightStart: '25:00', dayBrightness: '80', nightBrightness: 101 } }
  }
};
function displayOf(s, name) {
  return profiles.displayFor(s, profiles.resolveProfile(s, name));
}
function brightnessOf(s, name, time) {
  return profiles.brightnessAt(displayOf(s, name), time);
}

test('profile without display uses the global schedule', function() {
  assertEqual(displayOf(displaySettings, null), displaySettings.display, 'display');
});

test('profile display overrides only the keys it sets', function() {
  assertEqual(displayOf(displaySettings, 'office'),
    { dayStart: '08:00', nightStart: '24:00', dayBrightness: 100, nightBrightness: 30 }, 'display');
});

test('office 08:00-24:00 is day until midnight while default goes night at 22:00', function() {
  assertEqual(brightnessOf(displaySettings, 'office', '07:59'), 30, 'office 07:59');
  assertEqual(brightnessOf(displaySettings, 'office', '08:00'), 100, 'office 08:00');
  assertEqual(brightnessOf(displaySettings, 'office', '23:59'), 100, 'office 23:59');
  assertEqual(brightnessOf(displaySettings, 'office', '00:00'), 30, 'office 00:00');
  assertEqual(brightnessOf(displaySettings, null, '07:30'), 100, 'default 07:30');
  assertEqual(brightnessOf(displaySettings, null, '22:00'), 30, 'default 22:00');
});

test('a day that runs past midnight wraps', function() {
  var until2 = { dayStart: '08:00', nightStart: '02:00', dayBrightness: 100, nightBrightness: 30 };
  assertEqual(profiles.brightnessAt(until2, '23:30'), 100, '23:30');
  assertEqual(profiles.brightnessAt(until2, '01:59'), 100, '01:59');
  assertEqual(profiles.brightnessAt(until2, '02:00'), 30, '02:00');
  assertEqual(profiles.brightnessAt(until2, '07:59'), 30, '07:59');
  assertEqual(profiles.brightnessAt(until2, '08:00'), 100, '08:00');
  var untilMidnight = { dayStart: '08:00', nightStart: '00:00', dayBrightness: 100, nightBrightness: 30 };
  assertEqual(profiles.brightnessAt(untilMidnight, '23:59'), 100, '23:59 with nightStart 00:00');
  assertEqual(profiles.brightnessAt(untilMidnight, '00:00'), 30, '00:00 with nightStart 00:00');
  assertEqual(profiles.brightnessAt(untilMidnight, '07:59'), 30, '07:59 with nightStart 00:00');
});

test('equal dayStart and nightStart is always night', function() {
  var same = { dayStart: '08:00', nightStart: '08:00', dayBrightness: 100, nightBrightness: 30 };
  assertEqual(profiles.brightnessAt(same, '08:00'), 30, '08:00');
  assertEqual(profiles.brightnessAt(same, '12:00'), 30, '12:00');
});

test('brightness 0 is a value, not a missing one', function() {
  assertEqual(brightnessOf(displaySettings, 'dark', '23:00'), 0, 'profile night 0');
  var s = { display: { dayBrightness: 100, nightBrightness: 0 } };
  assertEqual(brightnessOf(s, null, '23:00'), 0, 'global night 0');
});

test('invalid profile display values fall back to the global ones', function() {
  assertEqual(displayOf(displaySettings, 'broken'), displaySettings.display, 'display');
});

test('missing or invalid global display falls back to built-in defaults', function() {
  var defaults = { dayStart: '07:00', nightStart: '22:00', dayBrightness: 100, nightBrightness: 30 };
  assertEqual(displayOf({}, null), defaults, 'no display block');
  assertEqual(displayOf({ display: { dayStart: 'x', nightBrightness: null } }, null), defaults, 'bad values');
});

test('a global display change reaches an already-resolved profile', function() {
  var s = JSON.parse(JSON.stringify(displaySettings));
  var office = profiles.resolveProfile(s, 'office');
  s.display.nightBrightness = 10;
  s.display.dayStart = '06:00';
  assertEqual(profiles.displayFor(s, office),
    { dayStart: '08:00', nightStart: '24:00', dayBrightness: 100, nightBrightness: 10 }, 'display');
});

test('hasModule', function() {
  var p = profiles.resolveProfile(settings, 'desk');
  assertEqual(profiles.hasModule(p, 'quota'), true, 'desk has quota');
  assertEqual(profiles.hasModule(profiles.resolveProfile(settings, null), 'quota'), false, 'default lacks quota');
});

test('returned modules are a copy', function() {
  profiles.resolveProfile(settings, 'desk').modules.push('x');
  assertEqual(settings.profiles.desk.modules.length, 4, 'settings untouched');
});

var failed = 0;
tests.forEach(function(t) {
  try {
    t.fn();
    console.log('✓ ' + t.name);
  } catch (e) {
    failed++;
    console.log('✗ ' + t.name + '\n  ' + e.message);
  }
});
console.log('\n' + (tests.length - failed) + '/' + tests.length + ' passed');
if (failed) process.exit(1);
