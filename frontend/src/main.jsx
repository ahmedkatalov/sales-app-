import { isNativeApp, printNative } from "./utils/nativeTools";
import React from "react";
import ReactDOM from "react-dom/client";
import AppRouter from "./router/AppRouter";
import "./index.css";
import { initAppearance } from "./theme/engine";
import "./pwa"; // регистрация сервис-воркера + перехват установки (только https)

// Применяем сохранённое оформление до рендера (движок тем).
initAppearance();
if (isNativeApp()) window.print = () => printNative();

ReactDOM.createRoot(document.getElementById("root")).render(
  <React.StrictMode>
    <AppRouter />
  </React.StrictMode>
);