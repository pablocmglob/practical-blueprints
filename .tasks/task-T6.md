# Task T6 — Fly.io deployment (always-on site for the team)

**State:** In Progress

## Goal

Prepare the repo to deploy on Fly.io with a persistent volume so the team
gets a permanent HTTPS URL and SQLite data survives redeploys. Vercel is
discarded (it cannot run this long-lived server + SQLite architecture).

## Deliverables

- [ ] Fix `Dockerfile` base image: `node:20-slim` → `node:22-slim`
      (`node:sqlite` does not exist in Node 20; added in v22.5.0)
- [ ] `fly.toml` — app config: port 8080, volume mount at `/data`,
      `BB_DB_PATH=/data/blueprints.db`, always-on machine settings
- [ ] `docs/implementation/fly_deploy.md` — step-by-step deploy guide
      (Spanish), including volume creation and always-on options
- [ ] Commit with explicit paths and push to main

## Notes

- The DB lives on the volume: `BB_DB_PATH=/data/blueprints.db`.
  `server/seed.js` and `server/db.js` both honor `BB_DB_PATH`, so no code
  changes are needed.
- `CMD` already runs `node server/seed.js && node server/index.js`.
- Volume must be created once per app before first deploy:
  `fly volumes create blueprints_data --size 1 --region <region>`.
