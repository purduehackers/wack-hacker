/** @fileoverview A pending Eve interaction never grants a Discord write. Demand the matching SQL decision. */

import { Result } from "better-result";
import type { Client } from "discord.js";

import { adminAllowed, discordAuth, recheckCapability } from "../lib/access.ts";
import { actionStore, type ActionRecord, type ActionStore } from "../lib/actions.ts";
import { mayDecide, request as fingerprint } from "../lib/approvals.ts";
import { effect, effectPrompt, effectRequest, permittedEffect } from "../lib/effects.ts";
import type { Approval } from "../lib/wire.ts";
import { perform, reconcile } from "./effect-provider.ts";
import type { Running } from "./work.ts";

interface Services {
  store: ActionStore;
  check: typeof recheckCapability;
  send: typeof perform;
  inspect: typeof reconcile;
}

function matches(record: ActionRecord, job: Running, card: Approval) {
  return (
    record.sessionId === job.session &&
    record.turnId === job.turn &&
    (record.risk === "high-impact") === (card.review === "second-party") &&
    record.expiresAt === card.expiresAt
  );
}

/** Test transports and the live provider share the reservation and reconciliation logic. */
export async function executeEffect(
  client: Client<true>,
  job: Running,
  card: Approval,
  live: () => Promise<boolean>,
  dependencies?: Services,
) {
  const store = dependencies?.store ?? actionStore();
  const check = dependencies?.check ?? recheckCapability;
  const send = dependencies?.send ?? perform;
  const inspect = dependencies?.inspect ?? reconcile;
  const payload = effect.safeParse(card.dispatch).data;
  if (
    !store ||
    !payload ||
    card.capability !== "organization.write" ||
    !job.turn ||
    !job.organizer ||
    !(await live())
  )
    return false;
  const prior = await store.read(card.id);
  if (Result.isError(prior)) return false;
  const record = prior.value;
  const { approverId } = record;
  const input = effectRequest(job, payload, record);
  if (
    !approverId ||
    !mayDecide(record, approverId) ||
    !matches(record, job, card) ||
    effectPrompt(job.parent, payload) !== card.text ||
    record.fingerprint !== fingerprint.safeParse(input).data?.fingerprint
  )
    return false;
  const allowed = async (actor: string) =>
    (!("roleId" in payload) || (await adminAllowed(actor))) &&
    permittedEffect(job, payload, actor) &&
    check(discordAuth({ ...job, owner: actor }), "organization.write");
  const fresh = async () =>
    (await allowed(job.owner)) &&
    (approverId === job.owner || (await allowed(approverId))) &&
    (await live());
  const reserved =
    record.status === "executing"
      ? await store.quarantineDiscord(record.id)
      : await store.dispatch(input, allowed, async (id) =>
          send(
            client,
            job.parent,
            payload,
            id,
            async () => (await fresh()) && Date.now() < record.expiresAt,
          ),
        );
  if (Result.isError(reserved) || reserved.value.status === "executing") return false;
  if (reserved.value.status === "unknown" && (await fresh())) {
    // The sole recovery path is a read of the provider. Missing evidence leaves the write quarantined.
    const result = await inspect(client, job.parent, payload, record.id, fresh);
    if (result.status === "confirmed") await store.reconcile(record.id, result);
  }
  return true;
}
