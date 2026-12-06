/**
 * Initializes Zod v4 constructors before `@modelcontextprotocol/core` evaluates
 * top-level `z.lazy(...)` schemas during Wrangler bundling.
 */
import { z } from "zod";

if (typeof z.ZodLazy !== "function") {
  throw new Error("Zod v4 constructors failed to initialize.");
}
