#!/bin/bash
################################################################################
# Disable nginx configs that reference missing SSL certificate files.
# Safe to run repeatedly. Used by update.sh / deploy.sh and by the API reload
# path so one missing PEM cannot fail nginx -t for the whole server.
#
# Restoring nginx.conf alone does not fix sites-enabled (or conf.d / stream
# includes). This script removes those loaded entries, then follows nginx -t
# "cannot load certificate" until the missing file is no longer loaded.
################################################################################
set -euo pipefail

SITES_ENABLED="${NGINX_SITES_ENABLED:-/etc/nginx/sites-enabled}"
SITES_AVAILABLE="${NGINX_SITES_AVAILABLE:-/etc/nginx/sites-available}"
CONF_D="${NGINX_CONF_D:-/etc/nginx/conf.d}"
STREAMS_ENABLED="${NGINX_STREAMS_ENABLED:-/etc/nginx/streams-enabled}"
LOG_PREFIX="[repair-nginx-missing-certs]"

repaired=0

disable_config() {
  local conf="$1"
  [[ -e "$conf" || -L "$conf" ]] || return 0
  local parent base dest_dir dest
  parent=$(dirname "$conf")
  base=$(basename "$conf")
  # nginx.conf includes sites-enabled/* (and streams-enabled/*), so a rename
  # that stays in the same directory is still loaded.
  dest_dir="${parent}.disabled-missing-cert"
  if [[ -L "$conf" ]]; then
    rm -f "$conf"
    echo "${LOG_PREFIX} Removed symlink ${base} (target still in sites-available)"
  else
    mkdir -p "$dest_dir"
    dest="${dest_dir}/${base}.disabled-missing-cert-$(date +%Y%m%d%H%M%S)"
    mv "$conf" "$dest"
    echo "${LOG_PREFIX} Moved ${base} -> ${dest}"
  fi
  repaired=$((repaired + 1))
}

config_references_missing_cert() {
  local conf="$1"
  local cert_path missing=0
  while IFS= read -r cert_path; do
    [[ -z "$cert_path" ]] && continue
    cert_path="${cert_path%;}"
    cert_path="${cert_path#\"}"
    cert_path="${cert_path%\"}"
    cert_path="${cert_path#\'}"
    cert_path="${cert_path%\'}"
    if [[ ! -f "$cert_path" ]]; then
      echo "${LOG_PREFIX} Missing cert file for $(basename "$conf"): ${cert_path}"
      missing=1
      break
    fi
  done < <(grep -E '^\s*ssl_certificate(_key)?\s+' "$conf" 2>/dev/null | grep -v '^\s*#' | awk '{print $2}' | tr -d ';' || true)
  [[ "$missing" -eq 1 ]]
}

scan_dir() {
  local dir="$1"
  [[ -d "$dir" ]] || return 0
  shopt -s nullglob
  local conf
  for conf in "$dir"/*.conf; do
    [[ -e "$conf" || -L "$conf" ]] || continue
    if config_references_missing_cert "$conf"; then
      disable_config "$conf"
    fi
  done
}

scan_dir "$SITES_ENABLED"
scan_dir "$CONF_D"
scan_dir "$STREAMS_ENABLED"

# nginx reports one missing PEM per test. Disable the loaded file that
# references it and retry. Covers includes the line scan can miss.
if command -v nginx >/dev/null 2>&1; then
  for _try in 1 2 3 4 5 6 7 8; do
    set +e
    err=$(nginx -t 2>&1)
    rc=$?
    set -e
    [[ "$rc" -eq 0 ]] && break
    if ! printf '%s\n' "$err" | grep -q 'cannot load certificate'; then
      break
    fi
    cert_path=$(printf '%s\n' "$err" | sed -n 's/.*cannot load certificate "\([^"]*\)".*/\1/p' | head -1)
    [[ -n "$cert_path" ]] || break
    echo "${LOG_PREFIX} nginx -t cannot load certificate: ${cert_path}"

    search_dirs=()
    for d in "$SITES_ENABLED" "$SITES_AVAILABLE" "$CONF_D" "$STREAMS_ENABLED"; do
      [[ -d "$d" ]] && search_dirs+=("$d")
    done
    [[ ${#search_dirs[@]} -gt 0 ]] || break

    hits=()
    while IFS= read -r hit; do
      [[ -n "$hit" ]] && hits+=("$hit")
    done < <(grep -RIlF -- "$cert_path" "${search_dirs[@]}" 2>/dev/null || true)

    if [[ ${#hits[@]} -eq 0 ]]; then
      echo "${LOG_PREFIX} No loaded config contained ${cert_path}"
      break
    fi

    disabled_one=0
    for hit in "${hits[@]}"; do
      base=$(basename "$hit")
      # Already parked outside the include, or not a config nginx loads by name.
      [[ "$base" == *.conf ]] || continue
      case "$hit" in
        "$SITES_ENABLED"/*|"$CONF_D"/*|"$STREAMS_ENABLED"/*)
          disable_config "$hit"
          disabled_one=1
          ;;
        "$SITES_AVAILABLE"/*)
          base=$(basename "$hit")
          if [[ -e "$SITES_ENABLED/$base" || -L "$SITES_ENABLED/$base" ]]; then
            disable_config "$SITES_ENABLED/$base"
            disabled_one=1
          fi
          ;;
      esac
    done
    [[ "$disabled_one" -eq 1 ]] || break
  done
fi

if [[ "$repaired" -gt 0 ]]; then
  echo "${LOG_PREFIX} Disabled ${repaired} config(s) that referenced missing certificate files"
else
  echo "${LOG_PREFIX} No missing-certificate site configs found"
fi

exit 0
