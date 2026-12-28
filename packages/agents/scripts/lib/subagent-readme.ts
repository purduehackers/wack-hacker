/**
 * @fileoverview Keep hand-written provider notes and derive each table from the provider's policy.
 */
import { admittedRole } from "./capability-baseline.ts";
import type { Registry } from "./capability-registry.ts";

const GENERATED_MARKER = "<!-- generated: do not edit below this line -->";

/** Collapses a tool description to something that fits a table cell. */
function summarize(description: string): string {
  const firstSentence = /^(.*?[.!?])(?:\s|$)/u.exec(description.trim())?.[1] ?? description.trim();
  const cell = firstSentence.replaceAll("|", "\\|").replaceAll("\n", " ");
  return cell.length > 120 ? `${cell.slice(0, 117)}…` : cell;
}

function toolTable(toolNames: readonly string[], { tools, runtime }: Registry): readonly string[] {
  const rows = [...toolNames]
    .sort((left, right) => left.localeCompare(right))
    .flatMap((entry) => {
      const spec = tools[entry];
      if (spec === undefined) return [];
      const minimum = admittedRole(runtime, runtime.descriptorForTool(entry).minRole);
      return [
        `| \`${entry}\` | ${spec.access.risk} | ${minimum} | ${summarize(spec.description)} |`,
      ];
    });
  return ["| Tool | Risk | Role | What it does |", "| --- | --- | --- | --- |", ...rows];
}

/** Ignore table padding and divider widths that oxfmt changes. */
export function normalizeReadme(markdown: string): string {
  return markdown
    .split("\n")
    .map((line) => {
      if (!line.startsWith("|")) return line;
      const columns = line
        .split("|")
        .map((text) => text.trim().replace(/\s+/gu, " "))
        .map((text) => (/^:?-{2,}:?$/u.test(text) ? text.replaceAll(/-{2,}/gu, "---") : text));
      return columns.join("|");
    })
    .join("\n")
    .trimEnd();
}

/** Regenerate the tables without overwriting hand-written notes, including files without a marker. */
export function renderSubagentReadme(registry: Registry, existing?: string): string {
  const { name, skills, base: baseTools, tools, runtime } = registry;
  const toolCount = Object.keys(tools).length;

  const head = existing?.includes(GENERATED_MARKER)
    ? existing.slice(0, existing.indexOf(GENERATED_MARKER))
    : (existing?.trimEnd() || `# \`${name}\``) + "\n\n";

  const lines: string[] = [GENERATED_MARKER, ""];

  lines.push(
    `## Surface`,
    "",
    `**${toolCount} tools** across **${skills.length} skills**` +
      (baseTools.length > 0 ? `, plus ${baseTools.length} always-available` : "") +
      ".",
    "",
  );

  lines.push("## Skills", "");
  lines.push("| Skill | Role | Tools | Description |", "| --- | --- | ---: | --- |");
  for (const skill of skills) {
    lines.push(
      `| [\`${skill.name}\`](lib/skill_defs/${skill.name}.md) | ${admittedRole(runtime, skill.minRole)} | ` +
        `${skill.tools.length} | ${summarize(skill.doc.description)} |`,
    );
  }
  lines.push("");

  if (baseTools.length > 0) {
    lines.push(
      "## Always available",
      "",
      "Reachable without loading a skill.",
      "",
      ...toolTable(baseTools, registry),
      "",
    );
  }

  for (const skill of skills) {
    lines.push(
      `## \`${skill.name}\``,
      "",
      skill.doc.description,
      "",
      ...toolTable(skill.tools, registry),
      "",
    );
  }

  return `${head}${lines.join("\n").trimEnd()}\n`;
}
