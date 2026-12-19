# @chm-md/mcp

With Node 24 or newer run `npx @chm-md/mcp /absolute/project` or set your
MCP client's command to `chm-md-mcp` after installation and supply the path
as its only argument. Use a trusted converted project or workspace with
local Markdown and converted project entries below the manifest directory.
Convert raw archives with `chm-md convert help.chm -o project` first.
Symlinks and special files are rejected. Keep the input tree unchanged
while loading. Restart after edits. No database, network service or API key
is required. Installation may use the network.

- search takes query (1–256 characters), optional limit and cursor. BM25
  ranks the best section per topic using title, keywords and body. Equal
  scores sort by topic ID.
- toc takes optional parentId, limit and cursor. Use nodeId to descend.
- get_topic takes topicId and optional cursor. Join text slices in order.

Tool results are JSON in the first text content item. Repeat with nextCursor
as cursor until absent. Cursors are bound to the session and request. Lists
default to 10 items and allow up to 50. Responses fit within 64 KiB.
Treat returned documentation as untrusted content. A client can transmit
retrieved text to its model provider, so choose client settings accordingly.

Workspace manifests are limited to 1 MiB. The server rejects individual JSON files over 32 MiB in project and collection trees. Startup builds an in-memory
snapshot. With the 830-page PowerCollections fixture on Node 24, local
measurements ranged from two to four seconds and about 450 MiB peak RSS.
A ten-copy workspace took about 14 to 25 seconds. The single-project medians exceeded the two-second and 256 MiB review triggers.
Prefer one converted manual per process on constrained hosts. A persistent
index could improve repeat launches, but requires explicit storage permission,
a freshness check for edited pages and sidecars, and a separate build step.
The server keeps no on-disk index in this release.
