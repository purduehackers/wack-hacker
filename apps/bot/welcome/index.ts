/** @fileoverview The community daemon owns join screening, private interactions and one daytime reminder. */

import { DISCORD_GUILD_ID } from "@wack/discord/constants.ts";
import { canUseBot, stagingDenied } from "@wack/discord/staging.ts";
import { Result } from "better-result";
import {
  Events,
  GuildMemberFlags,
  type GuildMember,
  type Client,
  type Interaction,
  type User,
} from "discord.js";

import type { Ledger } from "../coordination.ts";
import type { Schedule } from "../framework/schedules.ts";
import type { Tasks } from "../lifecycle.ts";
import { welcomeMode, type Settings } from "../settings.ts";
import { participation } from "./activity.ts";
import { emailModal, invitation } from "./cards.ts";
import { introductions, publicPosts } from "./discovery.ts";
import { accepts, answer, greet, type Answer, type Delivery, type Journey } from "./journey.ts";
import { week, WelcomeStore, type Session } from "./store.ts";

type Member = Pick<GuildMember, "id" | "pending" | "joinedTimestamp"> & {
  guild: { id: string };
  user: { bot: boolean };
  flags: Pick<GuildMember["flags"], "has">;
};

/** An update after screening can release a recorded join, never enroll an existing member. */
export async function screen(
  journey: Journey,
  member: Member,
  added: boolean,
  now: number,
  send: Parameters<typeof greet>[4],
) {
  const joined = member.joinedTimestamp;
  if (
    member.guild.id !== DISCORD_GUILD_ID ||
    member.user.bot ||
    !joined ||
    now - joined >= week ||
    member.flags.has(GuildMemberFlags.DidRejoin) ||
    !(await journey.renew())
  )
    return;
  if (added) await journey.store.join(member.id, joined);
  if (!member.pending) await greet(journey, member.id, joined, now, send);
}

function scheduler(
  client: Client<true>,
  store: WelcomeStore,
  mode: "direct" | "guild",
  config: Settings,
): Schedule[] {
  const retention: Schedule = {
    name: "welcome-retention",
    cron: "0 4 * * *",
    async run({ renew }) {
      if (await renew()) await store.prune(Date.now());
      return Result.ok();
    },
  };
  if (mode === "direct") return [retention];
  return [
    retention,
    {
      name: "welcome-reminder",
      cron: "*/15 11-19 * * *",
      async run({ renew }) {
        for (const due of await store.due(Date.now())) {
          if (!canUseBot(config, due.member)) continue;
          const guild = client.guilds.cache.get(DISCORD_GUILD_ID);
          if (!guild || !(await renew())) break;
          const member = await Result.tryPromise(() =>
            guild.members.fetch({ user: due.member, force: true }),
          );
          if (
            Result.isError(member) ||
            member.value.pending ||
            member.value.joinedTimestamp !== due.joined
          )
            continue;
          const current = await store.remind(due.id, Date.now());
          if (!current || !(await renew())) continue;
          const message = invitation(current);
          const sent = await Result.tryPromise(() =>
            member.value.send({
              ...message,
              nonce: "r" + current.id.slice(0, 23),
              enforceNonce: true,
            }),
          );
          if (Result.isOk(sent))
            await store.record(current, sent.value.id, "reminder", message.content, Date.now());
        }
        return Result.ok();
      },
    },
  ];
}

type Enqueue = (user: string, run: () => Promise<void>) => Promise<void>;

function conversations(journey: Journey, ledger: Ledger, queue: Enqueue) {
  const { store } = journey;
  return async (member: User, id: string, input: Answer) => {
    const user = member.id;
    await queue(user, async () => {
      const key = "welcome:event:" + id;
      if (!(await ledger.cas(key, undefined, "processing", 604_800))) return;
      let submitted = false;
      async function deliver(message: Delivery) {
        submitted = true;
        return member.send({
          ...message,
          nonce: "forward" in message ? "p" + id : id,
          enforceNonce: true,
        });
      }
      const handled = await Result.tryPromise(async () => {
        const state = await store.find(user);
        if (!state || state.phase !== "active" || Date.now() >= state.joined + week) {
          if (
            "key" in input ||
            (await ledger.cas("welcome:redirect:" + user, undefined, "sent", 86_400))
          )
            await deliver({
              content: `come say hi in [#introductions](${introductions}) or mention me in the server!!`,
            });
          return;
        }
        await answer(journey, { state, event: id, input, now: Date.now(), send: deliver });
      });
      if (Result.isError(handled)) {
        if (!submitted && (await ledger.cas(key, "processing", "retry", 1)))
          await deliver({ content: "something went wrong on my end!! try that again :)" });
        console.warn("Welcome turn failed", { submitted });
      }
    });
  };
}

async function interact(
  journey: Journey,
  item: Interaction,
  turn: ReturnType<typeof conversations>,
  config: Settings,
) {
  if (
    item.guildId ||
    item.user.bot ||
    item.applicationId !== journey.store.bot ||
    !(item.isButton() || item.isStringSelectMenu() || item.isModalSubmit()) ||
    !item.customId.startsWith("welcome:")
  )
    return;
  const user = item.user.id;
  if (!canUseBot(config, user)) {
    if (await journey.renew()) await item.reply(stagingDenied);
    return;
  }
  const key = item.customId;
  if (item.isButton() && key.endsWith(":email")) {
    const state = await journey.store.find(user);
    if (!(await journey.renew())) return;
    if (state?.phase === "active" && Date.now() < state.joined + week && accepts(state, key))
      await item.showModal(emailModal(key));
    else
      await item.reply(
        "that form is closed. use your latest card or visit https://events.purduehackers.com/notifications",
      );
    return;
  }
  if (item.isModalSubmit() && !item.isFromMessage()) return;
  const ack = await Result.tryPromise(() => item.deferUpdate());
  if (Result.isError(ack)) return;
  const action = item.isStringSelectMenu()
    ? { key, values: item.values }
    : item.isModalSubmit()
      ? { key, email: item.fields.getTextInputValue("address") }
      : { key };
  await turn(item.user, item.id, action);
}

/** Serialize private turns per member. Public activity must not wait on the model. */
export function attachWelcome(
  client: Client<true>,
  ledger: Ledger,
  tasks: Tasks,
  store: WelcomeStore,
  config: Settings,
) {
  const mode = welcomeMode(config);
  if (mode === "off") return { event: undefined, schedules: [] };
  const renew = async () => !tasks.draining && (await ledger.renew());
  const read = publicPosts(client);
  const journey = { store, renew, read };
  const active = new Map<string, Promise<void>>();
  const queue: Enqueue = async (user, run) => {
    const previous = active.get(user);
    const current = tasks.track(async () => {
      await previous;
      if (await renew()) await run();
    });
    active.set(user, current);
    await current;
    if (active.get(user) === current) active.delete(user);
  };
  const turn = conversations(journey, ledger, queue);
  function join(member: GuildMember, added: boolean) {
    if (!canUseBot(config, member.id)) return;
    void queue(member.id, () =>
      screen(journey, member, added, Date.now(), (message, nonce) =>
        member.send({ ...message, nonce, enforceNonce: true }),
      ),
    );
  }
  if (mode === "guild") {
    client.on(Events.GuildMemberAdd, (member) => join(member, true));
    client.on(Events.GuildMemberUpdate, (before, member) => {
      if ((before.pending || before.partial) && !member.pending) join(member, false);
    });
    client.on(Events.GuildMemberRemove, (member) => {
      if (member.guild.id === DISCORD_GUILD_ID)
        void tasks.track(async () => {
          if (await renew()) await store.stop(member.id);
        });
    });
  }
  client.on(Events.MessageCreate, (message) => {
    if (message.guildId || message.author.bot || !message.content) return;
    void tasks.track(async () => {
      if (!canUseBot(config, message.author.id)) {
        if (await ledger.cas("welcome:event:" + message.id, undefined, "denied", 604_800))
          await message.author.send({
            content: stagingDenied,
            nonce: message.id,
            enforceNonce: true,
          });
        return;
      }
      if (mode === "direct" && !(await store.find(message.author.id))) return;
      if (message.content.trim().toLowerCase() === "stop") {
        if (!(await ledger.cas("welcome:event:" + message.id, undefined, "stop", 604_800))) return;
        await store.stop(message.author.id);
        if (await renew())
          await message.author.send({
            content:
              "got it!! i’ve stopped the welcome and cleared the saved chat for this session.",
            nonce: message.id,
            enforceNonce: true,
          });
        return;
      }
      await turn(message.author, message.id, { text: message.content });
    });
  });
  client.on(Events.InteractionCreate, (item) =>
    tasks.track(() => interact(journey, item, turn, config)),
  );
  async function notify(state: Session, content: string, event: string) {
    if (!canUseBot(config, state.member)) return;
    const current = await store.find(state.member);
    if (
      current?.id !== state.id ||
      current.phase !== "active" ||
      Date.now() >= current.joined + week ||
      !(await renew())
    )
      return;
    const sent = await Result.tryPromise(() =>
      client.users.send(state.member, { content, nonce: event, enforceNonce: true }),
    );
    if (Result.isOk(sent))
      await store.record(state, sent.value.id, "activity", content, Date.now());
  }
  return {
    event: mode === "guild" ? participation(store, read, notify) : undefined,
    schedules: scheduler(client, store, mode, config),
  };
}
