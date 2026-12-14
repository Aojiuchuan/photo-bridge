// 本地 HTTP CONNECT 代理：给 github.com 挑一个能连通的 IP。
// 起因：系统 DNS 把 github.com 解析到被阻断的地址，而 api.github.com 正常。
// 用法：node tools/net-proxy.mjs [port]
import http from 'node:http';
import net from 'node:net';

const PORT = Number(process.argv[2] || 8899);

// 按顺序尝试，第一个连上的就用
const CANDIDATES = {
  'github.com': ['140.82.112.4', '140.82.113.4', '140.82.114.4', '140.82.116.4', '20.205.243.166'],
  'api.github.com': ['20.205.243.168', '20.205.243.166', '140.82.112.6'],
  'codeload.github.com': ['140.82.112.4', '140.82.113.4'],
  'objects.githubusercontent.com': ['185.199.108.133', '185.199.109.133', '185.199.110.133'],
  'uploads.github.com': ['140.82.112.4'],
  'gist.githubusercontent.com': ['185.199.108.133'],
};

function candidatesFor(host) {
  if (CANDIDATES[host]) return CANDIDATES[host];
  return [];
}

const server = http.createServer((req, res) => {
  res.writeHead(501, { 'Content-Type': 'text/plain' });
  res.end('CONNECT only\n');
});

server.on('connect', (req, socket, head) => {
  const [host, portText] = req.url.split(':');
  const port = Number(portText || 443);
  const ips = candidatesFor(host);

  if (!ips.length) {
    socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
    return;
  }

  socket.pause();
  let index = 0;

  const attempt = () => {
    if (index >= ips.length) {
      socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
      return;
    }
    const ip = ips[index++];
    const upstream = net.connect(port, ip);
    upstream.setTimeout(6000);

    upstream.once('connect', () => {
      upstream.setTimeout(0);
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head && head.length) upstream.write(head);
      socket.pipe(upstream);
      upstream.pipe(socket);
      socket.resume();
      console.log(`  -> ${host}:${port} via ${ip}`);
    });

    upstream.once('timeout', () => {
      upstream.destroy();
      console.log(`  x  ${host} via ${ip} timeout`);
      attempt();
    });

    upstream.once('error', () => {
      attempt();
    });

    socket.once('close', () => upstream.destroy());
    upstream.once('close', () => socket.destroy());
  };

  attempt();
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`local CONNECT proxy on http://127.0.0.1:${PORT}`);
});
