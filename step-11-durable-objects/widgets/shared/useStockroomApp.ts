import { useEffect, useState } from "react";
import {
  applyDocumentTheme,
  useApp,
  useDocumentTheme,
  useHostFonts,
  useHostStyleVariables,
  type App,
  type McpUiHostContext,
} from "@modelcontextprotocol/ext-apps/react";

export interface ToolResultLike {
  content?: Array<{ type: string; text?: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

/**
 * Extracts structured payload from either `structuredContent` or JSON text content.
 * Returns null if neither parses cleanly.
 */
export function parseToolPayload<T>(result: ToolResultLike | null | undefined): T | null {
  if (!result) return null;
  if (result.structuredContent && typeof result.structuredContent === "object") {
    return result.structuredContent as unknown as T;
  }
  const textBlock = result.content?.find((c) => c.type === "text" && typeof c.text === "string");
  if (!textBlock?.text) return null;
  try {
    return JSON.parse(textBlock.text) as T;
  } catch {
    return null;
  }
}

export function extractToolError(result: ToolResultLike | null | undefined): string | null {
  if (!result?.isError) return null;
  const textBlock = result.content?.find((c) => c.type === "text" && typeof c.text === "string");
  return textBlock?.text ?? "Tool call failed.";
}

export interface StockroomAppState<T> {
  app: App | null;
  isConnected: boolean;
  connectError: Error | null;
  data: T | null;
  setData: (next: T | null) => void;
  toolError: string | null;
  setToolError: (err: string | null) => void;
  hostContext: McpUiHostContext | null;
}

export function useStockroomApp<T>(widgetName: string): StockroomAppState<T> {
  const [data, setData] = useState<T | null>(null);
  const [toolError, setToolError] = useState<string | null>(null);
  const [hostContext, setHostContext] = useState<McpUiHostContext | null>(null);

  const { app, isConnected, error } = useApp({
    appInfo: { name: widgetName, version: "1.0.0" },
    capabilities: {},
    onAppCreated: (createdApp) => {
      createdApp.ontoolresult = (result) => {
        const err = extractToolError(result as ToolResultLike);
        if (err) {
          setToolError(err);
          return;
        }
        const parsed = parseToolPayload<T>(result as ToolResultLike);
        if (parsed) {
          setToolError(null);
          setData(parsed);
        }
      };
      createdApp.onhostcontextchanged = (ctx) => {
        setHostContext((prev) => ({ ...(prev ?? {}), ...ctx }));
      };
      createdApp.onerror = (err) => {
        setToolError(err instanceof Error ? err.message : String(err));
      };
    },
  });

  useEffect(() => {
    if (isConnected && app) {
      const initial = app.getHostContext();
      if (initial) setHostContext(initial);
    }
  }, [isConnected, app]);

  useHostStyleVariables(app, hostContext);
  useHostFonts(app, hostContext);
  const docTheme = useDocumentTheme();

  useEffect(() => {
    const resolvedTheme = hostContext?.theme ?? docTheme;
    if (resolvedTheme === "dark" || resolvedTheme === "light") {
      applyDocumentTheme(resolvedTheme);
      document.documentElement.classList.toggle("dark", resolvedTheme === "dark");
    }
  }, [hostContext?.theme, docTheme]);

  return {
    app,
    isConnected,
    connectError: error,
    data,
    setData,
    toolError,
    setToolError,
    hostContext,
  };
}
