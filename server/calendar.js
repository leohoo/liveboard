/**
 * Calendar parsing module
 * Parses ICS data and returns today's and tomorrow's events
 */

var ICAL = require('ical.js');

/**
 * Get the PARTSTAT of a specific attendee on a vevent (e.g. "declined", "Accepted").
 * Returns null if the vevent has no ATTENDEE entry for this email at all.
 */
function getAttendeePartstat(vevent, email) {
  if (!email) return null;
  var attendees = vevent.getAllProperties('attendee');
  var target = 'mailto:' + email.toLowerCase();
  for (var i = 0; i < attendees.length; i++) {
    var value = attendees[i].getFirstValue();
    if (typeof value === 'string' && value.toLowerCase() === target) {
      return attendees[i].getParameter('partstat') || '';
    }
  }
  return null;
}

/**
 * Whether `email` declined this vevent. PARTSTAT is compared
 * case-insensitively since it's an ICS enumerated token, not free text.
 * If the vevent has no ATTENDEE entry for `email` at all (e.g. a recurrence
 * exception that doesn't repeat the series' RSVP data), falls back to
 * `fallback` instead of assuming "not declined".
 */
function isDeclinedBy(vevent, email, fallback) {
  var partstat = getAttendeePartstat(vevent, email);
  if (partstat === null) return !!fallback;
  return partstat.toUpperCase() === 'DECLINED';
}

/**
 * Parse ICS format using ical.js and return today's and tomorrow's events
 * @param {string} icsData - Raw ICS calendar data
 * @param {string} badge - Optional badge to attach to events
 * @param {number|null} tzOffset - Timezone offset in minutes (e.g., -540 for JST)
 * @param {string|null} ownerEmail - Calendar owner's email; events they declined are hidden
 * @returns {{today: Array, tomorrow: Array}} Events for today and tomorrow
 */
function parseICS(icsData, badge, tzOffset, ownerEmail) {
  var result = { today: [], tomorrow: [] };

  // Use provided timezone or fall back to server timezone
  if (tzOffset === undefined || tzOffset === null) {
    tzOffset = new Date().getTimezoneOffset();
  }

  // Helper: get date components in client's timezone
  function toClientTime(d) {
    var utc = d.getTime() + d.getTimezoneOffset() * 60000;
    return new Date(utc - tzOffset * 60000);
  }

  // Helper: format date as YYYYMMDD in client timezone
  function dateStr(d) {
    var ct = toClientTime(d);
    return ct.getFullYear() +
      (ct.getMonth() + 1 < 10 ? '0' : '') + (ct.getMonth() + 1) +
      (ct.getDate() < 10 ? '0' : '') + ct.getDate();
  }

  // Helper: format time as HH:MM in client timezone
  function timeStr(d) {
    var ct = toClientTime(d);
    var h = ct.getHours();
    var m = ct.getMinutes();
    return (h < 10 ? '0' : '') + h + ':' + (m < 10 ? '0' : '') + m;
  }

  // Get today and tomorrow in client timezone
  var now = new Date();
  var clientNow = toClientTime(now);

  // Format today/tomorrow as YYYYMMDD strings
  var todayStr = clientNow.getFullYear() +
    (clientNow.getMonth() + 1 < 10 ? '0' : '') + (clientNow.getMonth() + 1) +
    (clientNow.getDate() < 10 ? '0' : '') + clientNow.getDate();

  var tomorrowDate = new Date(clientNow);
  tomorrowDate.setDate(tomorrowDate.getDate() + 1);
  var tomorrowStr = tomorrowDate.getFullYear() +
    (tomorrowDate.getMonth() + 1 < 10 ? '0' : '') + (tomorrowDate.getMonth() + 1) +
    (tomorrowDate.getDate() < 10 ? '0' : '') + tomorrowDate.getDate();

  // Calculate UTC timestamps for today/tomorrow boundaries in client timezone
  var todayStart = new Date(Date.UTC(clientNow.getFullYear(), clientNow.getMonth(), clientNow.getDate()) + tzOffset * 60000);
  var dayAfterStart = new Date(todayStart.getTime() + 2 * 24 * 60 * 60 * 1000);

  // Cutoff: hide events that ended more than 1 hour ago
  var hideCutoff = new Date(now.getTime() - 60 * 60 * 1000);

  // Parse with ical.js
  var jcalData = ICAL.parse(icsData);
  var vcalendar = new ICAL.Component(jcalData);
  var vevents = vcalendar.getAllSubcomponents('vevent');

  // Track recurrence exceptions (RECURRENCE-ID events) and their series masters,
  // so an exception with no RSVP data of its own can inherit the series' decline.
  var exceptions = {};
  var masters = {};
  vevents.forEach(function(vevent) {
    var recurrenceId = vevent.getFirstPropertyValue('recurrence-id');
    var uid = vevent.getFirstPropertyValue('uid');
    if (recurrenceId) {
      if (!exceptions[uid]) exceptions[uid] = {};
      exceptions[uid][recurrenceId.toString()] = vevent;
    } else {
      masters[uid] = vevent;
    }
  });

  vevents.forEach(function(vevent) {
    var recurrenceId = vevent.getFirstPropertyValue('recurrence-id');

    // Pre-filter: check if event could possibly occur today/tomorrow
    var dtstart = vevent.getFirstPropertyValue('dtstart');
    var rruleProp = vevent.getFirstProperty('rrule');

    if (!dtstart) return; // Invalid event

    var startDate = dtstart.toJSDate();

    // For recurrence exceptions (rescheduled occurrences), treat as single event
    // This handles cases where an occurrence was moved to a date outside the original RRULE
    if (recurrenceId) {
      // Check if this rescheduled event falls on today or tomorrow
      var evtDateStr = dateStr(startDate);
      var isAllDay = dtstart.isDate;

      // Skip if in the past
      if (startDate < todayStart) return;

      // Skip if the calendar owner declined this occurrence. If the
      // exception itself carries no RSVP data, inherit its series' decline
      // (the master may be absent, e.g. an orphaned exception; treat that as not declined).
      var uid = vevent.getFirstPropertyValue('uid');
      var masterDeclined = masters[uid] ? isDeclinedBy(masters[uid], ownerEmail, false) : false;
      if (isDeclinedBy(vevent, ownerEmail, masterDeclined)) return;

      var targetList = evtDateStr === todayStr ? result.today :
                       evtDateStr === tomorrowStr ? result.tomorrow : null;

      if (targetList) {
        var summary = vevent.getFirstPropertyValue('summary') || '(No title)';
        var evt = { summary: summary, allDay: isAllDay };

        // Calculate end time for hide cutoff check
        var dtend = vevent.getFirstPropertyValue('dtend');
        var endDate = dtend ? dtend.toJSDate() : startDate;

        // Skip if event ended more than 1 hour ago (only for today's events)
        if (evtDateStr === todayStr && !isAllDay && endDate < hideCutoff) {
          return;
        }

        if (badge) evt.badge = badge;
        if (!isAllDay) evt.time = timeStr(startDate);
        targetList.push(evt);
      }
      return;
    }

    // Single event (no recurrence) - skip if in the past
    if (!rruleProp) {
      if (startDate < todayStart) {
        return;
      }
    } else {
      // Recurring event - check if recurrence ended before today
      var rruleVal = rruleProp.getFirstValue();
      if (rruleVal && rruleVal.until) {
        var untilDate = rruleVal.until.toJSDate();
        if (untilDate < todayStart) {
          return; // Recurrence ended before today
        }
      }
    }

    var event = new ICAL.Event(vevent);
    var uid = event.uid;
    var summary = event.summary || '(No title)';
    var isAllDay = event.startDate.isDate;

    // Get event duration for calculating end time
    var duration = event.duration;

    // Check if recurring
    if (event.isRecurring()) {
      // Master series RSVP; a per-occurrence exception can override this below
      var seriesDeclined = isDeclinedBy(vevent, ownerEmail, false);

      // Don't pass start time - let iterator start from DTSTART
      // This preserves event times correctly
      var iter = event.iterator();
      var maxIterations = 10000; // Safety limit for infinite recurrence
      var count = 0;

      var next;
      while ((next = iter.next()) && count < maxIterations) {
        count++;
        var jsDate = next.toJSDate();

        // Skip past occurrences quickly (before today)
        if (jsDate < todayStart) continue;

        // Stop if past our range (after tomorrow)
        if (jsDate >= dayAfterStart) break;

        var occDateStr = dateStr(jsDate);

        // Check for exception (modified occurrence)
        var exceptionEvent = exceptions[uid] && exceptions[uid][next.toString()];
        var endDate;
        if (exceptionEvent) {
          // Skip if the calendar owner declined this specific occurrence.
          // If the exception itself carries no RSVP data, inherit the
          // series' declined status instead of assuming "not declined".
          if (isDeclinedBy(exceptionEvent, ownerEmail, seriesDeclined)) continue;

          // Use the modified event instead
          var exEvent = new ICAL.Event(exceptionEvent);
          summary = exEvent.summary || summary;
          jsDate = exEvent.startDate.toJSDate();
          occDateStr = dateStr(jsDate);
          isAllDay = exEvent.startDate.isDate;
          endDate = exEvent.endDate ? exEvent.endDate.toJSDate() : jsDate;
        } else {
          // Skip if the calendar owner declined the whole series
          if (seriesDeclined) continue;

          // Calculate end time from duration
          if (duration) {
            endDate = new Date(jsDate.getTime() + duration.toSeconds() * 1000);
          } else {
            endDate = jsDate; // No duration, use start time
          }
        }

        // Skip if event ended more than 1 hour ago (only for today's events)
        if (occDateStr === todayStr && !isAllDay && endDate < hideCutoff) {
          continue;
        }

        var targetList = occDateStr === todayStr ? result.today :
                         occDateStr === tomorrowStr ? result.tomorrow : null;

        if (targetList) {
          var evt = { summary: summary, allDay: isAllDay };
          if (badge) evt.badge = badge;
          if (!isAllDay) evt.time = timeStr(jsDate);
          targetList.push(evt);
        }
      }
    } else {
      // Skip if the calendar owner declined this event
      if (isDeclinedBy(vevent, ownerEmail, false)) return;

      // Single event
      var jsDate = event.startDate.toJSDate();
      var evtDateStr = dateStr(jsDate);

      // Calculate end time
      var endDate;
      if (event.endDate) {
        endDate = event.endDate.toJSDate();
      } else if (duration) {
        endDate = new Date(jsDate.getTime() + duration.toSeconds() * 1000);
      } else {
        endDate = jsDate;
      }

      // Skip if event ended more than 1 hour ago (only for today's events)
      if (evtDateStr === todayStr && !isAllDay && endDate < hideCutoff) {
        return;
      }

      var targetList = evtDateStr === todayStr ? result.today :
                       evtDateStr === tomorrowStr ? result.tomorrow : null;

      if (targetList) {
        var evt = { summary: summary, allDay: isAllDay };
        if (badge) evt.badge = badge;
        if (!isAllDay) evt.time = timeStr(jsDate);
        targetList.push(evt);
      }
    }
  });

  return result;
}

// A failing calendar is marked on the board once its data is older than this
var STALE_AFTER_MS = 30 * 60 * 1000;

/**
 * Remembers each calendar's last good ICS data, so a failed fetch doesn't
 * blank its events. The raw data is kept, not the parsed events, because
 * "today" and "tomorrow" have to be worked out again on every refresh.
 */
function createStore() {
  var lastGood = {}; // url -> { ics, at (ms), failing }

  return {
    /**
     * Events from freshly fetched data. Throws if it isn't a calendar,
     * leaving the last good data in place.
     */
    update: function(url, icsData, badge, tzOffset, ownerEmail) {
      if (icsData.indexOf('BEGIN:VCALENDAR') === -1) throw new Error('Not an ICS calendar');
      var events = parseICS(icsData, badge, tzOffset, ownerEmail);
      lastGood[url] = { ics: icsData, at: Date.now(), failing: false };
      return events;
    },

    /**
     * For a failed refresh: events from the last good data, as
     * { events, error }. Marks the calendar as failing. Never throws.
     * Without saved data both are null. If the saved data no longer parses (a
     * malformed entry is only read once its day comes), error says why.
     */
    fallback: function(url, badge, tzOffset, ownerEmail) {
      if (!Object.prototype.hasOwnProperty.call(lastGood, url)) return { events: null, error: null };
      lastGood[url].failing = true;
      try {
        return { events: parseICS(lastGood[url].ics, badge, tzOffset, ownerEmail), error: null };
      } catch (e) {
        return { events: null, error: e.message };
      }
    },

    /**
     * Which of these calendars are failing with data older than 30 minutes,
     * as [{ name, lastGood (ms) }]. One that never loaded is not listed.
     */
    stale: function(calendars) {
      return calendars.filter(function(cal) {
        var saved = Object.prototype.hasOwnProperty.call(lastGood, cal.url) && lastGood[cal.url];
        return saved && saved.failing && Date.now() - saved.at > STALE_AFTER_MS;
      }).map(function(cal) {
        return { name: cal.name || 'Calendar', lastGood: lastGood[cal.url].at };
      });
    },

    /** Forget calendars that are no longer configured. */
    retain: function(urls) {
      Object.keys(lastGood).forEach(function(url) {
        if (urls.indexOf(url) === -1) delete lastGood[url];
      });
    }
  };
}

module.exports = {
  parseICS: parseICS,
  createStore: createStore
};
