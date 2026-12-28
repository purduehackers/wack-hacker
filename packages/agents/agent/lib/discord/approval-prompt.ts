import { z } from "zod";

import { membersOf, roleMembers } from "../../subagents/discord/lib/role-members.ts";
import { approvalFields, providerInput } from "../policy/approval-copy.ts";

const copy = z.object(approvalFields).partial();
const event = z.object({ id: z.union([z.string(), z.number()]) });
const unsafe =
  /[\p{C}<>@[\]|`~\\]|(?:https?:|www\.)|\d{15,}|(?:password|secret|token|api[_ -]?key)\s*[:=]/iu;

/** The sole model-authored markdown we accept is emphasis on individual values. */
function line(raw: string | undefined): string | undefined {
  if (!raw || unsafe.test(raw)) return undefined;
  const text = raw.replace(/\s+/gu, " ").trim();
  if (text.replace(/\*\*[^*]+\*\*/gu, "").includes("*")) return undefined;
  if (/^(?:#|[-+] |\*\*.*\*\*$)/u.test(text) && text.split("**").length <= 3) return undefined;
  return text;
}

function proposedAction(tool: string, raw: string | undefined): string | undefined {
  const text = line(raw)
    ?.replace(/[?.!]+$/u, "")
    .replace(/^[A-Z]/u, (first) => first.toLowerCase());
  if (!text || text.includes("?")) return undefined;
  const verb = tool.replace(/^(?:bulk_|dangerously_)/u, "").split("_")[0];
  if (text.startsWith(verb + " ")) return text;
  if (tool === "assign_role" && /^(?:add|give) /u.test(text)) return text;
  if (tool === "schedule_task" && /^(?:remind|set|send) /u.test(text)) return text;
  if (tool === "unpublish_event" && text.startsWith("hide ")) return text;
  return undefined;
}

async function eventName(id: string | number): Promise<string> {
  try {
    const { payload } = await import("../../subagents/cms/lib/client.ts");
    const record = await payload.findByID({ collection: "events", id });
    const name = line(record.name);
    if (name && !name.includes("*") && name.length <= 140) return name;
  } catch {
    // A temporarily unavailable CMS must not turn a guessed name into a verified target.
  }
  return (
    "event #" +
    String(id)
      .replace(/[^a-z\d-]/giu, "")
      .slice(0, 48)
  );
}

type Lookup = (id: string | number) => Promise<string>;

function eventCopy(
  tool: string,
  name: string,
  proposed: string | undefined,
  context: string | undefined,
) {
  const title = `**${name}**`;
  const matches = proposed?.replace(/\*\*([^*]+)\*\*/gu, (value: string, label: string) =>
    label.toLowerCase().replaceAll(" ", "") === name.toLowerCase().replaceAll(" ", "")
      ? title
      : value,
  );
  const action = matches?.includes(title) ? matches : undefined;
  if (tool === "delete_event") {
    const warning =
      context && /detach/iu.test(context) && /RSVP/iu.test(context) && /email/iu.test(context);
    return {
      action: action?.includes("permanently") ? action : `permanently delete ${title}`,
      context: warning ? context : undefined,
    };
  }
  // Visibility alone doesn't establish whether other systems send mail.
  const speculative = /e-?mail|notif|invitation/iu;
  return {
    action:
      action && !speculative.test(action)
        ? action
        : `${tool === "publish_event" ? "publish" : "unpublish"} ${title}`,
    context: context && !speculative.test(context) ? context : undefined,
  };
}

function roleAction(
  tool: string,
  proposed: string | undefined,
  selection: z.output<typeof roleMembers>,
) {
  const ids = membersOf(selection);
  const target = ids.length === 1 ? `<@${ids[0]}>` : `**${ids.length}** members`;
  const role = `<@&${selection.role_id}>`;
  if (tool === "remove_role") return `remove the ${role} role from ${target}`;
  const verb = proposed?.split(" ")[0] ?? "give";
  return `${verb} the ${role} role to ${target}`;
}

export async function approvalPrompt(
  tool: string,
  input: unknown,
  lookup: Lookup = eventName,
): Promise<string> {
  const fields = copy.safeParse(input).data;
  const proposed = proposedAction(tool, fields?.approval_action);
  let action = proposed ?? tool.replaceAll("_", " ");
  let context = line(fields?.approval_subtext);
  const role = roleMembers.safeParse(providerInput(input));
  const cms = event.safeParse(input);
  if ((tool === "assign_role" || tool === "remove_role") && role.success) {
    // Discord resolves these references itself. Neither a guessed name nor a
    // goal mentioned earlier in the conversation can widen the approved set.
    action = roleAction(tool, proposed, role.data);
    const count = membersOf(role.data).length;
    const stated = context?.match(/(\d+)\*{0,2} (?:members|people|users)/iu)?.[1];
    if (stated && Number(stated) !== count) context = undefined;
  } else if (cms.success && ["publish_event", "unpublish_event", "delete_event"].includes(tool)) {
    ({ action, context } = eventCopy(tool, await lookup(cms.data.id), proposed, context));
  }
  const question = `Allow Wack Hacker to ${action}?`;
  return context ? `${question}\n-# ${context}` : question;
}
