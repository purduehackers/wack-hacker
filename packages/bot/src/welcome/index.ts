/** @fileoverview Keep welcome DMs separate from all guild message handlers and slash commands. */

import { DISCORD_GUILD_ID, DISCORD_IDS } from "@repo/shared/discord";
import { Transient } from "@repo/shared/errors";
import type { RedisClient } from "@repo/shared/redis";
import type { Reporter } from "@repo/shared/result/observe";
import { Result } from "better-result";
import {
  ChannelType,
  Events,
  type Client,
  type Message,
  type ButtonInteraction,
  type ModalMessageModalSubmitInteraction,
  type StringSelectMenuInteraction,
} from "discord.js";

import type { Schedule } from "../framework/schedules.ts";
import type { CmsClient } from "../integrations/cms.ts";
import { welcomeActivity } from "./activity.ts";
import { acceptsEmail, welcomePrefix } from "./cards.ts";
import { emailModal } from "./email.ts";
import { recommend } from "./recommendations.ts";
import { deferReminder, remind, reminderSchedule } from "./reminders.ts";
import {
  leaveServer,
  readSession,
  registerJoin,
  sendWelcome,
  type WelcomeDeps,
} from "./sessions.ts";
import { advanceConversation, welcomeTurn, type WelcomeTurn } from "./turn.ts";

interface Gateway extends WelcomeDeps {
  redis: WelcomeDeps["redis"] & Pick<RedisClient, "eval">;
  reporter: Reporter;
  cms: Pick<CmsClient, "listUpcomingEvents">;
}

function recommendFor(client: Client<true>, deps: Gateway, user: string): WelcomeTurn["recommend"] {
  const lookup = async () => {
    const result = await Result.tryPromise(async () =>
      client.guilds.cache.get(DISCORD_GUILD_ID)?.members.fetch(user),
    );
    return result.unwrapOr(undefined);
  };
  return (profile, step) => recommend(profile, step, lookup, deps.redis, deps.cms);
}

const farewell = "see you around!! :)";
const retry = "something went wrong on my end!! try that again :)";
const outsideWindow = `hey!! i only chat here during your first week. come say hi in [#introductions](https://discord.com/channels/${DISCORD_GUILD_ID}/${DISCORD_IDS.channels.INTRODUCTIONS}) or ask anyone in the server :)`;

async function openEmailForm(deps: Gateway, button: ButtonInteraction) {
  const state = await readSession(deps.redis, button.user.id);
  if (!state || state.channel !== button.channelId || !acceptsEmail(state, button.message.id)) {
    await button.deferUpdate();
    return;
  }
  await button.showModal(emailModal());
  await deps.agent.record({ kind: "record", session: state.session, milestones: ["email_opened"] });
}

async function onEmail(deps: Gateway, modal: ModalMessageModalSubmitInteraction) {
  const email = modal.fields.getTextInputValue("email");
  await welcomeTurn(deps, {
    user: modal.user.id,
    channel: modal.channelId,
    id: modal.id,
    input: { via: "form", email, message: modal.message.id },
    recommend: recommendFor(modal.client, deps, modal.user.id),
    fail: async () => {
      await modal.followUp({ content: retry });
    },
    deliver: async (card) => {
      // Keep the previous recommendation visible in the DM.
      const next = await modal.followUp(card);
      await Result.tryPromise(() => modal.editReply({ components: [] }));
      return next.id;
    },
  });
}

async function onComponent(
  deps: Gateway,
  component: ButtonInteraction | StringSelectMenuInteraction,
) {
  await welcomeTurn(deps, {
    user: component.user.id,
    channel: component.channelId,
    id: component.id,
    input: {
      via: component.isButton() ? "button" : "select",
      key: component.customId.slice(welcomePrefix.length),
      message: component.message.id,
      values: component.isStringSelectMenu() ? component.values : [],
    },
    recommend: recommendFor(component.client, deps, component.user.id),
    fail: async () => {
      await component.followUp({ content: retry });
    },
    deliver: async (card) => {
      if (component.customId !== welcomePrefix + "skip")
        return (await component.editReply(card)).id;
      const next = await component.followUp(card);
      await Result.tryPromise(() => component.editReply({ components: [] }));
      return next.id;
    },
  });
}

async function onChat(deps: Gateway, message: Message) {
  const { channel } = message;
  if (channel.type !== ChannelType.DM || !message.content.trim() || message.system) return;
  if (!(await readSession(deps.redis, message.author.id))) {
    const hint = `welcome:dm-hint:${message.author.id}`;
    if ((await deps.redis.set(hint, "1", { nx: true, ex: 86_400 })) === "OK")
      await channel.send(outsideWindow);
    return;
  }
  await welcomeTurn(deps, {
    user: message.author.id,
    channel: channel.id,
    id: message.id,
    input: { via: "chat", text: message.content },
    recommend: recommendFor(message.client, deps, message.author.id),
    deliver: async (card, previous) => {
      const sent = await channel.send({ ...card, nonce: message.id, enforceNonce: true });
      await Result.tryPromise(() => channel.messages.edit(previous, { components: [] }));
      return sent.id;
    },
    fail: async () => {
      await channel.send(retry);
    },
    finish: async (previous) => {
      await Result.tryPromise(() => channel.messages.edit(previous, { components: [] }));
      await channel.send(farewell);
    },
  });
}

function activityDelivery(
  client: Client,
  deps: Gateway,
  user: string,
): Parameters<typeof advanceConversation>[3] {
  return async (state, card, mode) => {
    const operation = "welcome.activity";
    function failure() {
      deps.reporter.emit({ op: operation, status: "error" });
      return new Transient({ operation, detail: "welcome DM unavailable" });
    }
    const fetched = await Result.tryPromise({
      try: () => client.channels.fetch(state.channel),
      catch: failure,
    });
    if (Result.isError(fetched)) return Result.err(fetched.error);
    const channel = fetched.value;
    if (channel?.type !== ChannelType.DM || channel.recipientId !== user)
      return Result.err(failure());
    return Result.tryPromise({
      try: async () => {
        if (mode !== "edit") {
          const sent = await channel.send({
            ...card,
            nonce: (mode === "reminder" ? "r" : "p") + state.session.slice(0, 23),
            enforceNonce: true,
          });
          return sent.id;
        }
        await channel.messages.edit(state.message, card);
        return state.message;
      },
      catch: failure,
    });
  };
}

/** Serialize a member's rapid events so the next one sees their previous answers. */
function serializer(reporter: Reporter, op: string) {
  const pending = new Map<string, Promise<void>>();
  return (user: string, work: () => Promise<void>) => {
    const previous = pending.get(user);
    const task = Result.tryPromise(async () => {
      await previous;
      await work();
    }).then((result) => {
      if (Result.isError(result)) reporter.emit({ op, status: "error" });
      if (pending.get(user) === task) pending.delete(user);
    });
    pending.set(user, task);
    return task;
  };
}

/** Delete welcome transcripts once they pass the retention window. */
function retentionSchedule(deps: Gateway): Schedule {
  return {
    name: "welcome-retention",
    cron: "0 4 * * *",
    run: async () => {
      await deps.agent.prune();
      return Result.ok(undefined);
    },
  };
}

/** Public activity has its own queue so a slow model reply never delays tracking. */
export function attachWelcome(client: Client, gateway: Gateway): Schedule[] {
  const deps: Gateway = {
    ...gateway,
    scheduleReminder: (user, session) =>
      deferReminder(gateway.redis, { user, session }, Date.now()),
  };
  const enqueue = serializer(deps.reporter, "welcome.event");
  const enqueueActivity = serializer(deps.reporter, "welcome.activity");
  client.on(Events.GuildMemberAdd, (member) =>
    enqueue(member.id, () => registerJoin(deps, member)),
  );
  client.on(Events.GuildMemberUpdate, (previous, member) => {
    if ((previous.pending || previous.partial) && !member.pending)
      void enqueue(member.id, () => sendWelcome(deps, member));
  });
  client.on(Events.GuildMemberRemove, (member) => {
    if (member.guild.id === DISCORD_GUILD_ID)
      void enqueue(member.id, () => leaveServer(deps, member.id));
  });
  client.on(Events.MessageCreate, (message) => {
    if (message.author.bot) return;
    if (message.guildId === DISCORD_GUILD_ID)
      void enqueueActivity(message.author.id, () =>
        welcomeActivity(deps, message, (event) => {
          void enqueue(event.user, () =>
            advanceConversation(
              deps,
              event,
              recommendFor(message.client, deps, event.user),
              activityDelivery(message.client, deps, event.user),
            ),
          );
        }),
      );
    else if (!message.guildId) void enqueue(message.author.id, () => onChat(deps, message));
  });
  client.on(Events.InteractionCreate, (interaction) => {
    if (
      interaction.guildId ||
      !("customId" in interaction) ||
      !interaction.customId.startsWith(welcomePrefix)
    )
      return;
    const key = interaction.customId.slice(welcomePrefix.length);
    if (interaction.isButton() && key === "email") {
      const opening = Result.tryPromise(() => openEmailForm(deps, interaction));
      void opening.then((result) => {
        if (Result.isError(result)) deps.reporter.emit({ op: "welcome.form", status: "error" });
      });
      return;
    }
    if (key === "email" && interaction.isModalSubmit() && interaction.isFromMessage()) {
      const ack = Result.tryPromise(() => interaction.deferUpdate());
      void enqueue(interaction.user.id, async () => {
        if (Result.isOk(await ack)) await onEmail(deps, interaction);
      });
      return;
    }
    if (!interaction.isButton() && !interaction.isStringSelectMenu()) return;
    const ack = Result.tryPromise(() => interaction.deferUpdate());
    void enqueue(interaction.user.id, async () => {
      if (Result.isOk(await ack)) await onComponent(deps, interaction);
    });
  });
  return [
    reminderSchedule(deps.redis, (entry) =>
      enqueue(entry.user, () => remind(deps, entry, activityDelivery(client, deps, entry.user))),
    ),
    retentionSchedule(deps),
  ];
}
