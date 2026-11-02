// Runs INSIDE the sandbox as Codex's stdio MCP server. Self-contained (node:
// imports only). Relays newline-delimited JSON-RPC between stdio and the hub.
// Env: JARVIS_HUB_PORT, JARVIS_HUB_SESSION.
import { connect } from 'node:net';

const port = Number(process.env.JARVIS_HUB_PORT);
const session = process.env.JARVIS_HUB_SESSION ?? '';
if (!Number.isInteger(port) || port <= 0 || session.length === 0) {
  process.exitCode = 2;
} else {
  const socket = connect({ host: '127.0.0.1', port });
  socket.once('connect', () => {
    socket.write(`${JSON.stringify({ session })}\n`);
    process.stdin.pipe(socket);
    socket.pipe(process.stdout);
  });
  const stop = () => {
    socket.destroy();
    process.exit(0);
  };
  socket.once('close', stop);
  socket.once('error', () => { process.exitCode = 1; });
  process.stdin.once('end', stop);
}
