import { expect, test } from "bun:test";

import { recordInput, routingRuleInput } from "./constants.ts";
import { routingRuleParams } from "./routing-rule.ts";

const zone_id = "example";
const match_address = "hello@example.com";
const forward_to = ["recipient@example.org"];

test("forwarding needs exactly one destination", () => {
  const rule = { zone_id, match_address };
  expect(routingRuleInput.safeParse({ ...rule, forward_to: [] }).success).toBe(false);
  expect(
    routingRuleInput.safeParse({ ...rule, forward_to: [...forward_to, "two@example.org"] }).success,
  ).toBe(false);
});

test("an inactive forward keeps priority zero and omits an unspecified name", () => {
  const rule = routingRuleInput.parse({
    zone_id,
    match_address,
    forward_to,
    enabled: false,
    priority: 0,
  });
  expect(routingRuleParams(rule)).toStrictEqual({
    zone_id,
    enabled: false,
    priority: 0,
    matchers: [{ type: "literal", field: "to", value: match_address }],
    actions: [{ type: "forward", value: forward_to }],
  });
});

test("MX accepts priority zero and automatic TTL, but rejects an omitted priority", () => {
  const record = { zone_id, name: "@", type: "MX" as const, content: "mail.example.org", ttl: 1 };
  expect(recordInput.safeParse(record).success).toBe(false);
  const mail = { ...record, priority: 0 };
  expect(recordInput.parse(mail)).toStrictEqual(mail);
});
