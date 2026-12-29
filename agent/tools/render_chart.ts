/** @fileoverview Render data as chart and table attachments for the original Discord reply. */
import { defineDynamic, defineTool } from "eve/tools";

import { database } from "../../shared/database.ts";
import { wireNull } from "../../shared/wire.ts";
import { chartFiles, chartInput } from "../lib/artifact-chart.ts";
import { artifactSession, prepareArtifact } from "../lib/artifacts.ts";

const tool = defineTool({
  availableInSubagents: false,
  description:
    "Create one chart from supplied data and stage its PNG, SVG and CSV for this reply. Cite the source and period accurately. Include meaningful alt text. Do not guess data. Revisions replace earlier chart files for this reply. Staging does not confirm Discord delivery.",
  inputSchema: chartInput,
  execute(input, ctx) {
    return prepareArtifact(ctx, () => chartFiles(input));
  },
});
export default defineDynamic(({ session }) =>
  artifactSession(session) && database() ? tool : wireNull,
);
