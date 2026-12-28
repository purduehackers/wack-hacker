/** @fileoverview Store Discord task controls separately from the reply so old readers can still render it. */
import { z } from "zod";

import { stored } from "../../json.ts";
import { cancelRequestPayloadSchema, cancelResponseSchema } from "../../wire.ts";

/** A busy deployment leaves the saved request pending until the next attempt. */
export const cancellationStatusSchema = z.enum([
  ...cancelResponseSchema.shape.status.options,
  "pending",
]);

export const taskControlSchema = z.strictObject({
  capability: z.literal("exact-turn-cancel-v1"),
  sessionId: z.string().min(1).max(128),
  eveTurnId: z.string().min(1).max(128),
  /** Only the terminal render can confirm cancellation. */
  outcome: z.literal("cancelled").optional(),
  request: z
    .strictObject({
      // Store the payload verbatim so Lua never re-encodes an empty roles array as an object.
      payload: stored(cancelRequestPayloadSchema),
      status: cancellationStatusSchema.exclude(["busy"]),
    })
    .optional(),
});

export type TaskControl = z.output<typeof taskControlSchema>;

/** Only an agent with turn-specific cancellation support offers controls. */
export type RenderControls = Readonly<Pick<TaskControl, "capability">>;

/** A strict render has a single revision. Keep all other bytes intact, including empty arrays. */
export const REVISION_LUA = `
local function atRevision(raw, revision)
  local updated, count = string.gsub(raw, '("revision"%s*:%s*)%d+', function(prefix)
    return prefix .. string.format("%.0f", revision)
  end, 2)
  if count ~= 1 then error("render must have exactly one revision") end
  return updated
end
`;

/** Corrupt optional controls must never block publication of the reply or release of the queue. */
export const OFFER_CONTROLS_LUA = `
local function offerControls(key, sessionId, turnId, phase, ttl)
  local raw = redis.pcall("GET", key)
  local control = nil
  if raw then
    local ok, decoded = pcall(cjson.decode, raw)
    if not ok or type(decoded) ~= "table"
      or decoded.capability ~= "exact-turn-cancel-v1"
      or type(decoded.sessionId) ~= "string" or type(decoded.eveTurnId) ~= "string"
    then return end
    control = decoded
  end
  if not control or control.sessionId ~= sessionId or control.eveTurnId ~= turnId then
    control = { capability = "exact-turn-cancel-v1", sessionId = sessionId, eveTurnId = turnId }
  end
  if phase == "cancelled" then control.outcome = "cancelled" end
  redis.call("SET", key, cjson.encode(control), "EX", ttl)
end
`;
