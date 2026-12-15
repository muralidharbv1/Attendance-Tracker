// Vercel Edge Function that serves every /api/* request.
//
// The site itself is static (site/). All dynamic work — logging in to the
// college portal, the register, the timetable and the material proxy — is the
// same code as worker.js, so both hosts behave the same.
//
// File name is a catch-all route: /api/vercel/attendance, /api/vercel/timetable,
// /api/material/... all land here with the original URL intact.
import worker from "../worker.js";

export const config = { runtime: "edge" };

export default function handler(request) {
  return worker.fetch(request, {}, { waitUntil() {} });
}
