import { setEngineNow } from "@ai-front-desk/contracts";
const at = process.env.PIN ?? "2026-12-15T07:00:00Z";
setEngineNow(new Date(at));
console.log(`[pin-clock] engine clock pinned to ${at}`);
