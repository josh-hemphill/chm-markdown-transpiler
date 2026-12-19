#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { loadServerDocs } from "@chm-md/corpus/prepared";
import { createServer } from "./index.js";

// Tool pagination budgets the payload. Guard the final envelope as well:
// the caller supplies the ID, and the SDK can generate validation errors.
class BoundedTransport extends StdioServerTransport {
  override send(message: JSONRPCMessage) {
    if (Buffer.byteLength(JSON.stringify(message)) + 1 <= 65536) return super.send(message);
    const id = "id" in message ? message.id : undefined;
    if (id === undefined || Buffer.byteLength(JSON.stringify(id)) > 65000) {
      console.error("MCP request identifier too large");
      return Promise.resolve();
    }
    return super.send({
      jsonrpc: "2.0",
      id,
      error: { code: -32600, message: "Response exceeds 64 KiB. Use a shorter request ID." },
    });
  }
}
try {
  const target = process.argv[2];
  if (!target) throw Error("Usage: chm-md-mcp <project-or-workspace>");
  const { docs, prepared } = await loadServerDocs(target);
  const server = createServer(docs);
  if (process.env.CHM_MD_MCP_DIAGNOSTICS === "1")
    console.error(
      JSON.stringify({
        prepared,
        topics: docs.topics.size,
        roots: [...new Set([...docs.topics.keys()].map((id) => id.split("/")[0]))].slice(0, 10),
      }),
    );
  server.server.onerror = () => console.error("Invalid MCP message");
  await server.connect(
    new BoundedTransport(process.stdin, process.stdout, { maxBufferSize: 1024 * 1024 }),
  );
  process.stdin.once("end", () => void server.close());
} catch (e) {
  console.error((e instanceof Error ? e.message : "Cannot start documentation server").slice(0, 512));
  process.exitCode = 1;
}
