// Sends every /api/* request to the portal code in worker.js.
// vercel.json rewrites /api/(.*) to this file, so the original URL is kept.
import worker from "../worker.js";

export const config = { runtime: "edge" };

export default function handler(request) {
  const url = new URL(request.url);
  if (url.pathname === "/api/health") url.pathname = "/health";
  return worker.fetch(new Request(url, request), {}, { waitUntil() {} });
}
