/**
 * Preload for servers started by tests (node -r). Every https request fails
 * at once, so tests don't load tenki.jp or a calendar host.
 */

var https = require('https');
var EventEmitter = require('events');

https.get = https.request = function() {
  var req = new EventEmitter();
  req.end = req.destroy = function() {};
  process.nextTick(function() { req.emit('error', new Error('no network in tests')); });
  return req;
};
