import { defineAgent } from "eve";
import { mockModel } from "eve/evals";

import { updates } from "#lib/updates.ts";

export default defineAgent({
  defaultTools: false,
  experimental: { harness: updates },
  model: mockModel(({ userMessages, lastUserMessage, tools, toolResults }) => {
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
    if (tools.length) return "Unexpected tools";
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
