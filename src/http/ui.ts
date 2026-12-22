import { readFile } from "node:fs/promises";
import type { FastifyInstance } from "fastify";

// A fixed list, so no request path ever reaches the file system.
const FILES = [
  ["/", "index.html", "text/html"],
  ["/app.js", "app.js", "text/javascript"],
  ["/styles.css", "styles.css", "text/css"],
] as const;

/** The demo booking page, served from the same origin as the API, so no CORS is needed. */
export function registerUi(app: FastifyInstance): void {
  for (const [url, file, type] of FILES) {
    app.get(url, { schema: { hide: true } }, async (_request, reply) => {
      reply.header("content-security-policy", "default-src 'self'");
      return reply.type(`${type}; charset=utf-8`).send(await readFile(new URL(`../../public/${file}`, import.meta.url)));
    });
  }
}
