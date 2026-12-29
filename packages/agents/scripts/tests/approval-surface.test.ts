import { expect, test } from "bun:test";

import { approvalPrompt } from "@repo/shared/approval";
import { z } from "zod";

import { INTEGRATION_DOMAINS } from "../../agent/lib/catalog/domains.ts";
import { proposalSchema, providerInput } from "../../agent/lib/policy/approval-copy.ts";
import { Confirmation, RiskLevel } from "../../agent/lib/policy/types.ts";

test("every confirmable provider operation offers display copy to the model", () => {
  let gated = 0;
  for (const domain of INTEGRATION_DOMAINS) {
    for (const [key, spec] of Object.entries(domain.tools)) {
      const schema = proposalSchema(spec);
      const descriptor = domain.descriptor(key);
      const confirmation =
        descriptor.confirmation ??
        (descriptor.risk === RiskLevel.Destructive ? Confirmation.Self : Confirmation.None);
      if (confirmation === Confirmation.None) {
        expect(schema).toBe(spec.input);
        continue;
      }
      gated++;
      expect(schema instanceof z.ZodObject).toBe(true);
      if (schema instanceof z.ZodObject) {
        expect(Object.keys(schema.shape)).toContain("approval_action");
        expect(Object.keys(schema.shape)).toContain("approval_subtext");
      }
    }
  }
  expect(gated).toBeGreaterThan(0);
});

test("proposal metadata stays outside the original payload, including nested inputs", () => {
  const values = { id: "one", nested: { approval_action: "inside provider data" } };
  expect(
    providerInput({ ...values, approval_action: "remove **one**", approval_subtext: "Scope." }),
  ).toEqual(values);
});

test("qualified calls preserve proper nouns and only one line of safe context", () => {
  expect(
    approvalPrompt("github__merge_pull_request", {
      approval_action: "Merge **PR #6** into **main**",
      approval_subtext: "The change includes **two** files.",
    }),
  ).toBe(
    "Allow Wack Hacker to merge **PR #6** into **main**?\n-# The change includes **two** files.",
  );
  expect(
    approvalPrompt("cms__delete_page", {
      title: "About",
      approval_action: "publish **About**",
      approval_subtext: "@everyone\nSecret: abc",
    }),
  ).toBe("Allow Wack Hacker to delete page **About**?");
});
test("recurring schedules retain the selected time zone even when the schedule is encoded", () => {
  const title = approvalPrompt("schedule_task", {
    description: "Send a reminder",
    schedule: JSON.stringify({
      type: "recurring",
      cron: "30 17 * * 1-5",
      timezone: "America/Indiana/Indianapolis",
    }),
  });
  expect(title).toContain("Every weekday at **17:30** (America/Indiana/Indianapolis)");
});

test("schedule time and publishing effects cannot come from speculative prose", () => {
  const schedule = approvalPrompt("schedule_task", {
    description: "Send a reminder",
    schedule: { type: "once", runAt: "2027-01-01T00:00:00Z" },
    approval_subtext: "This is in **5 minutes**.",
  });
  expect(schedule).toEndWith("Runs once on <t:1798761600:f>.");
  const publish = approvalPrompt(
    "cms__publish_event",
    { approval_subtext: "This will not send email." },
    "publish **Hack Night**",
  );
  expect(publish).toBe("Allow Wack Hacker to publish **Hack Night**?");
});
