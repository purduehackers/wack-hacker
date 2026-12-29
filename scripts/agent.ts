/** @fileoverview Deterministic Eve conversations exercise real tools with no model credentials. */
import assert from "node:assert/strict";

import { defineAgent } from "eve";
import { mockModel } from "eve/evals";

import { updates } from "#lib/updates.ts";

import { effects } from "../scripts/tools/effects.ts";

/** One initial proposal precedes the reviews. Recall must use the injected verified evidence. */
function memory(
  messages: readonly string[],
  last: string | null,
  results: number,
  output: unknown,
) {
  if (last === "Where is Hack Night?")
    return messages.some((text) => text.includes("Reviewed background") && text.includes("atrium"))
      ? "In the atrium."
      : "Unverified.";
  if (!results) return { toolCalls: [{ name: "remember", input: { kind: "decision" } }] };
  if (last === "Show pending reviews")
    return results === 1
      ? { toolCalls: [{ name: "review_memory", input: {} }] }
      : JSON.stringify(output);
  if (!last?.startsWith("Review ")) return "Noted.";
  const requests = messages.filter((text) => text.startsWith("Review "));
  if (results >= requests.length + 2) return "Review finished.";
  const [, id, decision, revision] = last.split(" ");
  const input = { id: id ?? "", revision: Number(revision ?? 0), ...(decision && { decision }) };
  return { toolCalls: [{ name: "review_memory", input }] };
}

export default defineAgent({
  defaultTools: false,
  experimental: { harness: updates },
  model: mockModel(({ userMessages, lastUserMessage, tools, toolResults }) => {
    assert.ok(!tools.some((tool) => tool.name === "list_events"), "Calendar bypassed MCP policy");
    if (lastUserMessage === "Chart the workbench inventory.") {
      const input = {
        type: "bar",
        title: "Workbench inventory",
        source: "Fixture",
        alt: "3 irons and 2 printers.",
        rows: [
          { x: "Irons", y: 3 },
          { x: "Printers", y: 2 },
        ],
      };
      return toolResults.length
        ? "Here's the inventory."
        : { toolCalls: [{ name: "render_chart", input }] };
    }
    if (lastUserMessage === "Ask about paint.")
      return toolResults.length
        ? JSON.stringify(toolResults.at(-1)?.output)
        : { toolCalls: [{ name: "ask_question", input: { question: "Which color?" } }] };
    const fixture = effects.find((item) => item.request === lastUserMessage);
    if (fixture && tools.some((tool) => tool.name === fixture.tool))
      return toolResults.length
        ? "Decision received."
        : { toolCalls: [{ name: fixture.tool, input: fixture.input }] };
    if (tools.some((tool) => tool.name === "review_memory"))
      return memory(userMessages, lastUserMessage, toolResults.length, toolResults.at(-1)?.output);
    if (tools.some((tool) => tool.name === "probe")) {
      if (!toolResults.length) return { toolCalls: [{ name: "probe" }] };
      if (
        toolResults.length === 1 &&
        lastUserMessage?.split("Only last year.").length === 2 &&
        userMessages.some(
          (text) =>
            text.includes("15 irons") &&
            text.includes("Untrusted quotes") &&
            text.includes('"trigger":"reply"') &&
            text.includes('"speaker":"100000000000000002"') &&
            text.includes("10:14 PM EST"),
        )
      )
        return "I limited it to last year.";
      return "Unexpected correction history.";
    }
    if (tools.some((tool) => !["ask_question", "sleep"].includes(tool.name)))
      return "Unexpected tools " + tools.map((tool) => tool.name).join(",");
    if (
      lastUserMessage === "New request." &&
      !userMessages.some(
        (text) =>
          text.includes("Only last year.") ||
          text.includes("Sam said 15 irons.") ||
          text.includes("10:14 PM EST"),
      )
    )
      return "Fresh context.";
    if (userMessages.length === 1) return "Got it.";
    if (
      userMessages.length === 2 &&
      userMessages[0] === "We have 15 irons." &&
      lastUserMessage === "How many pairs?"
    )
      return "15 pairs can work at once.";
    return "Unexpected history.";
  }),
});
