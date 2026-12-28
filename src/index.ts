import manifest from "../.generated/manifest.mjs";
import { createWorker } from "./worker.ts";

interface Env {
  readonly DB: D1Database;
  readonly [key: string]: unknown;
}

const worker = createWorker(manifest);

export default {
  fetch: (request: Request, env: Env, ctx: ExecutionContext) => worker.fetch(request, env, ctx),
  scheduled: (controller: ScheduledController, env: Env) => worker.scheduled(controller, env),
};
