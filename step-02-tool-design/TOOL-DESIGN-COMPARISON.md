# Tool Design Comparison: Good vs. Bad MCP Tools

This document compares the well-designed notes tools in `src/index.ts` against the anti-pattern example in `src/bad-tool-comparison.ts`.

---

## 1. Tool Naming & Scope

| Aspect | ❌ Bad Design (`do_note`) | ✅ Good Design (`create_note`, `delete_note`, etc.) |
| :--- | :--- | :--- |
| **Name** | `do_note` (ambiguous Swiss-army knife) | Single-purpose names: `list_notes`, `get_note`, `create_note`, `delete_note` |
| **Model Impact** | The model struggles to determine whether `do_note` is meant for listing, reading, creating, or deleting. | The model immediately routes intent to the exact tool intended without trial-and-error. |

---

## 2. Descriptions as Prompts

| Aspect | ❌ Bad Design | ✅ Good Design |
| :--- | :--- | :--- |
| **Description** | `"Note action"` | `"Creates and saves a new account note in Cloudflare Workers KV with a title and body. Returns the saved note and its generated ID."` |
| **Model Impact** | Model has no context on when or why to choose this tool. | Model understands preconditions, prerequisites (e.g. check `list_notes` first), and the exact purpose. |

---

## 3. Schemas as Guardrails

| Aspect | ❌ Bad Design | ✅ Good Design |
| :--- | :--- | :--- |
| **Schema** | `action: z.string().optional()`, `data: z.any().optional()` | `title: z.string().trim().min(1).max(200)`, `content: z.string().trim().min(1).max(10000)` |
| **Model Impact** | Model sends invalid or unexpected shapes, leading to runtime failures and wasted tokens. | Client-side validation guarantees all required inputs exist with valid constraints before the tool is even executed. |

---

## 4. Safety Annotations

| Aspect | ❌ Bad Design | ✅ Good Design |
| :--- | :--- | :--- |
| **Annotations** | Omitted | `readOnlyHint: true` for queries; `destructiveHint: true` for deletions. |
| **Host Impact** | Host cannot warn user before destructive operations, risking accidental data loss. | Claude / ChatGPT automatically display confirmation prompts (`Always allow`, `Allow once`, `Deny`) before executing deletions. |

---

## 5. Recoverable Error Messages

| Aspect | ❌ Bad Design | ✅ Good Design |
| :--- | :--- | :--- |
| **Error** | Throws opaque `Error("Action failed")` | Returns `{ isError: true, content: [{ type: "text", text: "Note 'xyz' was not found. Call 'list_notes' to see valid note IDs." }] }` |
| **Model Impact** | Model hallucinates or tells the user a crash occurred. | Model reads the recovery instruction, calls `list_notes` to locate the correct ID, and self-corrects smoothly. |
