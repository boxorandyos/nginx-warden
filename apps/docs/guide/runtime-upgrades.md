# Runtime upgrades

`scripts/update.sh` updates the application. It does not move Node or PostgreSQL to a new major. A new install gets Node 22 and, when the data volume does not exist yet, Postgres 18. A server that already has Node, or already has `nginx-warden-postgres-data`, keeps that runtime until you start the move from Fleet → Maintenance.

Node 24 is the current long-term support release. This API uses Prisma 5, which does not run on Node 24, so the console offers Node 22. Postgres 18 is the current stable major. Postgres 19 is a beta and is not a target.

## Node.js

The API and the admin UI are rebuilt against whatever `node` is on `PATH`. The process already serving the API keeps the major it started with until it is restarted.

From Fleet → Maintenance, **Move Node to 22** runs:

```bash
sudo UPGRADE_NODE_CONFIRM=1 bash scripts/upgrade-node.sh 22
```

That replaces `/usr/bin/node`. It does not rebuild the app. The Runtime versions card compares `/usr/bin/node` with the Node process serving the API. When the on-disk major is one this API can run (Node 22, the same major **Move Node** installs) and the API process is still on another major, the card shows **Reload to finish the Node move** and **Reload now**. Node 24 and Node 26 do not. Prisma 5 does not run on those majors, and a reload would stop the services before a build that cannot succeed.

After **Move Node to 22** starts, the page polls until the new binary is on disk, then shows that prompt.

**Reload now** runs `scripts/update.sh` in its own systemd unit:

```bash
sudo bash scripts/update.sh
```

That rebuilds and restarts the services. It does not pull git. The same host-update gate as the other host commands applies: the action stays planned until an admin turns the product update on in Host flags on that page, or allows host commands. Plan only keeps the command planned even when the product flag is on.

The same page's **Copy Postgres to 18** runs `scripts/upgrade-postgres.sh 18 --port 15440`. Host actions stay planned until an admin turns the product update on in Host flags on that page, or allows host commands. Plan only keeps the command planned even when the product flag is on. A planned Postgres move does not edit `apps/api/.env` and does not restart the API.

`22` is the newest long-term support line this API can run. The script refuses to install an older major than the one already on the machine. `upgrade-node.sh` is not invoked by `deploy.sh` or `update.sh`. Until the reload finishes, leave the existing processes running.

pnpm stays on the `packageManager` field in `package.json` (`pnpm@8.15.0` today). `deploy.sh` installs that exact version when pnpm is missing or older. Installing a newer pnpm on the server by itself will not match the lockfile. A newer pnpm ships only in a release that updates `packageManager` and `pnpm-lock.yaml` together.

## PostgreSQL

The data directory inside `nginx-warden-postgres-data` cannot start on a newer major. `scripts/upgrade-postgres.sh` dumps the live database, starts `postgres:<major>-alpine` beside it, and restores into a new volume. The container `nginx-warden-postgres` keeps running. The script does not edit `apps/api/.env` and does not delete either volume.

```bash
sudo UPGRADE_POSTGRES_CONFIRM=1 bash scripts/upgrade-postgres.sh 18
```

Allowed targets are 16, 17, and 18, and the target must be newer than the running image. The console uses 18 and passes `--port 15440`. The copy listens on `127.0.0.1:15440`. When that copy exits successfully and host updates are allowed, the console rewrites the port in `DATABASE_URL` inside `apps/api/.env` and restarts the API. The user, password, database name, and every other env value stay as they are. The original volume stays. Roll back by pointing `DATABASE_URL` at the original port and restarting the API. A manual run of the script leaves the env file unchanged.

`scripts/deploy.sh` keeps `nginx-warden-postgres-data` when it already exists and starts it with the image recorded in `/etc/nginx-warden/postgres.image`, or `postgres:15-alpine` when that file is missing. It creates `postgres:18-alpine` only when the volume is absent.

## What stays pinned

| Piece | Still installed as | How it moves |
|---|---|---|
| Node on a new server | 22.x | Fleet → Maintenance (Move Node to 22, then Reload now), or `scripts/upgrade-node.sh` then `scripts/update.sh` |
| pnpm | `packageManager` in `package.json` | A release that updates the lockfile |
| PostgreSQL on a new volume | `postgres:18-alpine` | Fleet → Maintenance copies an older volume forward |
| Image builds | `node:22-alpine` | `docker build --build-arg NODE_IMAGE=node:24-alpine` once Prisma supports it |
