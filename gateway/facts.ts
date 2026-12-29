/** @fileoverview Public answers exclude event dates, venues and individual records. */
const home = "https://www.purduehackers.com/";
const production = "https://github.com/purduehackers/wack-hacker/blob/c2fc2816/";
const bot = production + "packages/bot/";
const facts = [
  {
    question: /^what(?: is|['’]s) (?:purdue hackers|ph)$/iu,
    answer:
      "Purdue Hackers is a community at Purdue where people build software, hardware and design projects together.",
    source: home,
  },
  {
    question: /^what(?: is|['’]s) (?:a )?hack night$/iu,
    answer:
      "Hack Night is time to work on a project alongside other people at Purdue. Beginners are welcome.",
    source: home,
  },
  {
    question: /^how (?:can|do) i (?:join|get (?:started|involved) with) (?:purdue hackers|ph)$/iu,
    answer:
      "Try a Hack Night. Bring something you're working on or ask someone what they're making. Beginners are welcome.",
    source: home,
  },
  {
    question: /^does (?:clicking )?interested (?:on|in) discord count as (?:an? )?rsvp$/iu,
    answer:
      "Discord's Interested button doesn't count as an RSVP. Open the event page and follow its registration link, which may take you to Luma.",
    source: bot + "src/events/rsvp-reminder.ts",
  },
  {
    question: /^how (?:can|do) i submit (?:a |my )?badge(?: design| artwork)?$/iu,
    answer:
      "If the main Wack Hacker bot offers `/badge`, use it in a badge thread. Attach your badge SVG and an optional stamp SVG, up to 2 MiB each. Choose **Review my artwork** and keep the review link private.",
    source: production + "docs/plans/badge-discord.md",
  },
  {
    question:
      /^how (?:can|do) i (?:opt out of (?:wack hacker )?(?:publishing|mirroring)|stop wack(?: hacker)? (?:from )?(?:publishing|mirroring) my (?:posts|photos|ships|messages))$/iu,
    answer:
      "Use `/privacy opt-out` on the main Wack Hacker bot to stop future uploads outside Discord. Check with `/privacy view`. Ask an organizer to remove anything already published.",
    source: bot + "src/commands/privacy.ts",
  },
  {
    question:
      /^where (?:can|do|should) i (?:share|post|show off) (?:a |my )?(?:project|ship|work)$/iu,
    answer: "Show what you made in #ship. For technical help, try #code.",
    source: home,
  },
  {
    question:
      /^where (?:can|do|should) i (?:share|post) (?:my )?(?:progress|work in progress|updates?)$/iu,
    answer: "Share work in progress in #checkpoints.",
    source: "https://blog.purduehackers.com/posts/sighorse",
  },
  {
    question:
      /^(?:how (?:do|can) i post (?:to|in)|what are the (?:posting )?rules for) #?(?:ship|checkpoints)$/iu,
    answer:
      "Include a link or attachment in #ship and #checkpoints. In #ship, add at least six words about what you made or changed. Links don't count toward the six words. Reply in the post's thread.",
    source: bot + "src/events/auto-thread.ts",
  },
  {
    question: /^what(?: is|['’]s) commit overflow$/iu,
    answer:
      "Commit Overflow is a winter break challenge to make progress on a project every day and share updates.",
    source: "https://blog.purduehackers.com/posts/commit-overflow-2025",
  },
  {
    question: /^how (?:can|do) i (?:publish|save) (?:a |my )?commit overflow (?:post|update)$/iu,
    answer:
      "Reply in your own Commit Overflow project thread and react 🟩 to your update. The starter post doesn't count. Wait for Wack Hacker's ✅ to confirm the site accepted it.",
    source: bot + "README.md#commit-overflow",
  },
  {
    question:
      /^how (?:can|do) i (?:stop|disable|turn off|mute) (?:daily )?commit overflow (?:pings|reminders|notifications)$/iu,
    answer:
      "If the main Wack Hacker bot offers Commit Overflow commands, use `/commit-overflow notifications enable:false`. Use `enable:true` to resume daily reminders.",
    source: bot + "src/commands/commit-overflow.ts",
  },
  {
    question:
      /^(?:what confirms (?:a save|publication) (?:on|in) commit overflow|(?=.*commit overflow)(?=.*(?:no|without) ✅)[^?]*published)$/iu,
    answer:
      "Wait for the bot's ✅. 🟩 requests publication. ✅ confirms the site accepted the post.",
    source: bot + "README.md#commit-overflow",
  },
];

/** Recheck the links each semester before extending the review window. */
function current(now: number) {
  return now >= Date.parse("2026-12-29") && now < Date.parse("2027-06-01");
}

/** Exact matches need no model. Expired answers point to the source for verification. */
export function publicAnswer(text: string, now: number) {
  const prompt = text.replace(/[?!.]+$/u, "");
  const fact = facts.find(({ question }) => question.test(prompt));
  if (!fact) return { kind: "decide" } as const;
  const answer = current(now) ? fact.answer : "I need to recheck that. Here's the source.";
  return { kind: "reply", text: answer + " [Source](" + fact.source + ")" } as const;
}

/** Keep the same review deadline for paraphrased questions. */
export function publicFacts(now: number) {
  return current(now) ? facts.map(({ answer, source }) => answer + " " + source).join("\n") : "";
}
