/**
 * Client profiles: which modules (widgets) each display shows.
 *
 * settings.json:
 *   "profiles": {
 *     "default": { "modules": ["date", "weather", "calendar"] },
 *     "office":  { "modules": ["date", "weather", "meters", "calendar"],
 *                  "dimAfterSeconds": 300,
 *                  "display": { "dayStart": "08:00", "nightStart": "24:00" } }
 *   }
 *
 * A client picks its profile with /?profile=office. No profile, or an unknown
 * one, falls back to "default". Without a "profiles" block, "default" shows
 * the built-in modules, so existing setups keep working unchanged.
 *
 * "dimAfterSeconds" is how long a display stays at full brightness after a
 * touch before dimming back to the day/night level. Optional; 60 if missing
 * or not a positive number.
 *
 * "display" overrides any of the global display keys (dayStart, nightStart,
 * dayBrightness, nightBrightness) for that profile. A key that is missing or
 * invalid falls back to the global "display" block. Times are "HH:MM" up to
 * "24:00"; brightness is 0-100, where 0 is a black screen.
 */

var BUILTIN_DEFAULT = ['date', 'weather', 'calendar'];
var DIM_AFTER_DEFAULT_SECONDS = 60;
// setTimeout takes a 32-bit millisecond delay; a longer one fires at once
var DIM_AFTER_MAX_SECONDS = 2147483;

var DISPLAY_DEFAULTS = {
  dayStart: '07:00',
  nightStart: '22:00',
  dayBrightness: 100,
  nightBrightness: 30
};

function isTime(v) {
  return typeof v === 'string' && /^(([01]\d|2[0-3]):[0-5]\d|24:00)$/.test(v);
}

function isBrightness(v) {
  return typeof v === 'number' && v >= 0 && v <= 100;
}

var DISPLAY_VALID = {
  dayStart: isTime,
  nightStart: isTime,
  dayBrightness: isBrightness,
  nightBrightness: isBrightness
};

function resolveProfile(settings, name) {
  var profiles = (settings && settings.profiles) || {};
  var key = name && Object.prototype.hasOwnProperty.call(profiles, name) ? name : 'default';
  var profile = profiles[key];
  var modules = profile && Array.isArray(profile.modules) ? profile.modules : BUILTIN_DEFAULT;
  var dim = profile ? profile.dimAfterSeconds : undefined;
  var dimAfterSeconds = typeof dim === 'number' && dim > 0
    ? Math.min(dim, DIM_AFTER_MAX_SECONDS) : DIM_AFTER_DEFAULT_SECONDS;
  var display = {};
  var override = profile && profile.display;
  if (override && typeof override === 'object') {
    Object.keys(DISPLAY_VALID).forEach(function(k) {
      if (DISPLAY_VALID[k](override[k])) display[k] = override[k];
    });
  }
  return { name: key, modules: modules.slice(), dimAfterSeconds: dimAfterSeconds, display: display };
}

// The display settings a profile runs on: its own overrides, then the global
// "display" block, then the built-in defaults. Read from settings on every
// call so a change to the global block reaches already-connected clients.
function displayFor(settings, profile) {
  var global = (settings && settings.display) || {};
  var override = (profile && profile.display) || {};
  var result = {};
  Object.keys(DISPLAY_VALID).forEach(function(k) {
    if (Object.prototype.hasOwnProperty.call(override, k)) {
      result[k] = override[k];
    } else if (DISPLAY_VALID[k](global[k])) {
      result[k] = global[k];
    } else {
      result[k] = DISPLAY_DEFAULTS[k];
    }
  });
  return result;
}

// Brightness at a client-local "HH:MM": day level from dayStart up to (not
// including) nightStart, night level otherwise. A nightStart earlier than
// dayStart means the day runs past midnight (08:00-02:00, or 08:00-00:00).
function brightnessAt(display, time) {
  var isDay = display.dayStart <= display.nightStart
    ? time >= display.dayStart && time < display.nightStart
    : time >= display.dayStart || time < display.nightStart;
  return isDay ? display.dayBrightness : display.nightBrightness;
}

function hasModule(profile, moduleId) {
  return !!profile && profile.modules.indexOf(moduleId) !== -1;
}

module.exports = {
  BUILTIN_DEFAULT: BUILTIN_DEFAULT,
  DIM_AFTER_DEFAULT_SECONDS: DIM_AFTER_DEFAULT_SECONDS,
  resolveProfile: resolveProfile,
  displayFor: displayFor,
  brightnessAt: brightnessAt,
  hasModule: hasModule
};
