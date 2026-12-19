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

Workspace manifests are limited to 1 MiB. Individual JSON files in project
and collection trees are limited to 32 MiB.

## Faster repeat launches

Run `chm-md prepare-mcp /absolute/project` or pass the workspace manifest
instead. For a new project use `chm-md convert help.chm -o project --prepare-mcp`.
Launch the server as usual. Prepare the entire workspace separately, even
if individual projects have snapshots.

Preparation parses all pages and atomically replaces a local snapshot in
`.chm-md/` beside the manifest or inside the project. This file contains
manual text. Keep it private and out of version control and site output.
Use only trusted local snapshots. The checksum detects accidental damage
and does not authenticate the author. Delete the file to reclaim space.
Preparation needs additional memory and temporary disk space for the full
corpus. It leaves the conversion cache and Markdown unchanged.

At launch the server checks the package and snapshot versions, manifest,
Markdown and JSON paths and contents, and payload checksum. Missing, stale
or damaged snapshots trigger live parsing. The server never repairs them.
Rerun preparation after edits or upgrades. Set `CHM_MD_MCP_DIAGNOSTICS=1`
to report snapshot use, topic count and up to ten route roots on stderr.

The server still reads input files and builds BM25 postings in memory.
Freshness checks can be expensive on network storage. For a repeatable Linux
check, run `pnpm build` and `python3 scripts/bench-mcp.py` from a checkout
with the PowerCollections fixture. The script reports preparation separately,
then measures three fresh Node processes through the first successful search
with the OS file cache warm. Median limits are 1 second and 200 MiB peak RSS
for 830 topics and 5 seconds and 500 MiB for ten prefixes sharing one project.
Distinct manuals can have more vocabulary and require more memory.
