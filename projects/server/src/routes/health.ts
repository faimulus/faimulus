import type { FastifyInstance } from "fastify";

export interface ReadinessIssue {
  kind: "workflow" | "driver" | "background-service";
  name: string;
  stage?: string;
  message: string;
}

/** Registers separate liveness and readiness routes. */
export function registerHealthRoutes(
  app: FastifyInstance,
  issues: () => readonly ReadinessIssue[] = () => [],
): void {
  app.get("/health", async () => ({ status: "ok" as const }));
  app.get("/ready", async (_request, reply) => {
    const current = issues();
    if (current.length)
      return reply.status(503).send({
        status: "degraded" as const,
        issues: current,
      });
    return { status: "ready" as const };
  });
}
