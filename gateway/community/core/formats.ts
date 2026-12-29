import { z } from "zod";

/** Accept only numeric strings in the expected range of snowflake lengths. */
export const discordSnowflake = z.stringFormat("discord-snowflake", /^\d{17,20}$/u);
