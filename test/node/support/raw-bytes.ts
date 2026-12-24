import { connect } from "node:net";

/**
 * Sends one GET over a socket of its own and returns what came back as it was on the wire: the header block, and the
 * bytes after it (still chunked or compressed, when the server sent them so).
 */
export function rawBytes(
  port: number,
  path: string,
  ...headers: readonly string[]
): Promise<{ readonly head: string; readonly body: Buffer }> {
  return new Promise((resolve, reject) => {
    const parts: Buffer[] = [];
    const socket = connect(port, "127.0.0.1", () => {
      const lines = [`GET ${path} HTTP/1.1`, `host: 127.0.0.1:${port}`, "connection: close"];
      socket.write([...lines, ...headers, "", ""].join("\r\n"));
    });
    socket.on("data", (part) => parts.push(part));
    socket.on("error", reject);
    socket.on("end", () => {
      const bytes = Buffer.concat(parts);
      const end = bytes.indexOf("\r\n\r\n");
      if (end === -1) reject(new Error(`no complete header block in ${bytes.byteLength} bytes`));
      else resolve({ head: bytes.toString("latin1", 0, end), body: bytes.subarray(end + 4) });
    });
  });
}
