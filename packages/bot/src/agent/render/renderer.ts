/**
 * @fileoverview Apply a render intent to Discord under a renewable lease.
 * Checkpoint each edit so a retry can resume the reply without posting duplicates.
 */

import { createHash } from "node:crypto";

import type {
  ConversationStore,
  RenderProjection,
  StoredRenderProjection,
} from "@repo/shared/conversations";
import { Transient, UpstreamError } from "@repo/shared/errors";
import { sliceText } from "@repo/shared/text";
import type { RenderArtifact, RenderEmbed } from "@repo/shared/wire";
import { Result } from "better-result";
import type { RESTPostAPIChannelMessageJSONBody } from "discord.js";
import { ComponentType, MessageFlags } from "discord.js";

import { approvalKey, approvalReceipt } from "../hitl/components.ts";
import { fitsReply, markdownReply, remoteName, type ArtifactLoader } from "./attachments.ts";
import type { DiscordError, DiscordRest } from "./discord-rest.ts";
import type { renderWorkCard } from "./work-card.ts";

const MAX_MESSAGE_CHARS = 1_900;
/** Reserve the same nonce for legacy input requests across restarts. */
const HITL_NONCE_INDEX = 6;
const LIVE_CONTINUES = "-# response continues…";
const FILE_NOTICE = "-# Full response in the attached Markdown file.";

/** Derive working state from storage so every new field survives a retry. */
export type RendererProjection = {
  -readonly [K in keyof RenderProjection]: RenderProjection[K];
};

/** Give the renderer its own list of overflow messages to edit. */
export function toRendererProjection({
  appliedRevision: _appliedRevision,
  ...projection
}: StoredRenderProjection): RendererProjection {
  return { ...projection, overflow: [...projection.overflow] };
}

interface RenderInput {
  readonly card?: ReturnType<typeof renderWorkCard> | undefined;
  readonly artifacts?: readonly RenderArtifact[] | undefined;
  readonly embeds?: readonly RenderEmbed[] | undefined;
  readonly text: string;
  readonly activity: string;
  readonly footer?: string | undefined;
  readonly notice?: string | undefined;
  readonly components?: NonNullable<RESTPostAPIChannelMessageJSONBody["components"]> | undefined;
  readonly mentionUserIds?: readonly string[] | undefined;
  readonly hitlKey?: string | undefined;
  readonly subagentActivity?: string | undefined;
  readonly terminal: boolean;
}

function renderBody(input: Omit<RenderInput, "terminal">): string {
  const sections: string[] = [];
  if (input.activity !== "") sections.push(`-# ${input.activity}`);
  // Put the child's progress under the parent turn's status line.
  if (input.subagentActivity !== undefined && input.subagentActivity !== "") {
    sections.push(`-# ↳ ${input.subagentActivity}`);
  }
  if (input.text !== "") sections.push(input.text);
  if (input.footer !== undefined && input.footer !== "") sections.push(`-# ${input.footer}`);
  if (input.notice !== undefined && input.notice !== "") sections.push(input.notice);
  return sections.join("\n");
}

/** Send notices separately so Discord notifies users about a new request. */
function liveChunk(input: RenderInput): string {
  if (input.card) return input.card.text;
  const { notice: _notice, terminal: _terminal, hitlKey: _hitlKey, ...bodyInput } = input;
  const body = renderBody(bodyInput);
  return body.length <= MAX_MESSAGE_CHARS ? body : preview(body, LIVE_CONTINUES);
}

/** Close an unfinished code fence so the continuation notice stays visible. */
function preview(body: string, notice: string): string {
  const fence = "\n```";
  const suffix = `\n\n${notice}`;
  const text = sliceText(body, MAX_MESSAGE_CHARS - fence.length - suffix.length - 1).trimEnd();
  const open = (text.match(/^\s*```/gmu)?.length ?? 0) % 2 === 1;
  return `${text}…${open ? fence : ""}${suffix}`;
}

/** Keep every character and fit the largest wire payload in the ten overflow slots. */
export function finalChunks(body: string): string[] {
  const chunks: string[] = [];
  let remaining = body;
  while (remaining.length > MAX_MESSAGE_CHARS) {
    const prefix = sliceText(remaining, MAX_MESSAGE_CHARS);
    const split = Math.max(prefix.lastIndexOf("\n"), prefix.lastIndexOf(" ")) + 1;
    const cut = split >= 1_500 ? split : prefix.length;
    chunks.push(remaining.slice(0, cut));
    remaining = remaining.slice(cut);
  }
  chunks.push(remaining);
  return chunks;
}

function hash(content: string): string {
  return createHash("sha256").update(content).digest("base64url").slice(0, 16);
}

function anchorHash(
  content: string,
  components: NonNullable<RESTPostAPIChannelMessageJSONBody["components"]>,
): string {
  return hash(JSON.stringify([content, components]));
}

/** A message someone deleted underneath us is not an error worth failing on. */
function isMissingMessage(error: RenderWriteError): boolean {
  return error instanceof UpstreamError && error.service === "discord" && error.status === 404;
}

/** Retry uncertain writes so reconciliation can find an upload that already succeeded. */
function refusedUpload(error: RenderWriteError): boolean {
  return (
    error instanceof UpstreamError &&
    error.service === "discord" &&
    [400, 403, 413, 415].includes(error.status)
  );
}

function nonce(messageId: string, index: number): string {
  // A Discord snowflake and two-digit index fit within the 25-character limit.
  return `${messageId}:${index}`;
}

/** Give each question its own nonce so Discord only deduplicates retries. */
function requestNonce(messageId: string, key: string): string {
  return `${messageId}:${hash(key).slice(0, 4)}`;
}

type RenderWriteError = DiscordError | Transient;

interface RendererDeps {
  readonly latestClaim: () => ReturnType<ConversationStore["hitl"]["latest"]>;
  readonly loadArtifact?: ArtifactLoader | undefined;
  readonly rest: DiscordRest;
  readonly seal?: boolean;
  readonly channelId: string;
  readonly sourceMessageId: string;
  readonly replyToMessageId?: string | undefined;
  /** Save progress under the lease after every visible change. */
  readonly checkpoint: (state: RendererProjection) => Promise<boolean>;
  /** Renews and verifies ownership immediately before every Discord mutation. */
  readonly verifyLease: (messageId?: string) => Promise<boolean>;
}

interface RenderContext {
  readonly deps: RendererDeps;
  readonly state: RendererProjection;
}

async function checkpoint(rendering: RenderContext): Promise<Result<undefined, Transient>> {
  if (await rendering.deps.checkpoint(rendering.state)) return Result.ok(undefined);
  return Result.err(
    new Transient({
      operation: "checkpoint Discord render projection",
      detail: "render lease was lost",
    }),
  );
}

async function verifyLease(
  rendering: RenderContext,
  messageId?: string,
): Promise<Result<undefined, Transient>> {
  if (await rendering.deps.verifyLease(messageId)) return Result.ok(undefined);
  return Result.err(
    new Transient({
      operation: "verify Discord render lease",
      detail: "render lease was lost",
    }),
  );
}

async function createAnchor(
  rendering: RenderContext,
  content: string,
  components: NonNullable<RESTPostAPIChannelMessageJSONBody["components"]>,
): Promise<Result<undefined, RenderWriteError>> {
  const { deps, state } = rendering;
  const owned = await verifyLease(rendering);
  if (Result.isError(owned)) return owned;
  const postNonce = state.anchorGeneration
    ? hash(`anchor:${deps.sourceMessageId}:${state.anchorGeneration}`)
    : nonce(deps.sourceMessageId, 0);
  const created =
    deps.replyToMessageId === undefined
      ? await deps.rest.postMessage(deps.channelId, {
          content,
          components,
          allowed_mentions: { parse: [] },
          nonce: postNonce,
          enforce_nonce: true,
        })
      : await deps.rest.reply(
          deps.channelId,
          deps.replyToMessageId,
          content,
          postNonce,
          components,
        );
  if (Result.isError(created)) return created;
  state.anchorMessageId = created.value.id;
  const responseMatches = created.value.content === content && components.length === 0;
  if (responseMatches) state.anchorContentHash = anchorHash(content, components);
  else delete state.anchorContentHash;
  const saved = await checkpoint(rendering);
  return Result.isError(saved) || responseMatches
    ? saved
    : writeAnchor(rendering, content, components, false);
}

/** A replay must reuse the replacement nonce, never the deleted message's original nonce. */
function forgetAnchor(state: RendererProjection) {
  delete state.sealed;
  delete state.anchorMessageId;
  delete state.anchorContentHash;
  delete state.artifactHash;
  delete state.artifactMessageId;
  delete state.attachmentIds;
  delete state.embedHash;
  delete state.embedMessageId;
  state.anchorGeneration = (state.anchorGeneration ?? 0) + 1;
}

async function resetAnchor(rendering: RenderContext) {
  forgetAnchor(rendering.state);
  return checkpoint(rendering);
}

async function writeAnchor(
  rendering: RenderContext,
  content: string,
  components: NonNullable<RESTPostAPIChannelMessageJSONBody["components"]>,
  allowRecreate: boolean,
): Promise<Result<undefined, RenderWriteError>> {
  const { deps, state } = rendering;
  const contentHash = anchorHash(content, components);
  if (state.anchorContentHash === contentHash) return Result.ok(undefined);
  if (state.anchorMessageId === undefined) return createAnchor(rendering, content, components);

  const owned = await verifyLease(rendering, state.anchorMessageId);
  if (Result.isError(owned)) return owned;
  const edited = await deps.rest.editMessage(
    deps.channelId,
    state.anchorMessageId,
    content,
    components,
  );
  if (Result.isOk(edited)) {
    state.anchorContentHash = contentHash;
    return checkpoint(rendering);
  }
  if (!(allowRecreate && isMissingMessage(edited.error))) {
    return edited;
  }

  const saved = await resetAnchor(rendering);
  return Result.isError(saved) ? saved : createAnchor(rendering, content, components);
}

async function createOverflow(
  rendering: RenderContext,
  index: number,
  content: string,
  contentHash: string,
): Promise<Result<undefined, RenderWriteError>> {
  const { deps, state } = rendering;
  const owned = await verifyLease(rendering);
  if (Result.isError(owned)) return owned;
  // Keep a deleted slot in the checkpoint until Discord confirms its replacement.
  const previous = state.overflow[index];
  const created = await deps.rest.postMessage(deps.channelId, {
    content,
    allowed_mentions: { parse: [] },
    nonce: previous
      ? hash(`overflow:${deps.sourceMessageId}:${previous.messageId}`)
      : nonce(deps.sourceMessageId, index + 1 < HITL_NONCE_INDEX ? index + 1 : index + 2),
    enforce_nonce: true,
  });
  if (Result.isError(created)) return created;
  const createdProjection: RendererProjection["overflow"][number] = {
    messageId: created.value.id,
  };
  if (created.value.content === content) createdProjection.contentHash = contentHash;
  state.overflow[index] = createdProjection;
  const saved = await checkpoint(rendering);
  if (Result.isError(saved) || created.value.content === content) return saved;

  const renewed = await verifyLease(rendering, created.value.id);
  if (Result.isError(renewed)) return renewed;
  const edited = await deps.rest.editMessage(deps.channelId, created.value.id, content);
  if (Result.isError(edited)) return edited;
  createdProjection.contentHash = contentHash;
  return checkpoint(rendering);
}

async function writeOverflow(
  rendering: RenderContext,
  chunks: readonly string[],
): Promise<Result<undefined, RenderWriteError>> {
  const { deps, state } = rendering;
  for (const [index, content] of chunks.entries()) {
    const contentHash = hash(content);
    const existing = state.overflow[index];
    if (existing?.contentHash === contentHash) continue;
    if (existing === undefined) {
      const created = await createOverflow(rendering, index, content, contentHash);
      if (Result.isError(created)) return created;
      continue;
    }

    const owned = await verifyLease(rendering, existing.messageId);
    if (Result.isError(owned)) return owned;
    const edited = await deps.rest.editMessage(deps.channelId, existing.messageId, content);
    if (Result.isOk(edited)) {
      existing.contentHash = contentHash;
      const saved = await checkpoint(rendering);
      if (Result.isError(saved)) return saved;
      continue;
    }
    if (!isMissingMessage(edited.error)) return edited;

    const recreated = await createOverflow(rendering, index, content, contentHash);
    if (Result.isError(recreated)) return recreated;
  }
  return removeStaleOverflow(rendering, chunks.length);
}

function forgetRequest(state: RendererProjection) {
  state.replacedRequestId = state.hitlMessageId;
  delete state.hitlMessageId;
  delete state.hitlContentHash;
  delete state.hitlRequestKey;
}

function questionNonce(source: string, state: RendererProjection, key?: string): string {
  if (state.replacedRequestId)
    return hash(`request:${source}:${state.replacedRequestId}:${key ?? ""}`);
  return key === undefined ? nonce(source, HITL_NONCE_INDEX) : requestNonce(source, key);
}

/** Rebuild the same receipt after a restart once Eve acknowledges the decision. */
async function closeApproval(
  { deps }: RenderContext,
  key: string,
  id: string,
): Promise<Result<undefined, RenderWriteError>> {
  const result = await deps.latestClaim();
  if (Result.isError(result))
    return Result.err(
      new Transient({ operation: "read approval", detail: "Invalid approval record" }),
    );
  const claim = result.value;
  const matching = claim !== undefined && approvalKey(claim.requestId) === key ? claim : undefined;
  if (matching?.status === "forwarding") {
    return Result.err(
      new Transient({ operation: "settle approval", detail: "Waiting for Eve acknowledgement" }),
    );
  }
  return deps.rest.editMessage(deps.channelId, id, "", [approvalReceipt(matching?.receipt)]);
}

/** Clear stale controls but preserve the question and decision in the thread. */
async function retireRequestMessage(
  rendering: RenderContext,
): Promise<Result<undefined, RenderWriteError>> {
  const { deps, state } = rendering;
  if (state.hitlMessageId === undefined) return Result.ok(undefined);
  const owned = await verifyLease(rendering, "clear");
  if (Result.isError(owned)) return owned;
  const cleared = state.hitlRequestKey?.startsWith("approval:")
    ? await closeApproval(rendering, state.hitlRequestKey, state.hitlMessageId)
    : await deps.rest.clearComponents(deps.channelId, state.hitlMessageId);
  if (Result.isError(cleared) && !isMissingMessage(cleared.error)) return cleared;
  delete state.hitlMessageId;
  delete state.hitlContentHash;
  delete state.hitlRequestKey;
  return checkpoint(rendering);
}

/** Both a successful edit and a new prompt establish the current request. */
function saveRequest(rendering: RenderContext, contentHash: string, requestKey?: string) {
  rendering.state.hitlContentHash = contentHash;
  if (requestKey !== undefined) rendering.state.hitlRequestKey = requestKey;
  return checkpoint(rendering);
}

/** Discord only sends notifications for new messages. Allow mentions only for the people this request names. */
async function writeHitl(
  rendering: RenderContext,
  notice: string | undefined,
  components: NonNullable<RESTPostAPIChannelMessageJSONBody["components"]>,
  mentionUserIds: readonly string[],
  requestKey: string | undefined,
): Promise<Result<undefined, RenderWriteError>> {
  const { deps, state } = rendering;
  const content = notice ?? "";
  const wanted = content !== "" || components.length > 0;

  const superseded =
    state.hitlRequestKey !== undefined &&
    requestKey !== undefined &&
    state.hitlRequestKey !== requestKey;
  if (superseded) {
    const retired = await retireRequestMessage(rendering);
    if (Result.isError(retired)) return retired;
  }

  if (!wanted) return retireRequestMessage(rendering);

  const contentHash = anchorHash(content, components);
  if (state.hitlMessageId !== undefined && state.hitlContentHash === contentHash) {
    return Result.ok(undefined);
  }

  const owned = await verifyLease(rendering, state.hitlMessageId);
  if (Result.isError(owned)) return owned;

  if (state.hitlMessageId !== undefined) {
    const edited = await deps.rest.editMessage(
      deps.channelId,
      state.hitlMessageId,
      content,
      components,
    );
    if (Result.isOk(edited)) return saveRequest(rendering, contentHash, requestKey);
    if (!isMissingMessage(edited.error)) return edited;
    forgetRequest(state);
    const saved = await checkpoint(rendering);
    if (Result.isError(saved)) return saved;
    const renewed = await verifyLease(rendering);
    if (Result.isError(renewed)) return renewed;
  }

  const created = await deps.rest.postMessage(deps.channelId, {
    ...(components[0]?.type === ComponentType.Container
      ? { flags: MessageFlags.IsComponentsV2 }
      : { content }),
    components,
    allowed_mentions: { parse: [], users: [...mentionUserIds] },
    nonce: questionNonce(deps.sourceMessageId, state, requestKey),
    enforce_nonce: true,
  });
  if (Result.isError(created)) return created;
  state.hitlMessageId = created.value.id;
  return saveRequest(rendering, contentHash, requestKey);
}

/** Remove the anchor when the turn finishes without a response. */
async function removeAnchor(
  rendering: RenderContext,
): Promise<Result<undefined, RenderWriteError>> {
  const { deps, state } = rendering;
  if (state.anchorMessageId === undefined) return Result.ok(undefined);
  const owned = await verifyLease(rendering, "delete");
  if (Result.isError(owned)) return owned;
  const removed = await deps.rest.deleteMessage(deps.channelId, state.anchorMessageId);
  if (Result.isError(removed) && !isMissingMessage(removed.error)) return removed;
  return resetAnchor(rendering);
}

async function removeStaleOverflow(
  rendering: RenderContext,
  keep: number,
): Promise<Result<undefined, RenderWriteError>> {
  const { deps, state } = rendering;
  while (state.overflow.length > keep) {
    const stale = state.overflow.at(-1);
    if (stale === undefined) break;
    const owned = await verifyLease(rendering, "delete");
    if (Result.isError(owned)) return owned;
    const deleted = await deps.rest.deleteMessage(deps.channelId, stale.messageId);
    if (Result.isError(deleted)) return deleted;
    state.overflow.pop();
    const saved = await checkpoint(rendering);
    if (Result.isError(saved)) return saved;
  }
  return Result.ok(undefined);
}

async function writeArtifacts(
  rendering: RenderContext,
  artifacts: readonly RenderArtifact[],
  markdown?: ReturnType<typeof markdownReply>,
): Promise<Result<undefined, RenderWriteError>> {
  const { deps, state } = rendering;
  const files = markdown ? [...artifacts, markdown.descriptor] : artifacts;
  if (files.length === 0 && state.artifactHash === undefined) return Result.ok(undefined);
  const artifactHash = hash(JSON.stringify(files));
  const messageId = state.anchorMessageId;
  if (state.artifactHash === artifactHash && state.artifactMessageId === messageId)
    return Result.ok(undefined);
  if (!messageId)
    return Result.err(
      new Transient({ operation: "render artifacts", detail: "Reply message missing" }),
    );
  const load: ArtifactLoader = async (descriptor) => {
    if (markdown && descriptor === markdown.descriptor) return Result.ok(markdown.data);
    if (deps.loadArtifact) return deps.loadArtifact(descriptor);
    return Result.err(
      new Transient({ operation: "render artifacts", detail: "Attachment loader missing" }),
    );
  };
  const result = await deps.rest.syncAttachments(deps.channelId, messageId, files, load, () =>
    deps.verifyLease(messageId),
  );
  if (Result.isError(result)) return result;
  state.artifactHash = artifactHash;
  state.artifactMessageId = messageId;
  state.attachmentIds = result.value;
  return checkpoint(rendering);
}

/** Embeds ride on the anchor, like attachments, and are rewritten only when they change. */
async function writeEmbeds(
  rendering: RenderContext,
  embeds: readonly RenderEmbed[],
): Promise<Result<undefined, RenderWriteError>> {
  const { deps, state } = rendering;
  if (embeds.length === 0 && state.embedHash === undefined) return Result.ok(undefined);
  const embedHash = hash(JSON.stringify(embeds));
  const messageId = state.anchorMessageId;
  if (state.embedHash === embedHash && state.embedMessageId === messageId)
    return Result.ok(undefined);
  if (!messageId)
    return Result.err(
      new Transient({ operation: "render embeds", detail: "Reply message missing" }),
    );
  const owned = await verifyLease(rendering, messageId);
  if (Result.isError(owned)) return owned;
  const result = await deps.rest.setEmbeds(deps.channelId, messageId, embeds);
  if (Result.isError(result)) return result;
  state.embedHash = embedHash;
  state.embedMessageId = messageId;
  return checkpoint(rendering);
}

/** Persist text fallback across retries by reusing any overflow messages in the projection. */
async function writeAnswer(
  rendering: RenderContext,
  body: string,
  { artifacts = [], embeds = [], card }: RenderInput,
): Promise<Result<undefined, RenderWriteError>> {
  const buttons = card?.components ?? [];
  const markdown =
    body.length > MAX_MESSAGE_CHARS && rendering.state.overflow.length === 0
      ? markdownReply(card?.fullResult ?? body)
      : undefined;
  if (markdown && fitsReply([...artifacts, markdown.descriptor])) {
    // Keep the streaming anchor until Discord confirms that the file exists.
    if (rendering.state.anchorMessageId === undefined) {
      const posted = await writeAnchor(
        rendering,
        card?.text ?? preview(body, LIVE_CONTINUES),
        buttons,
        true,
      );
      if (Result.isError(posted)) return posted;
    }
    const attached = await writeArtifacts(rendering, artifacts, markdown);
    if (Result.isOk(attached)) {
      const anchor = await writeAnchor(
        rendering,
        card?.text ?? preview(body, FILE_NOTICE),
        buttons,
        false,
      );
      return Result.isError(anchor) ? anchor : writeEmbeds(rendering, embeds);
    }
    if (!refusedUpload(attached.error)) return attached;
  }
  const [head = "", ...tail] = finalChunks(body);
  const anchor = await writeAnchor(rendering, head, buttons, true);
  if (Result.isError(anchor)) return anchor;
  const overflow = await writeOverflow(rendering, tail);
  if (Result.isError(overflow)) {
    if (!isMissingMessage(overflow.error)) return overflow;
    // A missing continuation must never trigger a second copy of the anchor.
    return Result.err(
      new Transient({
        operation: "write overflow",
        detail: "Continuation disappeared during delivery",
      }),
    );
  }
  const embedded = await writeEmbeds(rendering, embeds);
  if (Result.isError(embedded)) return embedded;
  return writeArtifacts(rendering, artifacts);
}

/** Components V2 disables native embeds. Preserve their text and links in the answer. */
function embedText(embed: RenderEmbed): string {
  return [
    embed.author?.name,
    embed.author?.url,
    embed.title,
    embed.url,
    embed.description,
    ...(embed.fields ?? []).map(({ name, value }) => `**${name}**\n${value}`),
    embed.image?.url,
    embed.thumbnail?.url,
    embed.footer?.text,
    embed.timestamp,
  ]
    .filter(Boolean)
    .join("\n");
}

/** Keep a Markdown copy of long results when Discord accepts the upload. */
async function sealedContent(rendering: RenderContext, body: string, input: RenderInput) {
  const files = input.artifacts ?? [];
  const additions = (input.embeds ?? []).map(embedText);
  if (body.length > MAX_MESSAGE_CHARS && rendering.state.overflow.length === 0) {
    const markdown = markdownReply(input.card?.fullResult ?? body);
    const combined = [...files, markdown.descriptor];
    if (fitsReply(combined)) {
      const result = await writeArtifacts(rendering, files, markdown);
      if (Result.isOk(result)) {
        const summary = input.card?.text ?? preview(body, FILE_NOTICE);
        return Result.ok({ files: combined, text: [summary, ...additions].join("\n\n") });
      }
      if (!refusedUpload(result.error)) return result;
    }
  }
  const uploaded = await writeArtifacts(rendering, files);
  const text = [body, ...additions].filter(Boolean).join("\n\n");
  if (Result.isError(uploaded)) {
    if (!refusedUpload(uploaded.error)) return uploaded;
    // If Discord rejects the upload, still protect the original reply and its text.
    return Result.ok({ files: [], text });
  }
  return Result.ok({ files, text });
}

/** Only a terminal answer may cross Discord's irreversible format boundary. */
async function writeSealedAnswer(
  rendering: RenderContext,
  messageId: string,
  body: string,
  input: RenderInput,
): Promise<Result<undefined, RenderWriteError>> {
  const { deps, state } = rendering;
  const content = await sealedContent(rendering, body, input);
  if (Result.isError(content)) return content;
  const { files, text } = content.value;
  const [first = "", ...tail] = finalChunks(text);
  const controls = input.card?.components ?? [];
  const saved = await deps.rest.sealMessage(
    deps.channelId,
    messageId,
    [
      { type: ComponentType.TextDisplay, content: first },
      ...controls,
      ...files.map(
        (artifact) =>
          ({
            type: ComponentType.File,
            file: { url: `attachment://${remoteName(artifact)}` },
          }) as const,
      ),
    ],
    () => deps.verifyLease(messageId),
  );
  if (Result.isError(saved)) return saved;
  state.sealed = true;
  state.anchorContentHash = anchorHash(first, controls);
  delete state.embedHash;
  delete state.embedMessageId;
  const confirmed = await checkpoint(rendering);
  if (Result.isError(confirmed)) return confirmed;
  return writeOverflow(rendering, tail);
}

/** Keep the reply and input requests in sync with one dispatch's latest frame. */
export function createRenderer(deps: RendererDeps, state: RendererProjection) {
  const rendering: RenderContext = { deps, state };
  return {
    write: async (input: RenderInput): Promise<Result<undefined, RenderWriteError>> => {
      // Include child progress in the next checkpoint so the follower can detect a change.
      if (input.subagentActivity === undefined || input.subagentActivity === "") {
        delete state.subagentActivity;
      } else {
        state.subagentActivity = input.subagentActivity;
      }
      if (!input.terminal) {
        const anchor = await writeAnchor(
          rendering,
          liveChunk(input),
          input.card?.components ?? [],
          true,
        );
        if (Result.isError(anchor)) return anchor;
        return writeHitl(
          rendering,
          input.notice,
          input.components ?? [],
          input.mentionUserIds ?? [],
          input.hitlKey,
        );
      }
      const controls = await retireRequestMessage(rendering);
      if (Result.isError(controls)) return controls;
      const body = input.card?.fullText ?? renderBody(input);
      if (body === "") {
        const cleared = await removeAnchor(rendering);
        if (Result.isError(cleared)) return cleared;
        return removeStaleOverflow(rendering, 0);
      }
      if ((deps.seal || state.sealed) && state.anchorMessageId !== undefined)
        return writeSealedAnswer(rendering, state.anchorMessageId, body, input);
      const answer = await writeAnswer(rendering, body, input);
      if (Result.isOk(answer) || !isMissingMessage(answer.error)) return answer;
      // A moderator can remove the anchor between upload and preview. Recreate once under the same lease.
      const saved = await resetAnchor(rendering);
      return Result.isError(saved) ? saved : writeAnswer(rendering, body, input);
    },
  };
}
