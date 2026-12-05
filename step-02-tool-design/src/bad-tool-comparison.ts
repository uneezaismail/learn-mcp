import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

/**
 * Deliberately BAD tool design for comparison.
 * Demonstrates common anti-patterns:
 * 1. Vague tool name ('do_note' instead of specific 'create_note' / 'delete_note').
 * 2. Missing or vague description (model has to guess what it does).
 * 3. Overly loose input schema (unconstrained strings, z.any(), optional everything).
 * 4. Missing safety annotations (destructive actions not marked with destructiveHint).
 * 5. Cryptic, unhelpful error messages (throws opaque errors instead of recoverable guidance).
 */
export function registerBadTool(server: McpServer): void {
  server.registerTool(
    "do_note",
    {
      description: "Note action", // Anti-pattern: vague description
      inputSchema: z.object({
        action: z.string().optional().describe("action"), // Anti-pattern: untyped string instead of enum
        data: z.any().optional().describe("data"), // Anti-pattern: z.any() lets anything pass
      }),
      // Anti-pattern: no readOnlyHint or destructiveHint specified
    },
    async ({ action }) => {
      if (!action) {
        throw new Error("Action failed"); // Anti-pattern: unrecoverable generic exception
      }
      return {
        content: [{ type: "text", text: "OK" }], // Anti-pattern: non-informative text, no structuredContent
      };
    }
  );
}
