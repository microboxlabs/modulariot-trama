import { createRoot } from "react-dom/client";
import { applyTheme, followSystem } from "../theme";
import { ViewerApp } from "./ViewerApp";
import "../ui/app.css";

applyTheme(document.documentElement);
followSystem(document.documentElement);
createRoot(document.getElementById("root")!).render(<ViewerApp />);
