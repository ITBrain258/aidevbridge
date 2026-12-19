/** The name `known_hosts` keeps a host under, as `known_hosts::host_token`
 * in the backend writes it: the host itself on port 22, otherwise
 * `[host]:port`. Texts about an entry in the file name the host this way,
 * so that the user finds the line. */
export function knownHostsName(hostname: string, port: number): string {
  return port === 22 ? hostname : `[${hostname}]:${port}`;
}
