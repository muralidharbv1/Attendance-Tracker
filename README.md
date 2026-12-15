# Attendance Tracker

Attendance tracker for VIIT students. It logs in to the college portal with your
roll number and password and shows your attendance and timetable in one place.

Live: https://viitattendancetracker.vercel.app

## How it works

- `site/` holds the frontend (React build, icons, service worker).
- `worker.js` has all the portal logic: login, register, timetable and the
  material proxy. It also caches the last good response so the app still shows
  data when the portal is down.
- `api/proxy.mjs` runs `worker.js` as a Vercel Edge Function. `vercel.json`
  rewrites `/api/*` to it and sends page routes to `site/index.html`.

## Deploy

Push to `main`. Vercel deploys automatically. There is no build step; the files
in `site/` are served as they are.
