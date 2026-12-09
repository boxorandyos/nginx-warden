#!/bin/bash
################################################################################
# Install nginx-warden systemd units.
# Caller must set BACKEND_DIR, FRONTEND_DIR, and optionally WARDEN_UI_PORT.
# Postgres is the Docker container nginx-warden-postgres, not postgresql.service.
# Frontend host/port flags live in apps/web package.json "preview".
################################################################################

install_nginx_warden_units() {
  local node_bin pnpm_bin ui_port
  node_bin="${NODE_BIN:-$(command -v node || true)}"
  pnpm_bin="${PNPM_BIN:-$(command -v pnpm || true)}"
  ui_port="${WARDEN_UI_PORT:-8088}"

  if [[ -z "$node_bin" || -z "$pnpm_bin" ]]; then
    echo "node and pnpm are required to install systemd units" >&2
    return 1
  fi
  if [[ -z "${BACKEND_DIR:-}" || -z "${FRONTEND_DIR:-}" ]]; then
    echo "BACKEND_DIR and FRONTEND_DIR are required" >&2
    return 1
  fi

  cat > /etc/systemd/system/nginx-warden-backend.service <<EOF
[Unit]
Description=Nginx Warden Backend
After=network-online.target docker.service
Wants=network-online.target
# Database is Docker container nginx-warden-postgres, not distro postgresql.service.
# The API retries the connection instead of exiting on the first refusal.

[Service]
Type=simple
User=root
WorkingDirectory=${BACKEND_DIR}
Environment=NODE_ENV=production
# Backstop only. Log reads are streamed and byte-capped; do not treat this as the OOM fix.
Environment=NODE_OPTIONS=--max-old-space-size=768
ExecStart=${node_bin} dist/index.js
Restart=always
RestartSec=10
StandardOutput=append:/var/log/nginx-warden-backend.log
StandardError=append:/var/log/nginx-warden-backend-error.log

[Install]
WantedBy=multi-user.target
EOF

  cat > /etc/systemd/system/nginx-warden-frontend.service <<EOF
[Unit]
Description=Nginx Warden Frontend
After=network.target

[Service]
Type=simple
User=root
WorkingDirectory=${FRONTEND_DIR}
Environment=NODE_ENV=production
Environment=WARDEN_UI_PORT=${ui_port}
# Host and port are owned by apps/web package.json "preview". Do not pass them again.
ExecStart=${pnpm_bin} preview
Restart=always
RestartSec=10
StandardOutput=append:/var/log/nginx-warden-frontend.log
StandardError=append:/var/log/nginx-warden-frontend-error.log

[Install]
WantedBy=multi-user.target
EOF

  systemctl daemon-reload
}
