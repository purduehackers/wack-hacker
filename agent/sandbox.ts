import { defineSandbox } from "eve/sandbox";

import { DurableBashSandbox } from "./lib/sandbox/environment.ts";

export const environment = DurableBashSandbox.environment({ idleTimeoutMs: 0 });

export default defineSandbox(() => environment.open());
