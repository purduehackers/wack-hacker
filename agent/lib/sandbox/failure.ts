import { TaggedError } from "better-result";

/** Invalid commands must leave the previous snapshot intact. */
export class InvalidInput extends TaggedError("InvalidInput")<{
  subject: string;
  issues: readonly string[];
  message: string;
}> {
  constructor(props: { subject: string; issues: readonly string[] }) {
    super({ ...props, message: `Invalid ${props.subject}. ${props.issues.join(" ")}` });
  }
}

/** Keep filesystem errors separate from credential and database errors. */
export function messageOf(value: unknown): string {
  return value instanceof Error ? value.message : "Filesystem operation failed";
}
