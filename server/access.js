/**
 * Who may use the settings routes.
 *
 * They return and overwrite private calendar URLs and have no login, so only
 * this machine may use them, unless settings.json has
 * "settingsApi": { "allowRemote": true }.
 */

// True for a loopback socket address: 127.0.0.0/8 or ::1. A dual-stack
// server sees IPv4 clients as ::ffff:127.0.0.1.
function isLocal(address) {
  return typeof address === 'string' &&
    (address === '::1' || /^(::ffff:)?127\.\d+\.\d+\.\d+$/i.test(address));
}

// Express middleware. getSettings is called per request, so a saved change
// applies at once. Uses the socket address, not req.ip or a header, which a
// client could forge.
function localOnly(getSettings) {
  return function(req, res, next) {
    var api = getSettings().settingsApi;
    if ((api && api.allowRemote === true) || isLocal(req.socket.remoteAddress)) return next();
    res.status(403).json({ error: 'settings are only available from the server itself' });
  };
}

module.exports = { isLocal: isLocal, localOnly: localOnly };
