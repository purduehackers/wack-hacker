import { expect, test } from "bun:test";

import { wireNull } from "@repo/shared/json";
import { Result } from "better-result";

import {
  decodeGraphql,
  getProjectResponseSchema,
  listOrgProjectsResponseSchema,
} from "./projects-graphql.ts";

test("GitHub Projects accepts an empty page without a cursor", () => {
  const projectsV2 = { nodes: [], pageInfo: { hasNextPage: false, endCursor: wireNull } };
  const payload = { organization: { projectsV2 } };
  expect(decodeGraphql(listOrgProjectsResponseSchema, payload)).toEqual(Result.ok(payload));
});

test("GitHub Projects distinguishes missing descriptions from malformed project data", () => {
  const projectV2 = {
    id: "P1",
    title: "Hack Night",
    number: 1,
    url: "https://github.com/orgs/purduehackers/projects/1",
    closed: false,
    shortDescription: wireNull,
    readme: wireNull,
    fields: { nodes: [] },
  };
  const payload = { organization: { projectV2 } };
  expect(decodeGraphql(getProjectResponseSchema, payload)).toEqual(Result.ok(payload));

  const invalid = decodeGraphql(getProjectResponseSchema, {
    organization: { projectV2: { ...projectV2, number: "invalid" } },
  });
  expect(invalid).toMatchObject({ error: { _tag: "UpstreamError", status: 502 } });
});
