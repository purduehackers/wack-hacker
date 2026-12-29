/** @fileoverview Request event email setup from the member’s Discord form submission. */

import { Result } from "better-result";
import { LabelBuilder, ModalBuilder, TextInputBuilder, TextInputStyle } from "discord.js";
import { z } from "zod";

import { welcomePrefix } from "./cards.ts";
import { countUp, type WelcomeDeps, type WelcomeSession } from "./sessions.ts";

/** Request the settings link only when a member submits the form. */
export function emailModal() {
  const address = new TextInputBuilder()
    .setCustomId("email")
    .setStyle(TextInputStyle.Short)
    .setPlaceholder("you@purdue.edu")
    .setMaxLength(254)
    .setRequired(true);
  return new ModalBuilder()
    .setCustomId(welcomePrefix + "email")
    .setTitle("Get Event Emails")
    .addLabelComponents(
      new LabelBuilder()
        .setLabel("where should we send the setup link?")
        .setDescription("choose your weekly event emails and confirm from your inbox.")
        .setTextInputComponent(address),
    );
}

type Send = (url: string, options: RequestInit) => Promise<Response>;

/** The events site emails a one-time link. Only saving the settings enables weekly alerts. */
export async function requestEmail(email: string, send: Send = fetch) {
  const response = await Result.tryPromise(async () => {
    const result = await send("https://events.purduehackers.com/api/weekly", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "request", email }),
      redirect: "error",
      signal: AbortSignal.timeout(8000),
    });
    return result.ok && z.object({ ok: z.literal(true) }).safeParse(await result.json()).success;
  });
  return response.unwrapOr(false);
}

const EMAIL_ATTEMPTS = 3;
const settings = "[notification settings](https://events.purduehackers.com/notifications)";

/** Only the events site knows whether the member subsequently enabled notifications. */
export async function submitEmail(deps: WelcomeDeps, state: WelcomeSession, email: string) {
  const text = "email";
  const parsed = z.email().max(254).safeParse(email.trim());
  if (!parsed.success)
    return { text, reply: "that email looks a little off!! check the address and try again." };
  const claimed = await deps.redis.set(`welcome:email:${state.session}`, "1", { nx: true, ex: 60 });
  if (claimed !== "OK") return { text, reply: "give it a minute before requesting another link!!" };
  // Each attempt emails an address the member typed, so cap how many one session can trigger.
  if (
    (await countUp(deps.redis, `welcome:email-attempts:${state.session}`, 604_800)) > EMAIL_ATTEMPTS
  )
    return {
      text,
      reply: `that’s a few tries already!! you can still set it up from ${settings} :)`,
    };
  if (!(await deps.requestEmail(parsed.data)))
    return {
      text,
      milestone: "email_failed" as const,
      reply: `i couldn’t request the link just now. try ${settings} or try again in a minute!!`,
    };
  return {
    text,
    milestone: "email_requested" as const,
    reply:
      "check your inbox!! open the link, turn on weekly recommendations, pick workshops or shows and save your settings :)",
  };
}
