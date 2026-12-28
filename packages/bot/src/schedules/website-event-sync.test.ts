import { expect, test } from "bun:test";

import { Transient } from "@repo/shared/errors";
import { Result } from "better-result";

import { syncWebsiteEvents, websiteEvent } from "./website-event-sync.ts";

const now = new Date("2027-01-01T00:00:00Z");
const night = {
  id: 42,
  name: "Hack Night 5.0",
  eventType: "HackNight",
  slug: "5-0",
  start: "2027-01-02T01:00:00Z",
  end: "2027-01-02T05:00:00Z",
  published: true,
};

test("malformed rich text children leave adjacent text, paragraphs and the CMS link intact", () => {
  const description = {
    root: {
      children: [
        { type: "paragraph", children: [{ text: "Hello" }, { text: 3 }, { text: "!" }] },
        { type: "paragraph", children: [{ text: "Bring a project." }] },
      ],
    },
  };
  expect(websiteEvent({ ...night, description }, now)).toMatchObject({
    status: "ok",
    value: {
      options: {
        description:
          "Hello!\nBring a project.\n\nhttps://events.purduehackers.com/events/hacknight/5-0#cms-event-42",
      },
    },
  });
  expect(websiteEvent({ ...night, end: night.start }, now).status).toBe("error");
});

test("an ambiguous write skips duplicate rows and leaves later events eligible", async () => {
  const draft = { ...night, id: 43, name: "Hack Night 5.1", published: false };
  const workshop = { ...night, id: 44, name: "Workshop", slug: "workshop" };
  const published: string[] = [];
  const attempted: string[] = [];
  const result = await syncWebsiteEvents(
    {
      cms: {
        listUpcomingEvents: () => Promise.resolve(Result.ok([night, night, draft, workshop])),
        publishEvent: (event) => {
          published.push(String(event.id));
          return Promise.resolve(Result.ok(undefined));
        },
      },
      events: {
        list: () => Promise.resolve(Result.ok([])),
        create: ({ name, description }) => {
          attempted.push(name);
          if (name === night.name) {
            return Promise.resolve(
              Result.err(new Transient({ operation: "create event", detail: "timeout" })),
            );
          }
          return Promise.resolve(
            Result.ok({
              name,
              description: description ?? "",
              scheduledStartTimestamp: Date.parse(workshop.start),
            }),
          );
        },
      },
    },
    now,
  );
  expect(result.status).toBe("error");
  expect(published).toEqual([]);
  expect(attempted).toEqual([night.name, workshop.name]);
});
