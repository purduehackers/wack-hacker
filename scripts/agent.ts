import { defineAgent } from "eve";
import { mockModel } from "eve/evals";

export default defineAgent({
  defaultTools: false,
  model: mockModel(({ userMessages, lastUserMessage, tools }) => {
    if (tools.length) return "Unexpected tools";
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
