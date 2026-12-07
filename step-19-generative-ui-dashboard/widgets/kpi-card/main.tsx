import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../shared/widget.css";
import { KpiCard } from "./KpiCard";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <KpiCard />
  </StrictMode>
);
