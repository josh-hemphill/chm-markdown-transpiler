# @chm-md/corpus

Use Node 24 or newer. Pass a loaded MarkdownProject or a resolved workspace to
`buildCorpus(input)`. For workspaces set `preservePageBody: true` in
`resolveWorkspace` to retain original asset paths inside code examples.
Iterate `corpus.topics.values()` in navigation order and `chunks(topic)`
to retrieve v1 records. The public route is the topic ID. Multiple TOC nodes
can point to one topic. Unlisted pages follow the tree in route order.

Chunks are complete Markdown blocks grouped by heading, with a soft 4096-byte
limit. A single larger block stays intact and sets `oversize`. Concatenating
`text` by ordinal reconstructs the UTF-8 body after initial YAML removal and
before link rewriting. Byte ranges are half-open. Chunk IDs are SHA-256 hex
of UTF-8 JSON for `[1, topicId, ordinal, text]`. Index IDs are stable when
unrelated pages change. Section edits can renumber subsequent chunks.

Example record with abbreviated digest:

```json
{"schemaVersion":1,"topicId":"sdk/intro","chunkId":"abc…","ordinal":0,"title":"Intro","source":"intro.md","keywords":["API"],"tocPaths":[["SDK","Intro"]],"headingPath":[],"anchor":null,"startByte":0,"endByte":3,"text":"API","oversize":false}
```

The optional `@chm-md/corpus/prepared` entry point exports `prepareDocs(target)`
and `loadServerDocs(target)`. The first writes a private project or workspace
snapshot and returns its path. The second returns `{ docs, prepared }` and
performs no writes. Only fields needed for MCP are retained. Use `loadDocs`
for the complete live corpus. Snapshot v1 stores a version and checksums,
a TOC line and one JSON record per topic with UTF-16 section lengths into
a single body. This internal format is separate from exported RAG chunks.
