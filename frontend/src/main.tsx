import { createRoot } from "react-dom/client";
import App from "@/App";
import "@/index.css";

const container = document.getElementById("root");
if (!container) throw new Error("找不到应用挂载节点");

createRoot(container).render(<App />);
