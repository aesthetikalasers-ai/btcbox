/** Return to a known screen rather than treating history state as a URL. */
export function supportReturnPath(state: unknown): string {
  if (!state || typeof state !== "object") return "/me";
  const { from } = state as { from?: unknown };
  if (typeof from !== "string" || from.length > 256) return "/me";
  const [path,query] = from.split("?",2);
  if (path === "/markets") {
    const q = new URLSearchParams(query).get("q")?.slice(0,80);
    return q ? "/markets?q="+encodeURIComponent(q) : "/markets";
  }
  if (/^\/(?:home|me|assets|trade-hub|earn|seconds|contract|trade\/[A-Z0-9]{1,24})$/i.test(path)) return path;
  return "/me";
}
