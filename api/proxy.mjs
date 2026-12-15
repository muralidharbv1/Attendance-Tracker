// Vercel Edge Function that serves every /api/* request.
//
// vercel.json sends /api/(.*) here, so nested paths such as
// /api/vercel/attendance and /api/material/pdf/ all reach this file with the
// original URL intact. The site itself is static (site/). All dynamic work —
// logging in to the college portal, the register, the timetable and the
// material proxy — is the same code as worker.js, so both hosts behave the same.
import worker from "../worker.js";

export const config = { runtime: "edge" };

export default function handler(request) {
  const url = new URL(request.url);
  if (url.pathname === "/api/health") url.pathname = "/health";
  return worker.fetch(new Request(url, request), {}, { waitUntil() {} });
}
