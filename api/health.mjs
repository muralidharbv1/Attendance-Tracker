// /health: checks that the college portal is reachable.
import worker from "../worker.js";

export const config = { runtime: "edge" };

export default function handler(request) {
  const url = new URL(request.url);
  url.pathname = "/health";
  url.search = "";
  return worker.fetch(new Request(url, request), {}, { waitUntil() {} });
}
