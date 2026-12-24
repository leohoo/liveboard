/* LiveBoard Client - ES5 Compatible */
(function() {
  'use strict';

  var widgetsContainer = document.getElementById('widgets');
  var statusEl = document.getElementById('status');
  var brightnessOverlay = document.getElementById('brightness-overlay');

  var eventSource = null;
  var reconnectAttempts = 0;
  var maxReconnectDelay = 30000;
  var widgets = {};
  var lastEventTime = Date.now();
  var healthCheckInterval = null;
  var CONNECTION_TIMEOUT = 45000; // 45 seconds (3x keepalive interval)

  // Auto-dim settings
  var dimTimeout = 60000; // 1 minute, until the profile's config arrives
  var serverBrightness = 100;
  var isBoosted = false; // true = 100% brightness from touch
  var dimTimer = null;

  // Server clock minus local clock, refreshed by config and keepalive.
  // Meter staleness is judged on the server's clock, and keeps advancing
  // on the local clock while disconnected.
  var serverOffset = 0;

  // Profile: from ?profile=NAME, remembered so a home-screen icon whose
  // start URL drops the query (PWA manifest start_url "/") keeps it.
  // ?profile= with an empty value clears the remembered one.
  function getProfile() {
    var match = /[?&]profile=([^&#]*)/.exec(window.location.search);
    var name = '';
    if (match) {
      try {
        name = decodeURIComponent(match[1].replace(/\+/g, ' '));
      } catch (e) {
        // Malformed escape (e.g. ?profile=%): ignore the parameter
        match = null;
      }
    }
    try {
      if (match) {
        if (name) {
          window.localStorage.setItem('liveboard.profile', name);
        } else {
          window.localStorage.removeItem('liveboard.profile');
        }
        return name;
      }
      return window.localStorage.getItem('liveboard.profile') || '';
    } catch (e) {
      // Safari private mode throws on localStorage; use the URL only
      return name;
    }
  }

  var profile = getProfile();

  // Initialize connection
  function connect() {
    if (eventSource) {
      eventSource.close();
    }
    if (healthCheckInterval) {
      clearInterval(healthCheckInterval);
    }

    setStatus('Connecting...', '');
    var tzOffset = new Date().getTimezoneOffset();
    var url = '/events?tz=' + tzOffset;
    if (profile) {
      url += '&profile=' + encodeURIComponent(profile);
    }
    eventSource = new EventSource(url);

    eventSource.onopen = function() {
      reconnectAttempts = 0;
      lastEventTime = Date.now();
      setStatus('Connected', 'connected');
      startHealthCheck();
    };

    eventSource.onerror = function() {
      if (healthCheckInterval) {
        clearInterval(healthCheckInterval);
      }
      eventSource.close();
      setStatus('Disconnected - Reconnecting...', 'error');
      scheduleReconnect();
    };

    // Handle keepalive (marks connection as alive)
    eventSource.addEventListener('keepalive', function(e) {
      lastEventTime = Date.now();
      var data = JSON.parse(e.data);
      if (data.timestamp) syncServerTime(data.timestamp);
    });

    // Handle config event
    eventSource.addEventListener('config', function(e) {
      lastEventTime = Date.now();
      var config = JSON.parse(e.data);
      if (config.serverTime) syncServerTime(config.serverTime);
      if (config.dimAfterSeconds > 0) setDimTimeout(config.dimAfterSeconds * 1000);
      renderWidgets(config.widgets);
    });

    // Handle update event
    eventSource.addEventListener('update', function(e) {
      lastEventTime = Date.now();
      var update = JSON.parse(e.data);
      updateWidget(update.id, update);
    });

    // Handle display event (brightness, etc.)
    eventSource.addEventListener('display', function(e) {
      lastEventTime = Date.now();
      var display = JSON.parse(e.data);
      if (display.brightness !== undefined) {
        setBrightness(display.brightness);
      }
    });

    // Handle reload event
    eventSource.addEventListener('reload', function(e) {
      window.location.reload(true);
    });
  }

  function syncServerTime(serverTime) {
    serverOffset = serverTime - Date.now();
  }

  function serverNow() {
    return Date.now() + serverOffset;
  }

  // Start health check to detect stale connections
  function startHealthCheck() {
    if (healthCheckInterval) {
      clearInterval(healthCheckInterval);
    }
    healthCheckInterval = setInterval(function() {
      var timeSinceLastEvent = Date.now() - lastEventTime;
      if (timeSinceLastEvent > CONNECTION_TIMEOUT) {
        console.log('Connection timeout - no events for ' + Math.round(timeSinceLastEvent / 1000) + 's');
        if (eventSource) {
          eventSource.close();
        }
        if (healthCheckInterval) {
          clearInterval(healthCheckInterval);
        }
        setStatus('Connection stale - Reconnecting...', 'error');
        scheduleReconnect();
      }
    }, 10000); // Check every 10 seconds
  }

  // Reconnect with exponential backoff
  function scheduleReconnect() {
    var delay = Math.min(1000 * Math.pow(2, reconnectAttempts), maxReconnectDelay);
    reconnectAttempts++;
    setTimeout(connect, delay);
  }

  // Update status display
  function setStatus(text, className) {
    statusEl.textContent = text;
    statusEl.className = className || '';
  }

  // Render all widgets from config
  function renderWidgets(widgetConfigs) {
    widgetsContainer.innerHTML = '';
    widgets = {};

    for (var i = 0; i < widgetConfigs.length; i++) {
      var config = widgetConfigs[i];
      var widget = createWidget(config);
      widgetsContainer.appendChild(widget);
      widgets[config.id] = widget;
    }
  }

  // Create a widget element
  function createWidget(config) {
    var widget = document.createElement('div');
    widget.className = 'widget widget-' + config.type;
    widget.id = 'widget-' + config.id;

    if (config.type === 'weather') {
      return createWeatherWidget(widget, config);
    }

    if (config.type === 'message') {
      return createMessageWidget(widget, config);
    }

    if (config.type === 'calendar') {
      return createCalendarWidget(widget, config);
    }

    if (config.type === 'date') {
      return createDateWidget(widget, config);
    }

    if (config.type === 'meters') {
      return createMetersWidget(widget, config);
    }

    var value = document.createElement('div');
    value.className = 'widget-value';
    value.textContent = config.value || '--:--:--';
    widget.appendChild(value);

    if (config.title) {
      var title = document.createElement('div');
      title.className = 'widget-title';
      title.textContent = config.title;
      widget.appendChild(title);
    }

    return widget;
  }

  // Create date widget with lunar calendar
  function createDateWidget(widget, config) {
    var value = document.createElement('div');
    value.className = 'widget-value';
    value.textContent = config.value || '--';
    widget.appendChild(value);

    var lunar = document.createElement('div');
    lunar.className = 'widget-lunar';
    lunar.textContent = config.lunar || '';
    widget.appendChild(lunar);

    return widget;
  }

  // Create message widget
  function createMessageWidget(widget, config) {
    var text = document.createElement('div');
    text.className = 'message-text';
    text.textContent = config.text || '';
    widget.appendChild(text);
    return widget;
  }

  // Create calendar widget
  function createCalendarWidget(widget, config) {
    // Today section
    var todaySection = document.createElement('div');
    todaySection.className = 'calendar-section';

    var todayTitle = document.createElement('div');
    todayTitle.className = 'calendar-title';
    todayTitle.textContent = '今日';
    todaySection.appendChild(todayTitle);

    var todayEvents = document.createElement('ul');
    todayEvents.className = 'calendar-events calendar-today-events';
    renderCalendarEvents(todayEvents, config.today || [], 'No events today');
    todaySection.appendChild(todayEvents);

    widget.appendChild(todaySection);

    // Tomorrow section
    var tomorrowSection = document.createElement('div');
    tomorrowSection.className = 'calendar-section calendar-tomorrow';

    var tomorrowTitle = document.createElement('div');
    tomorrowTitle.className = 'calendar-title';
    tomorrowTitle.textContent = '明日';
    tomorrowSection.appendChild(tomorrowTitle);

    var tomorrowEvents = document.createElement('ul');
    tomorrowEvents.className = 'calendar-events calendar-tomorrow-events';
    renderCalendarEvents(tomorrowEvents, config.tomorrow || [], 'No events tomorrow');
    tomorrowSection.appendChild(tomorrowEvents);

    widget.appendChild(tomorrowSection);

    renderCalendarFoot(widget, config.stale || []);

    return widget;
  }

  // "Work, Family as of 14:05": calendars that keep failing to load, with the
  // oldest of their last good times. No footer when there are none.
  function renderCalendarFoot(widget, stale) {
    var foot = widget.querySelector('.calendar-foot');
    if (foot) widget.removeChild(foot);
    if (stale.length === 0) return;

    var names = [];
    var oldest = stale[0].lastGood;
    for (var i = 0; i < stale.length; i++) {
      names.push(stale[i].name);
      oldest = Math.min(oldest, stale[i].lastGood);
    }
    widget.appendChild(el('div', 'calendar-foot',
      names.join(', ') + ' as of ' + formatWhen(oldest, serverNow())));
  }

  // Render calendar events list
  function renderCalendarEvents(container, events, emptyText) {
    container.innerHTML = '';

    if (events.length === 0) {
      var empty = document.createElement('li');
      empty.className = 'calendar-empty';
      empty.textContent = emptyText || 'No events';
      container.appendChild(empty);
      return;
    }

    for (var i = 0; i < events.length; i++) {
      var evt = events[i];
      var li = document.createElement('li');
      li.className = 'calendar-event';

      var time = document.createElement('span');
      time.className = 'event-time';
      time.textContent = evt.allDay ? '終日' : (evt.time || '');
      li.appendChild(time);

      var summary = document.createElement('span');
      summary.className = 'event-summary';
      summary.textContent = evt.summary || '';
      li.appendChild(summary);

      if (evt.badge) {
        var badge = document.createElement('span');
        badge.className = 'event-badge';
        badge.textContent = evt.badge;
        li.appendChild(badge);
      }

      container.appendChild(li);
    }
  }

  // Create weather widget
  function createWeatherWidget(widget, config) {
    var location = document.createElement('div');
    location.className = 'weather-location';
    location.textContent = config.location || '--';
    widget.appendChild(location);

    var temp = document.createElement('div');
    temp.className = 'weather-temp';
    temp.textContent = config.temp || '--';
    widget.appendChild(temp);

    var condition = document.createElement('div');
    condition.className = 'weather-condition';
    condition.textContent = config.condition || '--';
    widget.appendChild(condition);

    var highlow = document.createElement('div');
    highlow.className = 'weather-highlow';

    var high = document.createElement('span');
    high.className = 'weather-high';
    high.textContent = '↑ ' + (config.high || '--') + '°';
    highlow.appendChild(high);

    var low = document.createElement('span');
    low.className = 'weather-low';
    low.textContent = '↓ ' + (config.low || '--') + '°';
    highlow.appendChild(low);

    widget.appendChild(highlow);

    // Tomorrow's weather
    var tomorrowDiv = document.createElement('div');
    tomorrowDiv.className = 'weather-tomorrow';

    var tomorrowLabel = document.createElement('div');
    tomorrowLabel.className = 'weather-tomorrow-label';
    tomorrowLabel.textContent = '明日';
    tomorrowDiv.appendChild(tomorrowLabel);

    var tomorrowInfo = document.createElement('div');
    tomorrowInfo.className = 'weather-tomorrow-info';

    var tomorrowCond = document.createElement('span');
    tomorrowCond.className = 'weather-tomorrow-condition';
    tomorrowCond.textContent = (config.tomorrowCondition || '--') + ' ';
    tomorrowInfo.appendChild(tomorrowCond);

    var tomorrowHighLow = document.createElement('span');
    tomorrowHighLow.className = 'weather-tomorrow-highlow';
    tomorrowHighLow.innerHTML = '<span class="weather-high">↑' + (config.tomorrowHigh || '--') + '°</span> <span class="weather-low">↓' + (config.tomorrowLow || '--') + '°</span>';
    tomorrowInfo.appendChild(tomorrowHighLow);

    tomorrowDiv.appendChild(tomorrowInfo);
    widget.appendChild(tomorrowDiv);

    return widget;
  }

  // Meters widget: groups of "percent left" rows pushed from another machine
  function createMetersWidget(widget, config) {
    widget.metersData = config.meters || null;
    widget.metersStaleAfter = config.staleAfter || 15 * 60 * 1000;
    renderMeters(widget);
    return widget;
  }

  function pad2(n) {
    return (n < 10 ? '0' : '') + n;
  }

  var DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

  function sameDay(a, b) {
    return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() &&
           a.getDate() === b.getDate();
  }

  // "15:19" today, "Fri 22:59" within a week, "12/3 09:00" beyond
  function formatWhen(ms, nowMs) {
    var d = new Date(ms);
    var now = new Date(nowMs);
    var clock = pad2(d.getHours()) + ':' + pad2(d.getMinutes());
    if (sameDay(d, now)) return clock;
    if (Math.abs(ms - nowMs) < 6 * 24 * 3600 * 1000) return DAY_NAMES[d.getDay()] + ' ' + clock;
    return (d.getMonth() + 1) + '/' + d.getDate() + ' ' + clock;
  }

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function renderMeters(widget) {
    var data = widget.metersData;
    var now = serverNow();
    widget.innerHTML = '';

    if (!data) {
      widget.className = 'widget widget-meters';
      widget.appendChild(el('div', 'meters-waiting', 'Waiting for meters…'));
      return;
    }

    var stale = now - data.updatedAt > widget.metersStaleAfter;
    widget.className = 'widget widget-meters' + (stale ? ' stale' : '');

    var groupsEl = el('div', 'meters-groups');
    for (var i = 0; i < data.groups.length; i++) {
      var g = data.groups[i];
      var groupEl = el('div', 'meters-group');
      groupEl.appendChild(el('div', 'meters-name', g.name + ' · left'));

      if (g.status !== 'ok') {
        groupEl.appendChild(el('div', 'meters-unavailable', 'Usage unavailable'));
      }
      for (var j = 0; g.status === 'ok' && j < g.rows.length; j++) {
        var r = g.rows[j];
        var rowEl = el('div', 'meters-row');

        var line = el('div', 'meters-line');
        line.appendChild(el('span', 'meters-label', r.label));
        line.appendChild(el('span', 'meters-value', Math.round(r.percent) + '%'));
        rowEl.appendChild(line);

        var sub = el('div', 'meters-sub');
        var bar = el('span', 'meters-bar');
        var fill = el('span', 'meters-fill');
        fill.style.width = r.percent + '%';
        bar.appendChild(fill);
        sub.appendChild(bar);
        if (r.resetsAt) {
          sub.appendChild(el('span', 'meters-reset', 'resets ' + formatWhen(r.resetsAt, now)));
        }
        rowEl.appendChild(sub);
        groupEl.appendChild(rowEl);
      }
      // Notes: short label/value lines, shown even when the group is unavailable
      for (var k = 0; g.notes && k < g.notes.length; k++) {
        var n = g.notes[k];
        var noteEl = el('div', 'meters-note');
        noteEl.appendChild(el('span', 'meters-note-label', n.label));
        noteEl.appendChild(el('span', 'meters-note-value',
          n.text !== undefined ? n.text : formatWhen(n.at, now)));
        groupEl.appendChild(noteEl);
      }
      groupsEl.appendChild(groupEl);
    }
    widget.appendChild(groupsEl);

    widget.appendChild(el('div', 'meters-foot',
      (stale ? 'As of ' : 'Updated ') + formatWhen(data.updatedAt, now)));
  }

  // Re-render meters periodically so "stale" and reset times stay current,
  // including while disconnected
  setInterval(function() {
    if (widgets.meters) renderMeters(widgets.meters);
  }, 30000);

  // Update a single widget
  function updateWidget(id, data) {
    var widget = widgets[id];
    if (!widget) return;

    if (id === 'meters') {
      if (data.serverTime) syncServerTime(data.serverTime);
      widget.metersData = data.meters || null;
      if (data.staleAfter) widget.metersStaleAfter = data.staleAfter;
      renderMeters(widget);
      return;
    }

    // Calendar widget update
    if (data.today !== undefined) {
      var todayEl = widget.querySelector('.calendar-today-events');
      if (todayEl) renderCalendarEvents(todayEl, data.today, 'No events today');
    }
    if (data.tomorrow !== undefined) {
      var tomorrowEl = widget.querySelector('.calendar-tomorrow-events');
      if (tomorrowEl) renderCalendarEvents(tomorrowEl, data.tomorrow, 'No events tomorrow');
    }
    if (data.stale !== undefined) renderCalendarFoot(widget, data.stale);

    // Weather widget update
    if (data.temp !== undefined) {
      var tempEl = widget.querySelector('.weather-temp');
      if (tempEl) tempEl.textContent = data.temp;
    }
    if (data.condition !== undefined) {
      var condEl = widget.querySelector('.weather-condition');
      if (condEl) condEl.textContent = data.condition;
    }
    if (data.high !== undefined) {
      var highEl = widget.querySelector('.weather-high');
      if (highEl) highEl.textContent = '↑ ' + data.high + '°';
    }
    if (data.low !== undefined) {
      var lowEl = widget.querySelector('.weather-low');
      if (lowEl) lowEl.textContent = '↓ ' + data.low + '°';
    }
    if (data.tomorrowCondition !== undefined) {
      var tCondEl = widget.querySelector('.weather-tomorrow-condition');
      if (tCondEl) tCondEl.textContent = data.tomorrowCondition + ' ';
    }
    if (data.tomorrowHigh !== undefined || data.tomorrowLow !== undefined) {
      var tHLEl = widget.querySelector('.weather-tomorrow-highlow');
      if (tHLEl) {
        tHLEl.innerHTML = '<span class="weather-high">↑' + (data.tomorrowHigh || '--') + '°</span> <span class="weather-low">↓' + (data.tomorrowLow || '--') + '°</span>';
      }
    }

    // Text/Date widget update
    if (data.value !== undefined) {
      var valueEl = widget.querySelector('.widget-value');
      if (valueEl) {
        valueEl.textContent = data.value;
      }
    }
    if (data.lunar !== undefined) {
      var lunarEl = widget.querySelector('.widget-lunar');
      if (lunarEl) {
        lunarEl.textContent = data.lunar;
      }
    }
  }

  // Set brightness (0-100, where 100 is full brightness)
  function setBrightness(level) {
    serverBrightness = level;
    applyBrightness();
  }

  // Apply current brightness (100% if boosted, otherwise server level)
  function applyBrightness() {
    var level = isBoosted ? 100 : serverBrightness;
    var opacity = 1 - (level / 100);
    brightnessOverlay.style.opacity = opacity;
  }

  // Reset dim timer on activity - boost to 100%
  function resetDimTimer() {
    isBoosted = true;
    applyBrightness();
    if (dimTimer) {
      clearTimeout(dimTimer);
    }
    dimTimer = setTimeout(function() {
      isBoosted = false;
      applyBrightness();
      window.scrollTo(0, 0);
    }, dimTimeout);
  }

  // Profile's dim delay. If it changed while boosted (page load boosts before
  // the config arrives), restart the countdown so the new delay applies now.
  function setDimTimeout(ms) {
    if (ms === dimTimeout) {
      return;
    }
    dimTimeout = ms;
    if (isBoosted) {
      resetDimTimer();
    }
  }

  // Enter native fullscreen (Android/Chrome). Must be called from a user
  // gesture. iOS gets fullscreen from apple-mobile-web-app-capable instead,
  // and Safari 9 has no element fullscreen API, so this is a no-op there.
  function enterFullscreen() {
    var el = document.documentElement;
    var request = el.requestFullscreen || el.webkitRequestFullscreen ||
                  el.mozRequestFullScreen || el.msRequestFullscreen;
    if (!request) {
      return;
    }
    var current = document.fullscreenElement || document.webkitFullscreenElement ||
                  document.mozFullScreenElement || document.msFullscreenElement;
    if (current) {
      return;
    }
    try {
      var pending = request.call(el);
      // Prefixed variants return undefined, but modern ones return a promise
      // that REJECTS rather than throws when the request is refused - which
      // try/catch never sees. That is what hid the touchstart bug: the call
      // succeeded, the promise rejected, and nothing surfaced. Swallow it
      // deliberately instead of logging an unhandled rejection on every tap.
      // Bracket notation keeps `catch` safe as a property name on old parsers.
      if (pending && typeof pending.then === 'function') {
        pending['catch'](function() {});
      }
    } catch (e) {
      // Browser refused outright (not a user gesture, or disallowed) - ignore
    }
  }

  // Listen for touch/click to wake from dim
  document.addEventListener('click', resetDimTimer, false);
  document.addEventListener('touchstart', resetDimTimer, false);

  // Fullscreen must be requested from an "activation triggering" event.
  // touchstart is NOT one of those - Chrome allows it anyway, Gecko does not,
  // so Firefox for Android silently rejects the request. touchend qualifies.
  // Touch only: a mouse click on a desktop browser should not hijack the
  // window into fullscreen.
  document.addEventListener('touchend', function() {
    enterFullscreen();
  }, false);

  // Start dim timer
  resetDimTimer();

  // Start
  connect();
})();
