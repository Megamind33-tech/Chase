const net = require('net');
const http = require('http');
const server = http.createServer((req, res) => {
  const [host, port] = (req.headers.host || '').split(':');
  const client = net.connect(port || 80, host, () => { req.pipe(client); client.pipe(res); });
  client.on('error', () => res.end());
});
server.on('connect', (req, socket) => {
  const [host, port] = req.url.split(':');
  const client = net.connect(port || 443, host, () => {
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    client.pipe(socket);
    socket.pipe(client);
  });
  client.on('error', () => socket.end());
});
server.listen(3128, () => console.log('proxy running on port 3128'));
