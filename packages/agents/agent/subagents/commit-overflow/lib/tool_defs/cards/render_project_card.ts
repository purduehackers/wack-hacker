import { z } from "zod";

import {
  artifactScope,
  attachArtifacts,
  saveArtifact,
} from "../../../../../lib/artifacts/store.ts";
import { pfpInputSchema } from "../../../../../lib/commit-overflow/avatar.ts";
import { readMediaBody } from "../../../../../lib/discord/media.ts";
import { defineDomainTool as defineTool } from "../../../../../lib/policy/domain-tools.ts";
import { cardAlt, pixelAvatar, renderCard } from "../../card.ts";
import {
  NOT_IN_DISCORD,
  UNKNOWN_MEMBER,
  inDiscord,
  resolveMember,
  toolContext,
} from "../../context.ts";
import { readProfile } from "../../site.ts";

async function avatarFor(
  user: { id: string; avatar: string | null },
  signal: AbortSignal,
): Promise<Buffer | undefined> {
  const path = user.avatar
    ? `avatars/${user.id}/${user.avatar}.png?size=64`
    : `embed/avatars/${(BigInt(user.id) >> 22n) % 6n}.png`;
  try {
    const response = await fetch(`https://cdn.discordapp.com/${path}`, {
      redirect: "error",
      signal,
    });
    if (!response.ok) return undefined;
    return await pixelAvatar(await readMediaBody(response, 4_000_000));
  } catch {
    // The card still renders with a plain tile where the avatar would go.
    return undefined;
  }
}

export const render_project_card = defineTool({
  description:
    "Draw a member's Commit Overflow card as a PNG attached to the reply: avatar, project title and description, one green block per update on each season day, badge progress, streaks and their page link.",
  access: { risk: "read", minRole: "public" },
  requires: [
    "COMMIT_OVERFLOW_SECRET",
    "DISCORD_BOT_TOKEN",
    "ARTIFACT_READ_WRITE_TOKEN",
    "CHART_ATTACHMENTS_ENABLED",
  ],
  input: z.strictObject({ member: pfpInputSchema.shape.member }),
  execute: async ({ member }, ctx) => {
    const c = toolContext(ctx);
    if (!inDiscord(c)) return NOT_IN_DISCORD;
    // Attachments ride on the Discord dispatch. Without one there is no reply to attach to.
    if (!ctx.session.auth.current?.attributes.discordDispatchId) return NOT_IN_DISCORD;
    const user = await resolveMember(member, c);
    if (!user) return UNKNOWN_MEMBER;
    const profile = await readProfile(user.id, c.signal);
    if (!profile) {
      return {
        ok: false,
        error: `${user.username} has no Commit Overflow project this season.`,
      } as const;
    }
    const body = await renderCard(profile, await avatarFor(user, c.signal));
    const filename = `commit-overflow-${profile.handle.toLowerCase()}.png`;
    const alt = cardAlt(profile);
    const scope = artifactScope(ctx);
    const saved = await saveArtifact(scope, {
      key: ctx.callId,
      kind: "commit-overflow-card",
      filename,
      mediaType: "image/png",
      body,
      metadata: { alt },
    });
    await attachArtifacts([saved.id], scope);
    return {
      ok: true,
      filename,
      alt,
      page: profile.page,
      delivery: "Attached to the final Discord reply",
    } as const;
  },
});
