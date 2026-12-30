import { fileURLToPath } from "node:url";
import { createPulseRuntime } from "./runtime.js";

const runtime = createPulseRuntime({
  dbPath:
    process.env.PULSE_DB_PATH ??
    fileURLToPath(new URL("../../data/pulse.db", import.meta.url)),
});

export default {
  handler: runtime.handler,
  ssr: runtime.ssr,
  getExtra: () => ({ role: runtime.getRole(), apiDelayMs: runtime.getDelayMs() }),
  dispose: () => runtime.close(),
};
