#!/usr/bin/env bash
# Noninteractive Ubuntu full upgrade for the Host page.
# Argv is fixed. The page does not pass a package list or a shell string.
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
echo "=== apt-get update ==="
apt-get update
echo "=== apt-get full-upgrade ==="
apt-get -y -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold full-upgrade
echo "=== done ==="
