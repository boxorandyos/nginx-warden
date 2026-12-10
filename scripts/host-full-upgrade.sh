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
status=0
echo "=== apt-get update ==="
apt-get update || status=$?
if [[ "${status}" -eq 0 ]]; then
  echo "=== apt-get full-upgrade ==="
  apt-get -y -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold full-upgrade || status=$?
fi
if [[ "${status}" -eq 0 ]]; then
  echo "=== done ${RUN_ID} ==="
else
  echo "=== failed ${RUN_ID} ${status} ==="
fi
exit "${status}"
