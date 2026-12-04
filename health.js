// Tiny health endpoint for Render + UptimeRobot.
// Render free web services must listen on process.env.PORT; UptimeRobot
// pings this URL every 5 minutes so the service never spins down.
//
// Diagnostic route: GET /tcp-test
//   Runs a raw TCP net.connect FROM THIS INSTANCE to the Minecraft server
//   targets and reports connected / timeout / error for each. Used to tell
//   an IP-level block (TCP itself fails) apart from a handshake-level block
//   (TCP connects, Minecraft login stalls).
const http = require('http');
const net = require('net');

const PORT = parseInt(process.env.PORT || '10000', 10);

function tcpTest(host, port, timeoutMs) {
  return new Promise((resolve) => {
    const started = Date.now();
    let done = false;
    const finish = (result, extra) => {
      if (done) return;
      done = true;
      try { sock.destroy(); } catch (e) {}
      resolve({ host, port, result, ms: Date.now() - started, ...(extra || {}) });
    };
    const sock = net.connect({ host, port });
    sock.setTimeout(timeoutMs);
    sock.once('connect', () => finish('connected'));
    sock.once('timeout', () => finish('timeout'));
    sock.once('error', (e) => finish('error', { code: e.code || e.message }));
  });
}

const server = http.createServer(async (req, res) => {
  if (req.url && req.url.startsWith('/tcp-test')) {
    const targets = [];
    const envHost = process.env.SERVER_HOST;
    const envPort = parseInt(process.env.SERVER_PORT || '16330', 10);
    if (envHost) targets.push([envHost, envPort]);
    if (envHost !== 'bosscitybd.aternos.me') targets.push(['bosscitybd.aternos.me', 16330]);
    const results = [];
    for (const [h, p] of targets) {
      results.push(await tcpTest(h, p, 8000));
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ from: 'render-instance', at: new Date().toISOString(), results }, null, 2));
    return;
  }
  res.writeHead(200, { 'Content-Type': 'text/plain' });
  res.end('ok');
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(new Date().toISOString(), 'health server listening on port', PORT);
});
