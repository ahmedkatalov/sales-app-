import { lazy, Suspense } from "react";
import { BrowserRouter, Routes, Route } from "react-router-dom";

import App from "../App";

// Standalone-страницы (киоск/админка) грузятся лениво — не тянутся в общий бандл.
const ShopPage = lazy(() => import("../pages/ShopPage"));
const MenuPage = lazy(() => import("../pages/MenuPage"));
const SuperAdminPage = lazy(() => import("../pages/SuperAdminPage"));

const Fallback = (
  <div className="grid min-h-dvh place-items-center text-[var(--text-muted)]" role="status">
    Загрузка…
  </div>
);

export default function AppRouter() {
  return (
    <BrowserRouter>
      <Suspense fallback={Fallback}>
        <Routes>
          {/* Super Admin панель — защищена токеном */}
          <Route path="/super-admin" element={<SuperAdminPage />} />

          {/* Публичные standalone страницы (TV/киоск) — без навигации App */}
          <Route path="/shop" element={<ShopPage />} />
          <Route path="/menu" element={<MenuPage />} />

          {/* Основное приложение — все остальные роуты включая /expenses, /work, /pos и т.д. */}
          <Route path="/*" element={<App />} />
        </Routes>
      </Suspense>
    </BrowserRouter>
  );
}
