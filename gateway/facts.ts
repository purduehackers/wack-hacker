/** @fileoverview Public answers exclude event dates, venues and individual records. */
const home = "https://www.purduehackers.com/";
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
    question: /^what(?: is|['’]s) commit overflow$/iu,
    answer:
      "Commit Overflow is a winter break challenge to make progress on a project every day and share updates.",
    source: "https://blog.purduehackers.com/posts/commit-overflow-2025",
  },
  {
    question:
      /^(?:what confirms (?:a save|publication) (?:on|in) commit overflow|(?=.*commit overflow)(?=.*(?:no|without) ✅)[^?]*published)$/iu,
    answer:
      "Wait for the bot's ✅. 🟩 requests publication. ✅ confirms the site accepted the post.",
    source:
      "https://github.com/purduehackers/wack-hacker/blob/c2fc2816/packages/bot/README.md#commit-overflow",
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
