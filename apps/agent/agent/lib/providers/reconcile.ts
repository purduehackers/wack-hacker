/** @fileoverview Recover provider receipts from Eve history without repeating external writes. */

import { Result } from "better-result";
import { calls, type SessionView, type CallObservation } from "eve/events";
import { z, json as jsonType } from "zod";

import { actionStore, type ActionStore } from "../../../lib/actions.ts";
import { mayDecide, request } from "../../../lib/approvals.ts";
import type { Subject } from "../../../lib/wire.ts";
import { operationFacts, operationRequest, operatorAllowed } from "./authorization.ts";
import { operations, type OperationInfo } from "./catalog.ts";
import { discordOperations, mediaTools } from "./discord.ts";
import { writePhackLink } from "./links/phack.ts";
import { createPhackLinkInputSchema } from "./phack.ts";
import { remote } from "./policy.ts";
import { receipt } from "./receipt.ts";
import { reviewPayload } from "./review.ts";
import { providerOutput } from "./scope.ts";

const projected = z.object({ result: jsonType() });
const saved = z.object({ url: z.string().regex(/^https:\/\/phack\.rs\/[\w-]+$/u) });

/** Compare the redirect with the approved destination, including after a timed-out POST. */
async function checkLink(input: unknown, output: unknown) {
  const link = createPhackLinkInputSchema.safeParse(input).data;
  const token = process.env.PHACK_TOKEN;
  const slug = link?.slug ?? saved.safeParse(output).data?.url.split("/").at(-1);
  if (!link || !token || !slug) return output;
  const found = await writePhackLink({
    dispatch: false,
    slug,
    destination: link.destination,
    token,
    url: process.env.PHACK_URL ?? "https://phack.rs",
    signal: AbortSignal.timeout(3000),
  });
  return found.kind === "same" ? { status: "same", url: "https://phack.rs/" + slug } : output;
}

async function inspect(
  scope: Subject,
  op: OperationInfo,
  call: CallObservation,
  input: z.JSONType,
) {
  const completed = call.state === "completed" && call.outcome === "completed" && !call.error;
  const raw = completed ? call.output : undefined;
  const native = remote.has(call.name) && op.domain !== "sentry" && op.domain !== "notion";
  let output: unknown = native ? raw : projected.safeParse(raw).data?.result;
  if (op.domain === "phack" && (await operatorAllowed(op, scope, scope.owner)))
    output = await checkLink(input, output);
  if (!native) return receipt(op, output, input);
  const value = providerOutput(op, output);
  if (Result.isError(value)) return { status: "unknown" } as const;
  return receipt(op, op.domain === "cms" ? value.value : output, input);
}

async function operationFor(name: string) {
  return name.startsWith("discord_") && mediaTools.has(name.slice(8))
    ? (await discordOperations()).get(name)
    : (remote.get(name) ?? operations.get(name));
}

/** Compare Eve’s original approved call to the durable fingerprint before settling an interrupted dispatch. */
export async function reconcileTurn(
  view: SessionView,
  scope: Subject & { session: string },
  turnId: string,
  store: ActionStore | undefined = actionStore(),
) {
  if (!store) return;
  for (const call of calls(view, { turnId, kind: "tool" })) {
    const op = await operationFor(call.name);
    if (!op || operationFacts(op, call.input).effect === "read" || call.parentCallId) continue;
    const ids = { sessionId: scope.session, turnId, callId: call.callId };
    const found = await store.read(ids);
    if (Result.isError(found)) continue;
    const record = found.value;
    if (record.status !== "unknown" && record.status !== "executing") continue;
    const input = jsonType().safeParse(op.spec.input.safeParse(call.input).data);
    if (!input.success || !record.approverId || !mayDecide(record, record.approverId)) continue;
    const snapshot = await reviewPayload(op, input.data, { recovery: true });
    if (snapshot.isErr()) continue;
    const proposal = operationRequest(op, scope, snapshot.value, {
      ...ids,
      interactionId: record.interactionId,
      expiresAt: record.expiresAt,
    });
    if (request.safeParse(proposal).data?.fingerprint !== record.fingerprint) continue;
    const outcome = await inspect(scope, op, call, input.data);
    if (record.status === "executing") await store.finishConnection(ids, outcome);
    else if (outcome.status !== "unknown") await store.reconcile(record.id, outcome);
  }
}
