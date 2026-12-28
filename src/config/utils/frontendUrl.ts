/**
 * A link to a page of apps/web in kodus-ai. FRONTEND_URL may be the bare web
 * origin or end in `/setup`, so `path` is always given from the origin.
 */
export function frontendUrl(path: string): string {
  const origin = (process.env.FRONTEND_URL ?? "")
    .replace(/\/+$/, "")
    .replace(/\/setup$/, "");

  return `${origin}${path}`;
}
