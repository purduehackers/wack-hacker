/** @fileoverview One question per DM. Text can supply all three answers at once. */

import { DISCORD_GUILD_ID, DISCORD_IDS } from "@repo/shared/discord";
import { goals, interests, type Choices } from "@repo/shared/welcome";
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  StringSelectMenuBuilder,
} from "discord.js";

import type { WelcomeSession } from "./sessions.ts";

const openingQuestion = "what brings you here?";
const intro = [
  "hey!! welcome to purdue hackers :)",
  "we’re a community of purdue students who build ambitious projects across hardware, robotics, design, software, music, and more.",
  "let me show you around!!",
  openingQuestion,
].join("\n\n");
const interestOptions = {
  software: { label: "Software", emoji: "💻" },
  hardware: { label: "Hardware", emoji: "🔧" },
  design: { label: "Art & Design", emoji: "🎨" },
  music: { label: "Music", emoji: "🎵" },
  games: { label: "Games", emoji: "🎮" },
  exploring: { label: "Surprise Me", emoji: "🧭" },
};

export const initialChoices: Choices = { goal: "unknown", interests: [], stage: "unknown" };
export const welcomePrefix = "welcome:";
const introHint = "-# ps: i'm a robot, you can also just chat with me!";
const server = `https://discord.com/channels/${DISCORD_GUILD_ID}`;
const introductions = `${server}/${DISCORD_IDS.channels.INTRODUCTIONS}`;

function button(key: string, emoji: string, label: string) {
  return new ButtonBuilder()
    .setCustomId(welcomePrefix + key)
    .setEmoji(emoji)
    .setLabel(label)
    .setStyle(ButtonStyle.Secondary);
}

function buttons(...items: ButtonBuilder[]) {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(items);
}

type Progress = Pick<WelcomeSession, "email" | "social" | "suggestedPost">;

export interface Suggestion {
  text?: string;
  image?: string | undefined;
  peer?: { id: string; url: string; project?: boolean };
}

interface CardOptions extends Progress {
  reply?: string;
  suggestion?: Suggestion | undefined;
}

/** The first choice changes the question. Everyone reaches the same invitation. */
export function nextStep(profile: Choices, progress: Progress = {}) {
  if (profile.goal === "unknown") return "goal";
  if (!profile.interests.length) return "interests";
  if (!progress.email) return "email";
  return progress.social?.kind ?? "intro";
}

export type Step = ReturnType<typeof nextStep>;

/** A member can post while the modal is still open on their original project card. */
export function acceptsEmail(state: WelcomeSession, message: string) {
  if (state.email === "later") return state.openOffer === message || state.message === message;
  return state.message === message && nextStep(state.choices, state) === "email";
}

/** Reject stale buttons, forged selections and mutually exclusive answers. */
export function choose(profile: Choices, key: string, values: string[]) {
  const step = nextStep(profile);
  if (step === "goal") {
    const goal = goals.safeParse(key);
    if (goal.success) return { ...profile, goal: goal.data };
  }
  if (step === "interests" && key === "interests") {
    const fields = interests.array().min(1).max(6).safeParse(values);
    if (fields.success) return { ...profile, interests: normalizeFields(fields.data) };
  }
  return profile;
}

/** A specific interest takes precedence over the undecided option. */
export function normalizeFields(fields: Choices["interests"]) {
  const selected = [...new Set(fields)];
  return selected.length > 1 ? selected.filter((topic) => topic !== "exploring") : selected;
}

function link(emoji: string, label: string, url: string) {
  return new ButtonBuilder().setStyle(ButtonStyle.Link).setURL(url).setEmoji(emoji).setLabel(label);
}

function interestsPrompt(goal: Choices["goal"]) {
  if (goal === "people") return "let’s find your people!! what are you into?";
  if (goal === "night") return "what would you want to see someone making there?";
  if (goal === "build") return "let’s find a project to dig into!! what are you into?";
  return "i’ve got something to show you!! what catches your eye?";
}

/** Use these names in conversation without inserting UI emoji or title case. */
export function topicNames(profile: Choices) {
  return profile.interests
    .filter((topic) => topic !== "exploring")
    .map((topic) => interestOptions[topic].label.toLowerCase())
    .join(" + ");
}

function introTip(profile: Choices) {
  if (profile.goal === "night") return "ask who else is going to hack night!!";
  if (profile.stage === "building") return "what’s one part you’d love a second pair of eyes on?";
  switch (profile.interests[0]) {
    case "design":
      return "ask if anyone wants to swap sketches or share what they’re designing :)";
    case "hardware":
      return "ask if anyone’s built something like it before :)";
    case "software":
      return "ask what other people are building or what tools they’d try :)";
    case "music":
      return "ask if anyone wants to trade demos or make something together :)";
    case "games":
      return "ask if anyone’s making a game you could playtest :)";
    default:
      return "end with a question someone here could help you with :)";
  }
}

function invitation(profile: Choices) {
  const topics = topicNames(profile);
  const lead = topics ? `let’s meet some other people into ${topics}!!` : "come meet some people!!";
  return `${lead}\n\nsay hi in #introductions with your name, a little about yourself, and something you’re making or want to try.\n\n${introTip(profile)}\n\ni’ll look for someone to meet once you post :)`;
}

/** One invitation with a concrete conversation starter when a member pauses after the project. */
export function reminderCard(profile: Choices): ReturnType<typeof welcomeCard> {
  const topics = topicNames(profile);
  const lead = topics
    ? `want to meet someone else into ${topics}?`
    : "want to meet someone before hack night?";
  return {
    content: `hey!! ${lead}\n\ntry sharing your name, a little about yourself and one thing you’d love to make in #introductions. ${introTip(profile)}\n\n-# you can also just chat with me!!`,
    components: [buttons(link("👋", "Introduce Yourself", introductions))],
    embeds: [],
    allowedMentions: { parse: [] },
  };
}

function question(profile: Choices, options: CardOptions) {
  const detail = options.suggestion?.text;
  switch (nextStep(profile, options)) {
    case "goal":
      return {
        text: options.reply ? openingQuestion : intro,
        rows: [
          buttons(
            button("browse", "👀", "Just Looking Around"),
            button("people", "👋", "Meet People"),
          ),
          buttons(button("night", "🌙", "Hack Night"), button("build", "🛠️", "Work on a Project")),
        ],
      };
    case "interests":
      return {
        text: [detail, interestsPrompt(profile.goal) + " pick as many as you like :)"]
          .filter(Boolean)
          .join("\n\n"),
        rows: [
          new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
            new StringSelectMenuBuilder()
              .setCustomId(welcomePrefix + "interests")
              .setPlaceholder("Choose Your Interests")
              .setMinValues(1)
              .setMaxValues(6)
              .addOptions(
                Object.entries(interestOptions).map(([value, option]) => ({ ...option, value })),
              ),
          ),
        ],
      };
    case "email":
      return {
        text: [
          detail,
          "want a heads-up about workshops and shows? we’ll email you once a week when there’s something coming up!!",
          "then let’s find someone you can build with :)",
        ]
          .filter(Boolean)
          .join("\n\n"),
        rows: [
          buttons(
            button("email", "📬", "Get Event Emails").setStyle(ButtonStyle.Primary),
            button("skip", "👋", "Skip to Introductions"),
          ),
        ],
      };
    case "intro":
      return {
        text: invitation(profile),
        rows: [buttons(link("👋", "Introduce Yourself", introductions))],
      };
    case "introduced":
      return {
        text:
          detail ??
          "saw your intro!! find someone else who just joined and ask about something they mentioned :)",
        rows: [
          buttons(
            link(
              "💬",
              options.suggestion?.peer?.project
                ? "Join the Discussion"
                : options.suggestion?.peer
                  ? "Read Their Intro"
                  : "Meet Someone",
              options.suggestion?.peer?.url ?? introductions,
            ),
          ),
        ],
      };
    case "reply": {
      const target = options.social;
      const url =
        target?.kind === "reply" ? `${server}/${target.channel}/${target.message}` : introductions;
      return {
        text: "someone replied to your intro!! see what they said and ask them about something you’re curious about :)",
        rows: [buttons(link("💬", "Read Their Reply", url))],
      };
    }
    case "connected":
      return {
        text: ["you’ve met someone here!! want to keep the conversation going in person?", detail]
          .filter(Boolean)
          .join("\n\n"),
        rows: [],
      };
  }
}

/** Return one focused decision at a time. Clear any project image on the next edit. */
export function welcomeCard(profile: Choices, options: CardOptions = {}) {
  const prompt = question(profile, options);
  const hint = prompt.text === intro ? introHint : "-# you can also just chat with me!!";
  const image = options.suggestion?.image;
  return {
    content: [
      options.reply,
      prompt.text,
      options.social &&
      options.email === "requested" &&
      !options.reply &&
      !options.suggestedPost &&
      !options.suggestion?.peer
        ? "-# remember to save your email settings from the link in your inbox!!"
        : "",
      hint,
    ]
      .filter(Boolean)
      .join("\n\n"),
    components:
      options.email === "later"
        ? [...prompt.rows, buttons(button("email", "📬", "Get Event Emails"))]
        : prompt.rows,
    embeds: image ? [new EmbedBuilder().setImage(image)] : [],
    allowedMentions: { parse: [] },
  };
}
