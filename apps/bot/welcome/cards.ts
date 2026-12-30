/** @fileoverview The member can use buttons or send text. Only the member can write their introduction. */

import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  LabelBuilder,
  ModalBuilder,
  StringSelectMenuBuilder,
  TextInputBuilder,
  TextInputStyle,
} from "discord.js";

import { introductions, projectFor, type ReadPosts } from "./discovery.ts";
import { topic, type Session } from "./store.ts";

const choices = {
  browse: "i’ve got something to show you!! what catches your eye?",
  people: "let’s find your people!! what are you into?",
  night: "what would you want to see someone making at hack night?",
  build: "what kind of project would you like to work on?",
};
const interests = {
  software: ["💻", "Software"],
  hardware: ["🔧", "Hardware"],
  design: ["🎨", "Art & Design"],
  music: ["🎵", "Music"],
  games: ["🎮", "Games"],
  exploring: ["🧭", "Surprise Me"],
} as const;

function control(state: Session, action: string, revision = state.revision) {
  return `welcome:${state.id}:${revision}:${action}`;
}
function button(
  state: Session,
  action: string,
  label: string,
  emoji: string,
  revision = state.revision,
) {
  return new ButtonBuilder()
    .setStyle(ButtonStyle.Secondary)
    .setCustomId(control(state, action, revision))
    .setLabel(label)
    .setEmoji(emoji);
}
function row(...items: ButtonBuilder[]) {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(...items);
}
/** Offer four paths into one conversation after screening. */
export function opening(state: Session) {
  return {
    content:
      "hey!! welcome to purdue hackers :)\n\nwe’re a community of purdue students building ambitious projects across software, hardware, design, music, and more. let me show you around!!\n\nwhat brings you here?\n\n-# i’m a robot. you can also just chat with me or type stop to end this welcome.",
    components: [
      row(
        button(state, "browse", "Just Looking Around", "👀"),
        button(state, "people", "Meet People", "👋"),
      ),
      row(
        button(state, "night", "Hack Night", "🌙"),
        button(state, "build", "Work on a Project", "🛠️"),
      ),
    ],
  };
}
function picker(state: Session) {
  const menu = new StringSelectMenuBuilder()
    .setCustomId(control(state, "topics"))
    .setPlaceholder("pick one or more interests")
    .setMaxValues(topic.options.length)
    .addOptions(
      topic.options.map((value) => ({
        value,
        label: interests[value][1],
        emoji: interests[value][0],
      })),
    );
  return new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(menu);
}
function email(state: Session) {
  return button(
    state,
    "email",
    "Get Event Emails",
    "📬",
    state.email_offer ?? state.revision,
  ).setStyle(ButtonStyle.Primary);
}

/** Keep the form bound to the member’s original offer. */
export function emailModal(id: string) {
  const field = new TextInputBuilder()
    .setCustomId("address")
    .setStyle(TextInputStyle.Short)
    .setPlaceholder("you@purdue.edu")
    .setMaxLength(254)
    .setRequired(true);
  return new ModalBuilder()
    .setCustomId(id)
    .setTitle("Get Event Emails")
    .addLabelComponents(
      new LabelBuilder()
        .setLabel("where should we send the setup link?")
        .setDescription("you’ll choose your weekly email settings from your inbox.")
        .setTextInputComponent(field),
    );
}

/** Give the member prompts for their own post. */
export function invitation(state: Session) {
  const tip =
    state.goal === "night"
      ? "ask who else is going to hack night!!"
      : "ask a question someone here could help you with. what’s one part you’d like a second pair of eyes on?";
  return {
    content: `say hi in [#introductions](${introductions}) with your name, a little about yourself, and something you’re making or want to try :)\n\n${tip}\n\ni’ll look for someone to meet once you post!!`,
    components: [
      row(
        new ButtonBuilder()
          .setStyle(ButtonStyle.Link)
          .setURL(introductions)
          .setLabel("Introduce Yourself")
          .setEmoji("👋"),
      ),
    ],
  };
}

/** Keep the next action available after a free-text reply. */
export async function card(
  state: Session,
  read: ReadPosts,
  now: number,
  reply: string,
  showProject: boolean,
) {
  const prefix = reply ? reply + "\n\n" : "";
  if (state.intro)
    return { content: reply || "you’re all set!! check your intro for replies :)", components: [] };
  if (!state.goal) return { ...opening(state), content: prefix + "what brings you here?" };
  if (!state.topics.length)
    return { content: prefix + choices[state.goal], components: [picker(state)] };
  if (state.email_requested || state.skipped) {
    const next = invitation(state);
    if (!state.email_requested) next.components.push(row(email(state)));
    return { ...next, content: prefix + next.content };
  }
  const project = showProject ? await projectFor(state, read, now) : undefined;
  const work = project ? project.text + "\n\n" : "";
  return {
    content:
      prefix + work + "want weekly emails about events you’d like? i can send you a setup link!!",
    embeds: project?.image ? [new EmbedBuilder().setImage(project.image)] : [],
    components: [row(email(state), button(state, "skip", "Skip to Introductions", "👋"))],
  };
}
