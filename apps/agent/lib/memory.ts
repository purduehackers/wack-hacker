/** @fileoverview Memory is evidence. Only authenticated application code can choose its audience. */

import { z } from "zod";

export const memoryLimits = {
  candidates: 50,
  existing: 20,
  items: 8,
  tokens: 2000,
  content: 500,
  sources: 12,
  observationMs: 7 * 86_400_000,
  reviewMs: 30 * 86_400_000,
};
export const memoryKind = z.enum([
  "fact",
  "decision",
  "preference",
  "procedure",
  "commitment",
  "observation",
  "lore",
]);
export type MemoryKind = z.output<typeof memoryKind>;
export const memoryScope = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("public") }),
  z.strictObject({ kind: z.literal("organizers") }),
  z.strictObject({ kind: z.literal("project"), projectId: z.string().min(1) }),
  z.strictObject({ kind: z.literal("member"), memberId: z.string().min(1) }),
]);
export type MemoryScope = z.output<typeof memoryScope>;
export const memoryRef = z.strictObject({ id: z.uuid(), revision: z.int().nonnegative() });
export type MemoryRef = z.output<typeof memoryRef>;
export const memoryHit = memoryRef.extend({
  kind: memoryKind,
  content: z.string().trim().min(1).max(memoryLimits.content),
});
export type MemoryHit = z.output<typeof memoryHit> & {
  replaces?: MemoryRef;
  shared?: boolean;
  organization?: boolean;
};
export type SourceCheck = (source: {
  channel: string;
  source: string;
  owner: string;
  parent?: string | undefined;
}) => Promise<boolean>;

const sourceIds = z.array(memoryRef.shape.id).min(1).max(memoryLimits.sources);
export const dreamOperation = z.union([
  z.strictObject({ kind: z.literal("discard"), candidateId: memoryRef.shape.id }),
  z.strictObject({ kind: z.literal("merge"), sourceIds, targetId: memoryRef.shape.id }),
  z.strictObject({ kind: z.literal("propose"), sourceIds, content: memoryHit.shape.content }),
  z.strictObject({
    kind: z.literal("supersede"),
    oldId: memoryRef.shape.id,
    replacementId: memoryRef.shape.id,
  }),
  z.strictObject({ kind: z.literal("review"), candidateId: memoryRef.shape.id }),
]);
export type DreamOperation = z.output<typeof dreamOperation>;
export type DreamInput = { candidates: MemoryHit[]; existing: MemoryHit[] };
