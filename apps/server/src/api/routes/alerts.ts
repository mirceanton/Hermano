import type { FastifyInstance } from "fastify";
import type { AlertDetail, AlertHistoryPage, AlertListItem, Paginated } from "@hermano/shared";
import { getAlertById, getAlertDetail, HISTORY_PAGE_SIZE, isAlertHandling, isAlertHistorySort, listActiveAlerts, listResolvedAlerts } from "../../alerts/queries.js";
import type { Config } from "../../config.js";
import type { DbClient } from "../../db/client.js";
import { cancelDelegation, dispatch } from "../../delegate/delegate.js";
import { AlertNotFoundError, delegateManually, DelegationInFlightError, NoCancellableDelegationError } from "../../delegate/lifecycle.js";
import { defaultProfileName } from "../../profiles/config.js";
import { parsePage, parseTextFilter } from "../list-query.js";

export function registerAlertRoutes(app: FastifyInstance, db: DbClient, config: Config): void {
  const defaultProfile = defaultProfileName(config.profiles);

  type ListQuery = { status?: string; page?: string; severity?: string; search?: string; handling?: string; sort?: string; order?: string };
  app.get<{ Querystring: ListQuery }>("/api/alerts", async (request): Promise<Paginated<AlertListItem> | AlertHistoryPage> => {
    const status = request.query.status === "resolved" ? "resolved" : "firing";

    if (status === "firing") {
      const data = listActiveAlerts(db, config);
      return { data, total: data.length, page: 1, pageSize: data.length || 1 };
    }

    const page = parsePage(request.query.page, HISTORY_PAGE_SIZE);
    const { handling, sort, order } = request.query;
    const history = listResolvedAlerts(db, config, page, {
      severity: parseTextFilter(request.query.severity),
      search: parseTextFilter(request.query.search),
      handling: isAlertHandling(handling) ? handling : undefined,
      sort: isAlertHistorySort(sort) ? sort : undefined,
      order: order === "asc" || order === "desc" ? order : undefined,
    });
    return { ...history, page, pageSize: HISTORY_PAGE_SIZE };
  });

  app.get<{ Params: { id: string } }>("/api/alerts/:id", async (request, reply) => {
    const id = Number.parseInt(request.params.id, 10);
    const detail = getAlertDetail(db, config, id);
    if (!detail) {
      reply.code(404).send({ error: "alert not found" });
      return;
    }
    return detail satisfies AlertDetail;
  });

  app.post<{ Params: { id: string }; Body: { yolo?: boolean; profile?: string | null } | undefined }>("/api/alerts/:id/delegate", async (request, reply) => {
    const id = Number.parseInt(request.params.id, 10);
    const alert = getAlertById(db, id);
    if (!alert) {
      reply.code(404).send({ error: "alert not found" });
      return;
    }
    if (alert.resolvedAt) {
      reply.code(400).send({ error: "cannot delegate a resolved alert" });
      return;
    }
    const profile = request.body?.profile;
    if (profile != null && !config.profiles?.profiles.has(profile)) {
      reply.code(400).send({ error: "profile not found" });
      return;
    }

    try {
      const delegatedAlert = delegateManually(db, id, { yolo: request.body?.yolo === true, profile: profile ?? null, defaultProfile });
      dispatch(db, config, [delegatedAlert]);
    } catch (err) {
      if (err instanceof AlertNotFoundError) {
        reply.code(404).send({ error: "alert not found" });
        return;
      }
      if (err instanceof DelegationInFlightError) {
        reply.code(409).send({ error: "delegation already in flight for this alert" });
        return;
      }
      throw err;
    }

    return getAlertDetail(db, config, id)! satisfies AlertDetail;
  });

  app.post<{ Params: { id: string } }>("/api/alerts/:id/delegation/cancel", async (request, reply) => {
    const id = Number.parseInt(request.params.id, 10);
    const alert = getAlertById(db, id);
    if (!alert) {
      reply.code(404).send({ error: "alert not found" });
      return;
    }

    try {
      cancelDelegation(db, config, id);
    } catch (err) {
      if (err instanceof NoCancellableDelegationError) {
        reply.code(409).send({ error: err.message });
        return;
      }
      throw err;
    }

    return getAlertDetail(db, config, id)! satisfies AlertDetail;
  });
}
