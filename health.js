// Tiny health endpoint for Render + UptimeRobot.
// Render free web services must listen on process.env.PORT; UptimeRobot
// pings this URL every 5 minutes so the service never spins down.
const http = require('http');

const PORT = parseInt(process.env.PORT || '10000', 10);

const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/plain' });
  res.end('ok');
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(new Date().toISOString(), 'health server listening on port', PORT);
});
