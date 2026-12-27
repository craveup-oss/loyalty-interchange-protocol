import React from "react";
import ReactDOM from "react-dom/client";
import { App } from "./App.js";
import "./tailwind.css";
import "./styles.css";
import "./home/home.css";
import "./guests/guests.css";
import "./marketing/marketing.css";
import "./settings/settings.css";

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
