// The test host of the window run: SSH commands of the run itself, a local
// proxy that can lose the connection, and the two host files in the run's
// temporary folder.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { connect, createServer } from "node:net";
import { isAbsolute, join } from "node:path";
import { promisify } from "node:util";

/** The helper connects directly with the verified key supplied by the tester.
 * The app connects through proxies and learns their keys separately.
 * @param {string} dir @param {string} host @param {string} key */
export function helperKnownHosts(dir, host, key) {
  const file = join(dir, "helper_known_hosts");
  writeFileSync(file, `${host} ssh-ed25519 ${key}\n`, { flag: "wx" });
  return file;
}

/** Runs one line on the host and gives its output.
 * @param {{ host: string, user: string, key: string }} account @param {string} knownHosts
 * @param {(file: string, args: string[], options: { encoding: "utf8", timeout: number, windowsHide: boolean }) => Promise<{stdout: string}>} [execute]
 * @returns {(line: string) => Promise<string>} */
export function sshTo({ host, user, key }, knownHosts, execute = promisify(execFile)) {
  const options = [
    "BatchMode=yes", "ConnectTimeout=8", "IdentitiesOnly=yes", "StrictHostKeyChecking=yes",
    "UpdateHostKeys=no", "GlobalKnownHostsFile=none", `UserKnownHostsFile="${knownHosts.replaceAll("\\", "/")}"`,
  ];
  const args = ["-n", "-F", "none", "-i", key, ...options.flatMap((option) => ["-o", option]), `${user}@${host}`];
  // ConnectTimeout only covers connection setup. A stuck command would
  // hold the window and both test sockets open indefinitely.
  const timeout = 15_000;
  return async (line) => {
    try {
      const { stdout } = await execute("ssh", [...args, line], { encoding: "utf8", timeout, windowsHide: true });
      return stdout.trim();
    } catch (error) {
      // execFile includes the account, host and key path in error.message.
      const reason = error.killed ? "SSH command timed out after 15 s" : error.stderr?.trim() || "SSH command failed";
      throw new Error(`on the host: ${line}\n${reason}`);
    }
  };
}

/** The fingerprint of a public host key, as `ssh-keygen -l` and the app
 * show it. @param {string} base64 the key as a `.pub` file holds it */
export function fingerprint(base64) {
  const hash = createHash("sha256").update(Buffer.from(base64, "base64")).digest("base64");
  return `SHA256:${hash.replace(/=+$/, "")}`;
}

/** What the run does itself on a Linux host.
 * @param {(line: string) => Promise<string>} ssh @param {{ app: string, plain: string }} sockets @param {string} remoteDir */
export const linuxHost = (ssh, sockets, remoteDir) => ({
  prepare: () => ssh(`mkdir -m 700 ${remoteDir}`),
  /** Fingerprints of the host's keys. */
  keys: () => ssh("for key in /etc/ssh/ssh_host_*_key.pub; do ssh-keygen -lf $key; done"),
  // The run's own names only.
  cleanUp: () =>
    ssh(
      [
        ...Object.values(sockets).flatMap((name) => [`tmux -L ${name} kill-server 2>/dev/null`, `rm -f /tmp/tmux-$(id -u)/${name}`]),
        `rm -rf ${remoteDir}`,
        "true",
      ].join("; "),
    ),
});

/** The same on a Windows host with psmux; its lines work with cmd and with
 * PowerShell as sshd's default shell.
 * @param {(line: string) => Promise<string>} ssh @param {{ app: string, plain: string }} sockets @param {string} hostKey */
export const windowsHost = (ssh, sockets, hostKey) => ({
  prepare: () => ssh("psmux -V"),
  keys: async () => fingerprint(hostKey),
  cleanUp: () => ssh(`cmd /d /c "${Object.values(sockets).map((name) => `psmux -L ${name} kill-server`).join(" & ")} & exit 0"`),
});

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

/** The debug app reads and writes this file and its .old backup. A proxy
 * port can have an unrelated entry in the user's own file, even when free.
 * @param {string} dir */
export function runKnownHosts(dir) {
  if (!isAbsolute(dir)) throw new Error("the window run needs an absolute folder path");
  const file = join(dir, "settings", "known_hosts");
  const entries = () => readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean);
  return {
    file,
    entries,
    /** Puts another key into the run's own entries for this port.
     * @param {number} port @param {string} keyLine type and base64 */
    replaceKey(port, keyLine) {
      const start = `[127.0.0.1]:${port} `;
      const lines = entries();
      if (lines.filter((line) => line.startsWith(start)).length !== 1) throw new Error(`expected one key for ${start.trim()}`);
      writeFileSync(file, lines.map((line) => line.startsWith(start) ? start + keyLine : line).join("\n") + "\n");
    },
  };
}
