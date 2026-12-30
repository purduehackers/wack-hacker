/** @fileoverview Schedulers persist these state names in Turso and the delivery queue. */

export const ScheduleType = {
  Once: "once",
  Recurring: "recurring",
} as const;

export type ScheduleType = (typeof ScheduleType)[keyof typeof ScheduleType];

export const ScheduledTaskStatus = {
  Active: "active",
  Cancelled: "cancelled",
  Completed: "completed",
  /** Terminal failure. Never used for a fire whose outcome is unknown. */
  Failed: "failed",
} as const;

export type ScheduledTaskStatus = (typeof ScheduledTaskStatus)[keyof typeof ScheduledTaskStatus];
/** The dispatch worker selects the action at fire time. */
export const ScheduleActionType = {
  /** Run a fresh Eve turn with current Discord authority. */
  Agent: "agent",
  /** Ask the bot to post the stored content verbatim without a model call. */
  Message: "message",
} as const;

export type ScheduleActionType = (typeof ScheduleActionType)[keyof typeof ScheduleActionType];
