/** @fileoverview Only these two independent threads have access to durable memory. */
export const reviewer = {
  source: "100000000000000015",
  parent: "100000000000000016",
  thread: "100000000000000017",
  owner: "100000000000000002",
  organizer: true,
};
export const project = {
  source: "100000000000000031",
  parent: "100000000000000032",
  thread: "100000000000000033",
  owner: reviewer.owner,
  organizer: false,
};
/** A denial consumes its candidate. A later approval must use a different source. */
export function secondSource(organizer: boolean) {
  return organizer ? "100000000000000025" : "100000000000000035";
}
export const decision = "We decided to run Hack Night in the atrium.";
