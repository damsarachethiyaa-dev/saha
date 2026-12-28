import "@fontsource-variable/newsreader/standard.css";
import "@fontsource-variable/rethink-sans";
import { createRoot } from "react-dom/client";
import { DocumentPage } from "./DocumentPage.tsx";
import { Start } from "./Start.tsx";
import "./styles.css";

const key = /^\/d\/([\w-]{22})$/.exec(location.pathname)?.[1];
createRoot(document.getElementById("root")!).render(key ? <DocumentPage documentKey={key} /> : <Start wrongAddress={location.pathname !== "/"} />);
