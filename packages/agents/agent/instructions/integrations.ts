import { wireNull } from "@repo/shared/json";
import { defineDynamic, defineInstructions } from "eve/instructions";

import { INTEGRATION_DOMAINS } from "../lib/catalog/domains.ts";

export default defineDynamic((ctx) => {
  if (ctx.session.parent) return wireNull;
  const providers = INTEGRATION_DOMAINS.filter((domain) =>
    domain.discoverable(ctx.session.auth.current),
  ).map((domain) => domain.name);
  if (!providers.length) return wireNull;
  return defineInstructions({
    content: [
      "# Provider access",
      `Available providers for this caller include ${providers.join(", ")}.`,
      "For ordinary provider work, use eve__search to find the exact <provider>__<operation> and inspect its input schema.",
      "Read the provider's <provider>__overview or relevant procedure using eve__skill before acting. Run operations with eve__tool. A tool and a skill can share a name.",
      "Delegate independent, substantial work to a specialist when it benefits from separate context. Never repeat a denied or uncertain write through a different route.",
    ].join("\n"),
  });
});
