import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../shared/widget.css";
import { PlanStatus } from "./PlanStatus";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <PlanStatus />
  </StrictMode>
);
