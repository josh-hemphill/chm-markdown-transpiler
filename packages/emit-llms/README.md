# @chm-md/emit-llms

Run `chm-md emit llms ./project -o ./export` with Node 24 or newer.
Use a new or empty directory outside every source collection. Add `-v` for
warnings and `--report run.json` for the normal emitter summary. Workspace
CHMs use normal conversion staging. Programmatic entry points are
`emitLlms({projectDir, outputDir})` and
`emitLlmsWorkspace({workspace, outputDir})`. Resolve with preservePageBody set.

The hierarchical llms.txt links to topics/ Markdown files. llms-full.txt
includes one body per topic. chunks.jsonl follows @chm-md/corpus schema v1.
Assets and downloads are not bundled. Keep the artifacts private unless
you have redistribution rights. For static hosting copy the text files and
topics/ together to the desired public directory. Check links before launch.
