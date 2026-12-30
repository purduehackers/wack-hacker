/** @fileoverview The member can use buttons or send text. Only the member can write their introduction. */

import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  LabelBuilder,
  ModalBuilder,
  StringSelectMenuBuilder,
  TextInputBuilder,
  TextInputStyle,
} from "discord.js";

import { introductions, projectFor, type ReadPosts } from "./discovery.ts";
import { topic, type Session } from "./store.ts";

const choices = {
  browse: "what would you like to see?",
  people: "what’s something you’d love to talk to someone about?",
  night: "what would you want to try at hack night?",
  build: "what kind of project do you have in mind?",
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
  return button(state, "email", "Event emails", "📬", state.email_offer ?? state.revision);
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
      ? "ask who else is going to hack night."
      : "what’s one thing you’d like to learn or make with someone here?";
  return {
    content: `say hi in #introductions with your name and a little about yourself. ${tip}`,
    components: [
      row(
        new ButtonBuilder()
          .setStyle(ButtonStyle.Link)
          .setURL(introductions)
          .setLabel("Open #introductions")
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
  after?: string,
) {
  const prefix = reply ? reply + "\n\n" : "";
  if (state.intro)
    return { content: reply || "you’re all set!! check your intro for replies :)", components: [] };
  if (!state.goal) return { ...opening(state), content: prefix + "what brings you here?" };
  if (!state.topics.length)
    return { content: prefix + choices[state.goal], components: [picker(state)] };
  if (state.email_requested || state.skipped) {
    const next = invitation(state);
    if (!state.email_requested) next.components[0]?.addComponents(email(state));
    return { ...next, content: prefix + next.content };
  }
  const project = !state.project || after ? await projectFor(state, read, now, after) : undefined;
  const actions = row(button(state, "skip", "Introduce myself", "👋"));
  if (project?.more && project.post)
    actions.addComponents(button(state, "more:" + project.post.id, "Show another", "🎲"));
  actions.addComponents(email(state));
  return {
    content: project ? prefix + project.text : reply || "what would you like to explore next?",
    post: project?.post,
    components: [actions],
  };
}
