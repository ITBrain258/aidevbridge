// The test host of the window run: SSH commands of the run itself, a local
// proxy that can lose the connection, and the entries the app writes into
// this computer's `known_hosts`.
import { execFile } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { connect, createServer } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";

/** Runs one line on the host and gives its output.
 * @param {{ host: string, user: string, key: string }} account
 * @returns {(line: string) => Promise<string>} */
export function sshTo({ host, user, key }) {
  const options = ["BatchMode=yes", "ConnectTimeout=8", "IdentitiesOnly=yes", "StrictHostKeyChecking=yes", "UpdateHostKeys=no"];
  const args = ["-i", key, ...options.flatMap((option) => ["-o", option]), `${user}@${host}`];
  return (line) =>
    new Promise((done, fail) =>
      execFile("ssh", [...args, line], { encoding: "utf8" }, (error, stdout, stderr) =>
        error ? fail(new Error(`on the host: ${line}\n${stderr || error.message}`)) : done(stdout.trim()),
      ),
    );
}

/** Port 22 of the host behind a port of this computer. The app then knows
 * the host under a name of its own, `[127.0.0.1]:<port>`. `cut` ends every
 * connection and lets no new one through until `restore`.
 * @param {string} host */
export async function startProxy(host) {
  /** @type {Set<import("node:net").Socket>} */
  const sockets = new Set();
  let up = true;
  const server = createServer((client) => {
    if (!up) return void client.destroy();
    const upstream = connect(22, host);
    for (const [socket, other] of [[client, upstream], [upstream, client]]) {
      sockets.add(socket);
      socket.on("error", () => {});
      socket.on("close", () => {
        sockets.delete(socket);
        other.destroy();
      });
    }
    client.pipe(upstream);
    upstream.pipe(client);
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", () => done(undefined)));
  const address = /** @type {import("node:net").AddressInfo} */ (server.address());
  const cut = () => {
    up = false;
    for (const socket of sockets) socket.destroy();
  };
  return {
    port: address.port,
    cut,
    restore() {
      up = true;
    },
    close() {
      cut();
      server.close();
    },
  };
}

/** The app reads and writes the real `~/.ssh/known_hosts`; no test variable
 * moves it. The run adds only entries for its own proxy ports. `restore`
 * takes exactly these out again and keeps a line that somebody else added
 * in the meantime.
 * @param {number[]} ports */
export function guardKnownHosts(ports) {
  const path = join(homedir(), ".ssh", "known_hosts");
  const old = `${path}.old`;
  const read = (/** @type {string} */ file) => (existsSync(file) ? readFileSync(file) : null);
  const before = read(path);
  const oldBefore = read(old);
  const own = (/** @type {string} */ line) => ports.some((port) => line.startsWith(`[127.0.0.1]:${port} `));
  const lines = () => (read(path)?.toString("latin1") ?? "").split("\n");
  return {
    /** The run's own entries. */
    entries: () => lines().filter(own),
    /** Puts another key into the run's own entries for this port.
     * @param {number} port @param {string} keyLine type and base64 */
    replaceKey(port, keyLine) {
      const start = `[127.0.0.1]:${port} `;
      writeFileSync(path, lines().map((line) => (line.startsWith(start) ? start + keyLine : line)).join("\n"), "latin1");
    },
    restore() {
      const rest = Buffer.from(lines().filter((line) => !own(line)).join("\n"), "latin1");
      // The app ends a last line that had no line end before it adds its own.
      const untouched = before !== null && rest.toString("latin1").trimEnd() === before.toString("latin1").trimEnd();
      if (untouched) writeFileSync(path, before);
      else if (read(path) !== null) writeFileSync(path, rest);
      // `known_hosts.old` is the app's copy from before a removal. If it
      // holds one of the run's entries, the run wrote it.
      const oldNow = read(old)?.toString("latin1") ?? "";
      if (oldNow.split("\n").some(own) && oldBefore !== null) writeFileSync(old, oldBefore);
      return untouched;
    },
  };
}
