#!/usr/bin/env bash
# Entrada canónica del e2e standalone: corre la suite CON EL PROPIO motor (bin/taskrun).
set -euo pipefail
cd "$(dirname "$0")/.."
rm -rf e2e/out && mkdir -p e2e/out
export TASKRUNNER_CLI_BIN="node $(pwd)/bin/taskrun"
node bin/taskrun --file e2e/Taskfile.yml default
