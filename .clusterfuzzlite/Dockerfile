FROM gcr.io/oss-fuzz-base/base-builder-javascript@sha256:0d5afc3ae081ff1f2531e0e0003f58a7a53662369f9f6ae2db3bcc739b6dba4f

COPY . $SRC/codex-code-search-mcp
COPY .clusterfuzzlite/build.sh $SRC/
WORKDIR $SRC/codex-code-search-mcp
