import { createRoot } from "react-dom/client";
import { startTelemetry } from "./telemetry/telemetry";
import { applyTheme, followSystem } from "./theme";
import { App } from "./ui/App";
import "./ui/app.css";

applyTheme(document.documentElement);
followSystem(document.documentElement);
startTelemetry();
createRoot(document.getElementById("root")!).render(<App />);
