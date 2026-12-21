#!/usr/bin/env bash
# Canonical entry point of the standalone e2e: runs the suite WITH THE ENGINE ITSELF (bin/taskrun).
set -euo pipefail
cd "$(dirname "$0")/.."
rm -rf e2e/out && mkdir -p e2e/out
export TASKRUNNER_CLI_BIN="node $(pwd)/bin/taskrun"
node bin/taskrun --file e2e/Taskfile.yml default
