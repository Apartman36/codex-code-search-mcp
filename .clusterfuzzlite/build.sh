#!/bin/bash -eu

cd "$SRC/codex-code-search-mcp/fuzz"
npm ci
./node_modules/.bin/tsc -p tsconfig.json

rm -rf "$SRC/codex-code-search-mcp-fuzz"
cp -r "$SRC/codex-code-search-mcp/fuzz" "$SRC/codex-code-search-mcp-fuzz"
compile_javascript_fuzzer codex-code-search-mcp-fuzz fuzz_redaction.js --sync -i dist
