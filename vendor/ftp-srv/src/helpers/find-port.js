/**
 * Listens on the next free port of a range (changed from the original, which
 * looked at five ports only, and closed the port it found before listening on
 * it again: another client could take it in between, and PASV was never
 * answered).
 */
const errors = require('../errors');

const MAX_PORT = 65535;
/** In use, or reserved by the system (Windows keeps whole ranges for Hyper-V). */
const TRY_NEXT = ['EADDRINUSE', 'EACCES'];

function listenOn(server, port, host) {
  return new Promise((resolve, reject) => {
    const onError = (err) => {
      server.removeListener('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.removeListener('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });
}

/**
 * Returns listen(server): resolves with the port once the server listens.
 * Successive calls go through the range in turn, each port tried once.
 */
function portRangeListener(host, portMin, portMax = MAX_PORT) {
  const min = portMin;
  const max = Math.max(min, Math.min(portMax, MAX_PORT));
  let next = min;

  return async (server) => {
    for (let left = max - min + 1; left > 0; left--) {
      const port = next;
      next = port >= max ? min : port + 1;
      try {
        await listenOn(server, port, host);
        return port;
      } catch (err) {
        if (!TRY_NEXT.includes(err.code)) throw err;
      }
    }
    throw new errors.ConnectorError('No free passive port', 425);
  };
}

module.exports = {portRangeListener};
