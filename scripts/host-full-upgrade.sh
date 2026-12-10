#!/usr/bin/env bash
# Noninteractive Ubuntu full upgrade for the Host page.
# Argv is fixed. The page does not pass a package list or a shell string.
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
RUN_ID="${HOST_UPGRADE_ID:-}"
if [[ ! "${RUN_ID}" =~ ^nginx-warden-full-upgrade-[0-9]+$ ]]; then
  echo "HOST_UPGRADE_ID must be nginx-warden-full-upgrade-<digits>" >&2
  exit 2
fi
echo "=== start ${RUN_ID} ==="
trap 'echo "=== done ${RUN_ID} ==="' EXIT
echo "=== apt-get update ==="
apt-get update
echo "=== apt-get full-upgrade ==="
apt-get -y -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold full-upgrade
