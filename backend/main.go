package main

import (
	"database/sql"
	"github.com/gin-contrib/cors"
	"github.com/gin-gonic/gin"
	_ "github.com/mattn/go-sqlite3"
	"log"
	"os"
	"strings"
)

func main() {
	if err := os.MkdirAll("./data", os.ModePerm); err != nil {
		log.Fatal(err)
	}

	var err error
	db, err = sql.Open("sqlite3", "file:./data/app.db?_busy_timeout=10000&_journal_mode=WAL&_foreign_keys=on")
	if err != nil {
		log.Fatal(err)
	}

	db.SetMaxOpenConns(1)
	db.SetMaxIdleConns(1)

	if err := db.Ping(); err != nil {
		log.Fatal(err)
	}

	if _, err := db.Exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=10000; PRAGMA foreign_keys=ON;`); err != nil {
		log.Fatal(err)
	}

	createTables()
	applyAISettingsFromDB() // атомарная конфигурация ИИ из БД с fallback на окружение
	initEmailJS()
	r := buildRouter()
	log.Println("Backend started on http://localhost:3000")
	if err := r.Run(":3000"); err != nil {
		log.Fatal(err)
	}
}

func buildRouter() *gin.Engine {
	r := gin.Default()

	allowedOrigins := parseAllowedOrigins(os.Getenv("ALLOWED_ORIGINS"))

	r.Use(cors.New(cors.Config{
		AllowOrigins:     allowedOrigins,
		AllowMethods:     []string{"GET", "POST", "PUT", "DELETE", "OPTIONS"},
		AllowHeaders:     []string{"Origin", "Content-Type", "Authorization", "X-Owner-Account-ID", "X-Data-Account-ID", "X-Super-Token", "X-Requested-With", "X-Order-Key"},
		AllowCredentials: true,
	}))

	// ---------------------------------------------------------------------------
	// Публичные маршруты — только логин и выход
	// Регистрация убрана из публичного доступа!
	// ---------------------------------------------------------------------------
	r.POST("/auth/login", login)
	r.POST("/auth/login-otp/request", requestLoginOTP)
	r.POST("/auth/login-otp/confirm", confirmLoginOTP)

	// Публичный приём заказов с сайта меню (по ключу приёма, без логина).
	r.POST("/public/orders", receiveOnlineOrder)

	// ---------------------------------------------------------------------------
	// Super-admin маршруты — защищены токеном SUPER_ADMIN_TOKEN из .env
	// Используются только тобой для создания компаний (аккаунтов)
	// ---------------------------------------------------------------------------
	super := r.Group("/super", superAdminRequired())
	super.GET("/accounts", superListAccounts)
	super.POST("/accounts", superCreateAccount)
	super.DELETE("/accounts/:id", superDeleteAccount)

	// ---------------------------------------------------------------------------
	// Защищённые маршруты — все запросы проверяются через authRequired()
	// ---------------------------------------------------------------------------
	auth := r.Group("/", authRequired())

	auth.POST("/auth/logout", logout)

	auth.GET("/workspaces", getWorkspaces)
	auth.POST("/workspaces", createWorkspace)
	auth.DELETE("/workspaces/:id", deleteWorkspace)
	auth.PUT("/account", updateAccountName) // переименование владельца/компании
	auth.GET("/workspace-access", getWorkspaceAccess)
	auth.POST("/workspace-access", grantWorkspaceAccess)
	auth.DELETE("/workspace-access/:id", revokeWorkspaceAccess)
	auth.GET("/my-workspaces", getMyWorkspaces)
	auth.GET("/user-permissions", getUserPermissions)
	auth.GET("/user-permissions/my", getMyPermissions)
	auth.PUT("/user-permissions/:userId", setUserPermissions)

	auth.GET("/workspace-users", getWorkspaceUsers)
	auth.POST("/workspace-users", createWorkspaceUser)
	auth.DELETE("/workspace-users/:id", deleteWorkspaceUser)

	auth.GET("/employees", getEmployees)
	auth.POST("/employees", createEmployee)
	auth.PUT("/employees/:id/password", setEmployeePassword)
	auth.PUT("/employees/:id/assignment", assignCashier)
	auth.POST("/employees/:id/verify", verifyEmployeePassword)
	auth.DELETE("/employees/:id", deleteEmployee)

	auth.GET("/cards", getCards)
	auth.POST("/cards", createCard)
	auth.DELETE("/cards/:id", deleteCard)

	// Оформление — общее на аккаунт (владелец задаёт, у всех применяется)
	auth.GET("/settings/appearance", getAppearanceSettings)
	auth.PUT("/settings/appearance", setAppearanceSettings)
	auth.GET("/settings/cashier", getCashierSettings)
	auth.PUT("/settings/cashier", setCashierSettings)
	auth.GET("/settings/business-day", getBusinessDaySettings)
	auth.PUT("/settings/business-day", setBusinessDaySettings)
	// Настройки ИИ (ключ/модель/базовый URL) — только владелец/админ.
	auth.GET("/settings/ai", getAISettings)
	auth.PUT("/settings/ai", setAISettings)
	auth.POST("/settings/ai/test", testAISettings)
	auth.POST("/settings/ai/models", getAIModels)
	auth.POST("/settings/ai/balance", getAIBalance)
	auth.GET("/settings/ai/usage", getAIUsage)
	auth.GET("/settings/ai/limits", getAILimits)
	auth.PUT("/settings/ai/limits", setAILimits)
	auth.GET("/settings/receipts", getReceiptSettings)
	auth.PUT("/settings/receipts", setReceiptSettings)
	auth.POST("/settings/receipts/test", testReceiptSettings)
	auth.GET("/receipts/status", getReceiptStatus)
	registerReceiptStation(auth)

	// BI-аналитика по продавцам (управленческий отчёт)
	auth.GET("/analytics/employees", getEmployeeAnalytics)

	auth.GET("/product-types", getProductTypes)
	auth.POST("/product-types", createProductType)
	auth.PUT("/product-types/:id", updateProductType)
	auth.DELETE("/product-types/:id", deleteProductType)

	auth.GET("/product-categories", getProductCategories)
	auth.POST("/product-categories", createProductCategory)
	auth.PUT("/product-categories/:id", updateProductCategory)
	auth.DELETE("/product-categories/:id", deleteProductCategory)

	auth.GET("/warehouse/items", getWarehouseItems)
	auth.GET("/warehouse/deleted-items", getDeletedWarehouseItems)
	auth.POST("/warehouse/items", createWarehouseItem)
	auth.GET("/warehouse/items/similar", getSimilarWarehouseItems)
	auth.POST("/ai/warehouse/parse", parseWarehousePurchaseAI)
	auth.POST("/ai/warehouse/parse-photo", parseReceiptPhotoAI)
	auth.GET("/ai/warehouse/parse-photo/:jobId", getReceiptPhotoJob)
	auth.POST("/ai/intent", detectIntent)
	auth.POST("/ai/menu/price", applyAssistantPrice)
	auth.POST("/ai/warehouse/purchase", applyAssistantPurchase)
	auth.POST("/ai/warehouse/ask", askWarehouseAI)
	auth.POST("/ai/expense/parse", parseExpenseAI)
	auth.POST("/ai/menu/parse", parseMenuProductAI)
	auth.POST("/ai/menu/parse-photo", parseMenuPhotoAI)
	auth.POST("/ai/menu/suggest", suggestMenuProduct)
	auth.POST("/ai/ingredient/suggest", suggestIngredient)
	auth.POST("/warehouse/items/:id/purchase", purchaseWarehouseItem)
	auth.PUT("/warehouse/items/:id", updateWarehouseItem)
	auth.DELETE("/warehouse/items/:id", deleteWarehouseItem)
	auth.DELETE("/warehouse/items/:id/last-purchase", deleteLastWarehousePurchase)
	auth.DELETE("/warehouse/items/:id/batches/:batchId", cancelWarehousePurchase)
	auth.GET("/warehouse/movements", getWarehouseMovements)
	auth.GET("/warehouse/items/:id/batches", getWarehouseBatches)
	auth.POST("/warehouse/items/:id/writeoff", writeOffWarehouseItem)
	auth.POST("/warehouse/items/:id/inventory", inventoryWarehouseItem)
	auth.POST("/warehouse/items/:id/hide", hideWarehouseItem)

	auth.GET("/menu-products", getMenuProducts)
	auth.POST("/menu-products", createMenuProduct)
	auth.PUT("/menu-products/:id", updateMenuProduct)
	auth.DELETE("/menu-products/:id", deleteMenuProduct)

	// Перенос (копирование) меню между точками владельца
	auth.GET("/menu/overview", getMenuOverview)
	auth.POST("/menu/copy", copyMenuBetweenWorkspaces)

	// Импорт меню кухни из PDF (структура парсится на фронте)
	auth.POST("/menu/import", importMenu)

	auth.POST("/sales", createSale)
	auth.GET("/sales", getSales)
	auth.DELETE("/sales/:id", voidSale)
	auth.GET("/sales/stats", getSalesStats)
	auth.GET("/sales/daily", getSalesDaily)
	auth.GET("/sales/:id/receipt", getSaleReceipt)
	auth.POST("/sales/:id/receipt/send", sendSaleReceipt)

	// Денежная касса (смена)
	auth.GET("/cash/shift/current", getCurrentCashShift)
	auth.GET("/cash/shift/sales", getShiftSales)
	auth.GET("/cash/shift/movements", getShiftMovements)
	auth.POST("/cash/shift/open", openCashShift)
	auth.POST("/cash/shift/close", closeCashShift)
	auth.POST("/cash/movement", addCashMovement)
	auth.GET("/cash/shifts", listCashShifts)
	auth.GET("/pending-sales", getPendingSales)
	auth.POST("/pending-sales", createPendingSale)
	auth.POST("/pending-sales/:id/items", appendPendingSaleItems)
	auth.POST("/pending-sales/:id/confirm", confirmPendingSale)
	auth.DELETE("/pending-sales/:id", deletePendingSale)

	// Онлайн-заказы с сайта: касса читает/меняет статус; ключ приёма — владельцу.
	auth.GET("/online-orders", getOnlineOrders)
	auth.POST("/online-orders/:id/status", setOnlineOrderStatus)
	auth.GET("/online-orders/key", getOnlineOrderKey)
	auth.POST("/online-orders/key/rotate", rotateOnlineOrderKey)
	auth.GET("/debt-customers", getDebtCustomers)
	auth.GET("/debts", getDebts)
	auth.POST("/debts/:id/close", closeDebt)
	auth.DELETE("/debts/history", clearDebtHistory)
	auth.GET("/debt-payments", getDebtPayments)
	auth.POST("/debt-payments", createDebtPayment)
	auth.DELETE("/debt-payments/:id", deleteDebtPayment)

	auth.GET("/global-expenses", getGlobalExpenses)
	auth.POST("/global-expenses", createGlobalExpense)
	auth.DELETE("/global-expenses/:id", deleteGlobalExpense)
	auth.POST("/global-expenses/:id/photo", uploadExpensePhoto)
	auth.GET("/global-expenses/:id/photo", getExpensePhoto)
	auth.DELETE("/global-expenses/:id/photo", deleteExpensePhoto)

	// Расчёты с владельцем (вклады/возвраты/изъятия)
	auth.GET("/finance/owner", getOwnerFinance)
	auth.POST("/finance/owner", createOwnerEntry)
	auth.DELETE("/finance/owner/:id", deleteOwnerEntry)

	// Стартовые балансы (миграция с другой системы)
	auth.GET("/finance/opening", getOpeningBalances)
	auth.PUT("/finance/opening", setOpeningBalances)

	// Месячный финансовый отчёт
	auth.GET("/finance/report", getFinanceReport)

	auth.GET("/expenses/:folderId/:monthId", getExpenses)
	auth.POST("/expenses", addExpense)
	auth.DELETE("/expenses/:id", deleteExpense)

	auth.GET("/folders", getFolders)
	auth.POST("/folders", createFolder)

	auth.GET("/months/:folderId", getMonths)
	auth.POST("/months", createMonth)
	auth.POST("/months/copy-items", copyItemsToMonth)

	auth.GET("/items/:monthId", getItems)
	auth.POST("/items", addItem)
	auth.PUT("/items/:id", updateItem)
	auth.DELETE("/items/:id", deleteItem)

	return r
}

func parseAllowedOrigins(env string) []string {
	env = strings.TrimSpace(env)
	if env == "" {
		return []string{
			"http://localhost:5173",
			"http://127.0.0.1:5173",
			"http://localhost:5174",
			"http://127.0.0.1:5174",
			"http://localhost:5177",
			"http://127.0.0.1:5177",
		}
	}
	parts := strings.Split(env, ",")
	out := make([]string, 0, len(parts))
	for _, p := range parts {
		if s := strings.TrimSpace(p); s != "" {
			out = append(out, s)
		}
	}
	return out
}
