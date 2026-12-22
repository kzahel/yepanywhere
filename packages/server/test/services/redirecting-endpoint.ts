import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";

async function listen(handler: RequestListener) {
  const server = createServer(handler);
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

/**
 * An endpoint that points every request at a second server, which records what
 * reaches it. Paths in `answers` are answered in place instead.
 */
export async function redirectingEndpoint(
  status: number,
  answers: Record<string, unknown> = {},
) {
  const reached: string[] = [];
  const target = await listen((request, response) => {
    reached.push(`${request.method} ${request.url}`);
    response.end("{}");
  });
  const endpoint = await listen((request, response) => {
    const answer = answers[request.url ?? ""];
    if (answer) response.end(JSON.stringify(answer));
    else
      response
        .writeHead(status, { Location: `${target.origin}${request.url}` })
        .end();
  });
  return {
    origin: endpoint.origin,
    reached,
    close: () => Promise.all([endpoint.close(), target.close()]),
  };
}
