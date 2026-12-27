var express = require('express');
var path = require('path');
var https = require('https');
var fs = require('fs');
var Lunar = require('lunar-javascript').Lunar;
var calendar = require('./calendar');
var timezone = require('./timezone');
var weather = require('./weather');
var profiles = require('./profiles');
var meters = require('./meters');
var access = require('./access');

var app = express();
var PORT = process.env.PORT || 3000;

// Config file path
var CONFIG_PATH = process.env.LIVEBOARD_CONFIG || path.join(__dirname, '..', 'config', 'settings.json');
var CONFIG_DEFAULT_PATH = path.join(__dirname, '..', 'config', 'settings.default.json');

// Load settings
function loadSettings() {
  try {
    if (!fs.existsSync(CONFIG_PATH)) {
      fs.copyFileSync(CONFIG_DEFAULT_PATH, CONFIG_PATH);
    }
    return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  } catch (e) {
    console.error('Error loading settings:', e);
    return JSON.parse(fs.readFileSync(CONFIG_DEFAULT_PATH, 'utf8'));
  }
}

// Save settings
function saveSettings(settings) {
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(settings, null, 2));
}

var settings = loadSettings();

// Serve static files from client directory
app.use(express.static(path.join(__dirname, '..', 'client')));
// Before the body parser, so a refused request's body is never parsed
app.use('/api/settings', access.localOnly(function() { return settings; }));
app.use(express.json());

// Store connected clients
var clients = [];

// Client timezone offset (minutes from UTC, e.g., -540 for JST)
var clientTzOffset = null;

// Weather data cache
var weatherData = {
  temp: '--',
  high: '--',
  low: '--',
  condition: '--',
  tomorrowHigh: '--',
  tomorrowLow: '--',
  tomorrowCondition: '--',
  location: settings.weather.location
};

// Calendar data cache
var calendarEvents = { today: [], tomorrow: [] };
var calendarStore = calendar.createStore();

// Give up on a calendar request after this long without receiving anything.
// Not a limit on the whole download: a large calendar may take longer.
var CALENDAR_IDLE_TIMEOUT_MS = 30 * 1000;

// Latest pushed meters (in memory; the pusher resends on its own schedule)
var meterStore = meters.createStore();
var METERS_STALE_DEFAULT_MINUTES = 15;

function metersUpdate() {
  var cfg = settings.meters || {};
  var minutes = typeof cfg.staleAfterMinutes === 'number' && cfg.staleAfterMinutes > 0
    ? cfg.staleAfterMinutes : METERS_STALE_DEFAULT_MINUTES;
  return {
    id: 'meters',
    meters: meterStore.get(),
    staleAfter: minutes * 60 * 1000,
    serverTime: Date.now()
  };
}

// Calculate a profile's current brightness from its schedule (using client timezone)
function getCurrentBrightness(profile) {
  var now = timezone.toClientTime(new Date(), clientTzOffset);

  var currentTime = (now.getHours() < 10 ? '0' : '') + now.getHours() + ':' +
                    (now.getMinutes() < 10 ? '0' : '') + now.getMinutes();

  return profiles.brightnessAt(profiles.displayFor(settings, profile), currentTime);
}

// Broadcast brightness to all clients
function broadcastBrightness() {
  var deadClients = [];
  clients.forEach(function(client) {
    if (!sendEvent(client.res, 'display', { brightness: getCurrentBrightness(client.profile) })) {
      deadClients.push(client.id);
    }
  });
  if (deadClients.length > 0) {
    clients = clients.filter(function(c) { return deadClients.indexOf(c.id) === -1; });
    console.log('Removed', deadClients.length, 'dead client(s) - Total clients:', clients.length);
  }
}

// Extract the calendar's identity from a Google Calendar private ICS URL
// (https://calendar.google.com/calendar/ical/<id>/private-<hash>/basic.ics).
// <id> is used to match this calendar's own RSVP (ATTENDEE PARTSTAT) on each
// event, so declined events can be hidden. Returns null if <id> isn't
// present (no RSVP filtering applies in that case).
function extractOwnerEmail(url) {
  var match = url && url.match(/\/ical\/([^/]+)/);
  if (!match) return null;
  var decoded = decodeURIComponent(match[1]);
  return decoded.indexOf('@') !== -1 ? decoded : null;
}

// Fetch calendar events from all configured calendars
function fetchCalendar() {
  var configured = settings.calendars;
  var calendars = (configured || []).filter(function(cal) { return cal.url; });

  calendarStore.retain(calendars.map(function(cal) { return cal.url; }));

  if (calendars.length === 0) {
    console.log('No calendars configured');
    finishCalendarUpdate({ today: [], tomorrow: [] });
    return;
  }

  // Saving settings starts a new refresh. One still waiting for the old
  // calendar list must not put removed calendars back.
  function superseded() {
    return settings.calendars !== configured;
  }

  var pending = calendars.length;
  var allEvents = { today: [], tomorrow: [] };

  calendars.forEach(function(cal) {
    var ownerEmail = extractOwnerEmail(cal.url);
    var finished = false;

    function finish(events) {
      if (finished) return;
      finished = true;
      if (events) {
        allEvents.today = allEvents.today.concat(events.today);
        allEvents.tomorrow = allEvents.tomorrow.concat(events.tomorrow);
      }
      pending--;
      if (pending === 0) {
        finishCalendarUpdate(allEvents);
      }
    }

    // Keep showing the calendar's last good events when a refresh fails
    function fail(kind, detail) {
      if (finished || superseded()) return;
      var saved = calendarStore.fallback(cal.url, cal.badge, clientTzOffset, ownerEmail);
      var outcome = saved.events ? '- using last good data'
        : saved.error ? '- last good data no longer parses: ' + saved.error
        : '- no earlier data';
      console.error('Calendar ' + kind + ' error (' + cal.name + '):', detail, outcome);
      finish(saved.events);
    }

    var request = https.get(cal.url, { timeout: CALENDAR_IDLE_TIMEOUT_MS }, function(res) {
      if (res.statusCode !== 200) {
        res.resume();
        fail('fetch', 'HTTP ' + res.statusCode);
        return;
      }

      res.setEncoding('utf8');
      var icsData = '';
      res.on('data', function(chunk) { icsData += chunk; });
      res.on('error', function(e) { fail('fetch', e.message); });
      res.on('end', function() {
        if (superseded()) return;
        var events;
        try {
          events = calendarStore.update(cal.url, icsData, cal.badge, clientTzOffset, ownerEmail);
        } catch (e) {
          fail('parse', e.message);
          return;
        }
        finish(events);
      });
    });
    request.on('error', function(e) { fail('fetch', e.message); });
    request.on('timeout', function() {
      request.destroy(new Error('no data for ' + CALENDAR_IDLE_TIMEOUT_MS / 1000 + ' seconds'));
    });
  });
}

// Finish calendar update - dedupe, sort, broadcast
function finishCalendarUpdate(allEvents) {
  // Deduplicate and merge badges from different calendars
  var dedupe = function(events) {
    var seen = {};
    var result = [];
    events.forEach(function(evt) {
      var key = (evt.time || 'allday') + '|' + evt.summary;
      if (seen[key]) {
        // Merge badge if not already included
        if (evt.badge && seen[key].badge.indexOf(evt.badge) === -1) {
          seen[key].badge = seen[key].badge + '·' + evt.badge;
        }
      } else {
        var merged = { summary: evt.summary, allDay: evt.allDay };
        if (evt.time) merged.time = evt.time;
        merged.badge = evt.badge || '';
        seen[key] = merged;
        result.push(merged);
      }
    });
    return result;
  };
  allEvents.today = dedupe(allEvents.today);
  allEvents.tomorrow = dedupe(allEvents.tomorrow);

  // Sort
  var sortFn = function(a, b) {
    if (a.allDay && !b.allDay) return -1;
    if (!a.allDay && b.allDay) return 1;
    if (a.time && b.time) return a.time.localeCompare(b.time);
    return 0;
  };
  allEvents.today.sort(sortFn);
  allEvents.tomorrow.sort(sortFn);

  calendarEvents = allEvents;
  console.log('Calendar updated:', calendarEvents.today.length, 'today,', calendarEvents.tomorrow.length, 'tomorrow');
  broadcastCalendar();
}

// Send an event to every client whose profile includes moduleId, dropping dead ones
function broadcastToModule(moduleId, event, data) {
  var deadClients = [];
  clients.forEach(function(client) {
    if (!profiles.hasModule(client.profile, moduleId)) return;
    if (!sendEvent(client.res, event, data)) {
      deadClients.push(client.id);
    }
  });
  if (deadClients.length > 0) {
    clients = clients.filter(function(c) { return deadClients.indexOf(c.id) === -1; });
    console.log('Removed', deadClients.length, 'dead client(s) - Total clients:', clients.length);
  }
}

function calendarUpdate() {
  return {
    id: 'calendar',
    today: calendarEvents.today,
    tomorrow: calendarEvents.tomorrow,
    stale: calendarStore.stale(settings.calendars || [])
  };
}

// Broadcast calendar to clients showing it
function broadcastCalendar() {
  broadcastToModule('calendar', 'update', calendarUpdate());
}

// Fetch weather from tenki.jp
function fetchWeather() {
  var tenkiPath = settings.weather.tenkiPath;

  weather.fetchForecast(tenkiPath, function(data) {
    if (data) {
      if (data.high) weatherData.high = data.high;
      if (data.low) weatherData.low = data.low;
      if (data.condition) weatherData.condition = data.condition;
      if (data.tomorrowHigh) weatherData.tomorrowHigh = data.tomorrowHigh;
      if (data.tomorrowLow) weatherData.tomorrowLow = data.tomorrowLow;
      if (data.tomorrowCondition) weatherData.tomorrowCondition = data.tomorrowCondition;
    }

    // Fetch hourly temperature for current temp
    weather.fetchHourlyTemp(tenkiPath, function(currentTemp) {
      if (currentTemp !== null) {
        weatherData.temp = String(currentTemp);
      } else if (data && data.high) {
        // Fallback to high temp if hourly fetch fails
        weatherData.temp = data.high;
      }

      console.log('Weather updated:', weatherData);
      broadcastWeather();
    });
  });
}

function weatherUpdate() {
  return {
    id: 'weather',
    temp: weatherData.temp,
    high: weatherData.high,
    low: weatherData.low,
    condition: weatherData.condition,
    tomorrowHigh: weatherData.tomorrowHigh,
    tomorrowLow: weatherData.tomorrowLow,
    tomorrowCondition: weatherData.tomorrowCondition,
    location: weatherData.location
  };
}

// Broadcast weather to clients showing it
function broadcastWeather() {
  broadcastToModule('weather', 'update', weatherUpdate());
}

// SSE endpoint
app.get('/events', function(req, res) {
  // Set SSE headers
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no'); // Disable nginx buffering
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.flushHeaders();

  // Capture client timezone offset
  var tz = req.query.tz;
  if (tz !== undefined && clientTzOffset === null) {
    clientTzOffset = parseInt(tz, 10);
    console.log('Client timezone offset:', clientTzOffset, 'minutes (UTC' + (clientTzOffset <= 0 ? '+' : '-') + Math.abs(clientTzOffset / 60) + ')');
    // Start calendar fetching now that we have timezone
    startCalendarFetching();
  }

  // Add client to list. The profile decides which modules it receives.
  var clientId = Date.now();
  var profile = profiles.resolveProfile(settings, req.query.profile);
  var client = { id: clientId, res: res, profile: profile };
  clients.push(client);
  console.log('Client connected:', clientId, '(profile ' + profile.name + ') - Total clients:', clients.length);

  // Send initial config: the profile's modules, in the profile's order
  var allWidgets = {
    date: { id: 'date', type: 'date', value: '' },
    weather: Object.assign({ type: 'weather' }, weatherUpdate()),
    calendar: Object.assign({ type: 'calendar' }, calendarUpdate()),
    meters: Object.assign({ type: 'meters' }, metersUpdate())
  };
  sendEvent(res, 'config', {
    layout: 'single',
    serverTime: Date.now(),
    dimAfterSeconds: profile.dimAfterSeconds,
    widgets: profile.modules
      .filter(function(id) { return Object.prototype.hasOwnProperty.call(allWidgets, id); })
      .map(function(id) { return allWidgets[id]; })
  });

  // Send immediate date update
  if (profiles.hasModule(profile, 'date')) {
    sendDateUpdate(res);
  }

  // Send current weather
  if (profiles.hasModule(profile, 'weather')) {
    sendEvent(res, 'update', weatherUpdate());
  }

  // Send current brightness
  sendEvent(res, 'display', { brightness: getCurrentBrightness(profile) });

  // Keepalive every 15 seconds (Safari timeout prevention)
  var keepaliveInterval = setInterval(function() {
    try {
      sendEvent(res, 'keepalive', { timestamp: Date.now() });
    } catch (e) {
      console.error('Keepalive error for client', clientId, ':', e.message);
      clearInterval(keepaliveInterval);
      clients = clients.filter(function(c) { return c.id !== clientId; });
    }
  }, 15000);

  // Clean up on disconnect
  req.on('close', function() {
    clearInterval(keepaliveInterval);
    clients = clients.filter(function(c) { return c.id !== clientId; });
    console.log('Client disconnected:', clientId, '- Total clients:', clients.length);
  });
});

// Receive meters from a pusher (see server/meters.js for the format).
// Off unless settings.json enables it: there is no auth, so only turn it
// on where the LAN is trusted.
app.post('/api/push/meters', function(req, res) {
  if (!settings.meters || settings.meters.push !== true) {
    return res.status(404).json({ error: 'meters push is disabled' });
  }
  var result = meterStore.push(req.body);
  if (result.error) {
    return res.status(result.status).json({ error: result.error });
  }
  broadcastToModule('meters', 'update', metersUpdate());
  res.json({ success: true });
});

// Health check
app.get('/status', function(req, res) {
  res.json({
    status: 'ok',
    clients: clients.length,
    uptime: process.uptime()
  });
});

// Force all clients to reload
app.post('/reload', function(req, res) {
  var reloaded = 0;
  var deadClients = [];
  clients.forEach(function(client) {
    if (sendEvent(client.res, 'reload', {})) {
      reloaded++;
    } else {
      deadClients.push(client.id);
    }
  });
  if (deadClients.length > 0) {
    clients = clients.filter(function(c) { return deadClients.indexOf(c.id) === -1; });
  }
  res.json({ reloaded: reloaded, failed: deadClients.length });
});

// Get settings (hide sensitive calendar URLs partially)
app.get('/api/settings', function(req, res) {
  var safeSettings = JSON.parse(JSON.stringify(settings));
  // Mask calendar URLs for display
  if (safeSettings.calendars) {
    safeSettings.calendars = safeSettings.calendars.map(function(cal) {
      return {
        name: cal.name,
        hasUrl: !!cal.url,
        url: cal.url ? '••••••••' + cal.url.slice(-20) : ''
      };
    });
  }
  res.json(safeSettings);
});

// Get full settings (for admin page editing)
app.get('/api/settings/full', function(req, res) {
  res.json(settings);
});

// Update settings
app.post('/api/settings', function(req, res) {
  try {
    var newSettings = req.body;

    // Validate structure
    if (!Array.isArray(newSettings.calendars) || !newSettings.weather || !newSettings.display) {
      return res.status(400).json({ error: 'Invalid settings structure' });
    }

    // Update settings
    var profilesChanged = JSON.stringify(settings.profiles) !== JSON.stringify(newSettings.profiles);
    settings = newSettings;
    saveSettings(settings);

    // Widgets are chosen at connect time, so clients must reconnect to pick up profile changes
    if (profilesChanged) {
      clients.forEach(function(client) { sendEvent(client.res, 'reload', {}); });
    }

    // Update weather location display
    weatherData.location = settings.weather.location;

    // Refetch data with new settings
    fetchWeather();
    fetchCalendar();

    // Update brightness immediately
    broadcastBrightness();

    // Re-send meters so a changed staleness threshold applies now
    broadcastToModule('meters', 'update', metersUpdate());

    res.json({ success: true });
  } catch (e) {
    console.error('Error saving settings:', e);
    res.status(500).json({ error: 'Failed to save settings' });
  }
});

// Helper: Send SSE event (returns false on error)
function sendEvent(res, event, data) {
  try {
    res.write('event: ' + event + '\n');
    res.write('data: ' + JSON.stringify(data) + '\n\n');
    return true;
  } catch (e) {
    return false;
  }
}

// Helper: Send date update (using client timezone)
function sendDateUpdate(res) {
  var now = timezone.toClientTime(new Date(), clientTzOffset);
  var dateStr = timezone.formatDateJapanese(now);

  // Get lunar date (simplified Chinese)
  var lunar = Lunar.fromDate(now);
  var lunarStr = '农历 ' + lunar.getMonthInChinese() + '月' + lunar.getDayInChinese();

  var update = {
    id: 'date',
    value: dateStr,
    lunar: lunarStr
  };
  sendEvent(res, 'update', update);
}

// Broadcast date to all clients every minute
setInterval(function() {
  var deadClients = [];
  clients.forEach(function(client) {
    if (!profiles.hasModule(client.profile, 'date')) return;
    try {
      sendDateUpdate(client.res);
    } catch (e) {
      deadClients.push(client.id);
    }
  });
  if (deadClients.length > 0) {
    clients = clients.filter(function(c) { return deadClients.indexOf(c.id) === -1; });
    console.log('Removed', deadClients.length, 'dead client(s) from date update - Total clients:', clients.length);
  }
}, 60000);

// Check brightness every minute (day/night transitions)
setInterval(broadcastBrightness, 60000);

// Fetch weather every 10 minutes
fetchWeather();
setInterval(fetchWeather, 10 * 60 * 1000);

// Fetch calendar every 5 minutes (wait for first client to get timezone)
var calendarInterval = null;
function startCalendarFetching() {
  if (calendarInterval) return; // Already started
  fetchCalendar();
  calendarInterval = setInterval(fetchCalendar, 5 * 60 * 1000);
}

app.listen(PORT, function() {
  console.log('LiveBoard server running on http://localhost:' + PORT);
});
