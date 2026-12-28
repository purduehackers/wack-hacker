import { UserRole } from "@repo/shared/discord";
import { defineDynamic } from "eve/skills";

import overview from "../lib/alexandria/alexandria.md" with { type: "text" };
import sqlDoc from "../lib/alexandria/archive-sql.md" with { type: "text" };
import conversationsDoc from "../lib/alexandria/conversations.md" with { type: "text" };
import decisionsDoc from "../lib/alexandria/decisions.md" with { type: "text" };
import evidenceDoc from "../lib/alexandria/evidence-trails.md" with { type: "text" };
import identifiersDoc from "../lib/alexandria/identifiers.md" with { type: "text" };
import mediaDoc from "../lib/alexandria/media.md" with { type: "text" };
import peopleDoc from "../lib/alexandria/people.md" with { type: "text" };
import timelinesDoc from "../lib/alexandria/timelines.md" with { type: "text" };
import { isCoreToolVisible } from "../lib/policy/core-tools.ts";
import { resolveIntegrationSkills } from "../lib/policy/skill-catalog.ts";

const guides = {
  alexandria: overview,
  "evidence-trails": evidenceDoc,
  people: peopleDoc,
  conversations: conversationsDoc,
  timelines: timelinesDoc,
  identifiers: identifiersDoc,
  media: mediaDoc,
  decisions: decisionsDoc,
  "archive-sql": sqlDoc,
};

export const skills = Object.entries(guides).map(([name, doc]) => ({
  name,
  doc,
  minRole: UserRole.Organizer,
  tools: ["alexandria"],
}));

export default defineDynamic({
  events: {
    "turn.started": (_event, ctx) =>
      isCoreToolVisible("alexandria", ctx.session.auth.current)
        ? resolveIntegrationSkills(ctx.session.auth.current, skills)
        : {},
  },
});
