package main

import "log"

func createTables() {
	_, err := db.Exec(`
	CREATE TABLE IF NOT EXISTS accounts (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		name TEXT NOT NULL,
		created_at TEXT
	);

	CREATE TABLE IF NOT EXISTS workspaces (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		account_id INTEGER NOT NULL,
		name TEXT NOT NULL,
		is_main INTEGER DEFAULT 0,
		created_at TEXT
	);

	CREATE TABLE IF NOT EXISTS users (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		account_id INTEGER DEFAULT 1,
		owner_account_id INTEGER DEFAULT 0,
		workspace_id INTEGER DEFAULT 0,
		data_account_id INTEGER DEFAULT 0,
		username TEXT NOT NULL UNIQUE,
		password TEXT NOT NULL,
		role TEXT NOT NULL,
		created_at TEXT
	);

	CREATE TABLE IF NOT EXISTS user_permissions (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		user_id INTEGER NOT NULL,
		owner_account_id INTEGER NOT NULL,
		workspace_id INTEGER DEFAULT 0,
		pages TEXT DEFAULT '[]',
		updated_at TEXT,
		UNIQUE(user_id, workspace_id)
	);

	CREATE TABLE IF NOT EXISTS user_workspaces (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		user_id INTEGER NOT NULL,
		owner_account_id INTEGER NOT NULL,
		workspace_id INTEGER NOT NULL,
		data_account_id INTEGER NOT NULL,
		role TEXT DEFAULT 'branch_admin',
		created_at TEXT,
		UNIQUE(user_id, workspace_id)
	);

	CREATE TABLE IF NOT EXISTS employees (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		account_id INTEGER DEFAULT 1,
		name TEXT NOT NULL,
		created_at TEXT
	);

	CREATE TABLE IF NOT EXISTS cards (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		account_id INTEGER DEFAULT 1,
		name TEXT NOT NULL,
		owner TEXT,
		created_at TEXT
	);

	CREATE TABLE IF NOT EXISTS product_types (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		account_id INTEGER DEFAULT 1,
		name TEXT NOT NULL,
		created_at TEXT
	);

	CREATE TABLE IF NOT EXISTS product_categories (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		account_id INTEGER DEFAULT 1,
		name TEXT NOT NULL,
		type_id INTEGER DEFAULT 0,
		type TEXT DEFAULT '',
		created_at TEXT
	);

	CREATE TABLE IF NOT EXISTS menu_products (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		account_id INTEGER DEFAULT 1,
		category_id INTEGER DEFAULT 0,
		name TEXT NOT NULL,
		category TEXT,
		type TEXT DEFAULT '',
		price REAL DEFAULT 0,
		cost REAL DEFAULT 0,
		hidden INTEGER DEFAULT 0,
		created_at TEXT
	);

	CREATE TABLE IF NOT EXISTS warehouse_items (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		account_id INTEGER DEFAULT 1,
		name TEXT NOT NULL,
		unit TEXT DEFAULT 'g',
		quantity REAL DEFAULT 0,
		price REAL DEFAULT 0,
		unit_cost REAL DEFAULT 0,
		supplier TEXT DEFAULT '',
		expiry_date TEXT DEFAULT '',
		min_quantity REAL DEFAULT 0,
		note TEXT DEFAULT '',
		hidden INTEGER DEFAULT 0,
		deleted INTEGER DEFAULT 0,
		deleted_at TEXT DEFAULT '',
		delete_reason TEXT DEFAULT '',
		delete_note TEXT DEFAULT '',
		created_at TEXT
	);

	CREATE TABLE IF NOT EXISTS stock_batches (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		account_id INTEGER DEFAULT 1,
		warehouse_item_id INTEGER DEFAULT 0,
		quantity REAL DEFAULT 0,
		remaining_quantity REAL DEFAULT 0,
		purchase_price REAL DEFAULT 0,
		unit_cost REAL DEFAULT 0,
		supplier TEXT DEFAULT '',
		expiry_date TEXT DEFAULT '',
		note TEXT DEFAULT '',
		created_at TEXT
	);

	CREATE TABLE IF NOT EXISTS warehouse_movements (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		account_id INTEGER DEFAULT 1,
		warehouse_item_id INTEGER DEFAULT 0,
		movement_type TEXT,
		quantity REAL DEFAULT 0,
		reason TEXT DEFAULT '',
		note TEXT DEFAULT '',
		hidden INTEGER DEFAULT 0,
		deleted INTEGER DEFAULT 0,
		deleted_at TEXT DEFAULT '',
		delete_reason TEXT DEFAULT '',
		delete_note TEXT DEFAULT '',
		created_at TEXT
	);

	CREATE TABLE IF NOT EXISTS product_recipes (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		account_id INTEGER DEFAULT 1,
		product_id INTEGER DEFAULT 0,
		warehouse_item_id INTEGER DEFAULT 0,
		ingredient_name TEXT DEFAULT '',
		quantity REAL DEFAULT 0,
		input_quantity REAL DEFAULT 0,
		input_unit TEXT DEFAULT '',
		conversion_note TEXT DEFAULT ''
	);

	CREATE TABLE IF NOT EXISTS sales (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		account_id INTEGER DEFAULT 1,
		employee_id INTEGER DEFAULT 0,
		employee_name TEXT NOT NULL DEFAULT '',
		payment_type TEXT,
		card_id INTEGER,
		subtotal REAL DEFAULT 0,
		discount_percent REAL DEFAULT 0,
		discount_amount REAL DEFAULT 0,
		total REAL DEFAULT 0,
		cash_given REAL DEFAULT 0,
		change_amount REAL DEFAULT 0,
		client_ref TEXT DEFAULT '',
		ledger_month TEXT NOT NULL DEFAULT '',
		voided_at TEXT NOT NULL DEFAULT '',
		voided_by INTEGER NOT NULL DEFAULT 0,
		created_at TEXT
	);

	CREATE TABLE IF NOT EXISTS sale_items (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		sale_id INTEGER,
		ledger_item_id INTEGER,
		net_total REAL,
		product_id INTEGER,
		name TEXT,
		type TEXT,
		qty REAL DEFAULT 1,
		price REAL DEFAULT 0,
		cost REAL DEFAULT 0,
		total REAL DEFAULT 0
	);

	` + saleStockSchema + `

	CREATE TABLE IF NOT EXISTS receipt_settings (
		account_id INTEGER PRIMARY KEY,
		enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
		mode TEXT NOT NULL DEFAULT 'print' CHECK (mode IN ('print', 'webhook')),
		shop_name TEXT NOT NULL DEFAULT '',
		shop_font TEXT NOT NULL DEFAULT 'sans' CHECK (shop_font IN ('sans', 'serif', 'italic', 'mono')),
		shop_size TEXT NOT NULL DEFAULT 'medium' CHECK (shop_size IN ('small', 'medium', 'large')),
		show_brand INTEGER NOT NULL DEFAULT 1 CHECK (show_brand IN (0, 1)),
		endpoint TEXT NOT NULL DEFAULT '',
		token TEXT NOT NULL DEFAULT ''
	);

	CREATE TABLE IF NOT EXISTS receipt_deliveries (
		account_id INTEGER NOT NULL,
		sale_id INTEGER NOT NULL REFERENCES sales(id) ON DELETE CASCADE,
		status TEXT NOT NULL CHECK (status IN ('sending', 'sent', 'failed')),
		attempt_id TEXT NOT NULL,
		endpoint TEXT NOT NULL,
		shop_name TEXT NOT NULL,
		destination_locked INTEGER NOT NULL DEFAULT 0 CHECK (destination_locked IN (0, 1)),
		updated_at INTEGER NOT NULL,
		PRIMARY KEY (account_id, sale_id)
	);

	CREATE TABLE IF NOT EXISTS receipt_stations (
		account_id INTEGER PRIMARY KEY,
		station_key TEXT NOT NULL,
		printer_name TEXT NOT NULL DEFAULT '',
		last_seen INTEGER NOT NULL
	);

	CREATE TABLE IF NOT EXISTS receipt_print_jobs (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		account_id INTEGER NOT NULL,
		station_key TEXT NOT NULL,
		request_id TEXT NOT NULL,
		sale_id INTEGER NOT NULL CHECK (sale_id >= 0),
		status TEXT NOT NULL CHECK (status IN ('queued','claimed','sent','failed','expired','unknown')),
		updated_at INTEGER NOT NULL,
		UNIQUE (account_id, request_id)
	);
	CREATE INDEX IF NOT EXISTS receipt_print_queue ON receipt_print_jobs(account_id, id) WHERE status = 'queued';
	CREATE INDEX IF NOT EXISTS receipt_print_sale ON receipt_print_jobs(account_id, sale_id, updated_at);
	CREATE INDEX IF NOT EXISTS receipt_print_transient ON receipt_print_jobs(account_id, updated_at) WHERE request_id NOT GLOB 'auto-*';

	CREATE TABLE IF NOT EXISTS pending_sales (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		account_id INTEGER DEFAULT 1,
		employee_id INTEGER DEFAULT 0,
		seller_name TEXT DEFAULT '',
		subtotal REAL DEFAULT 0,
		discount_percent REAL DEFAULT 0,
		discount_amount REAL DEFAULT 0,
		total REAL DEFAULT 0,
		items_json TEXT DEFAULT '[]',
		addition_refs TEXT NOT NULL DEFAULT '[]',
		created_at TEXT
	);

	-- Ключ создания остаётся после оплаты или отмены, чтобы повтор запроса
	-- после потери связи не открыл закрытый чек и не списал склад второй раз.
	CREATE TABLE IF NOT EXISTS pending_sale_requests (
		account_id INTEGER NOT NULL,
		client_ref TEXT NOT NULL,
		pending_sale_id INTEGER NOT NULL,
		PRIMARY KEY (account_id, client_ref)
	);

	CREATE TABLE IF NOT EXISTS pending_sale_reservations (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		pending_sale_id INTEGER NOT NULL,
		account_id INTEGER DEFAULT 1,
		product_id INTEGER DEFAULT 0,
		sale_item_index INTEGER NOT NULL DEFAULT -1,
		warehouse_item_id INTEGER DEFAULT 0,
		batch_id INTEGER DEFAULT 0,
		quantity REAL DEFAULT 0,
		unit_cost REAL DEFAULT 0,
		total_cost REAL DEFAULT 0,
		created_at TEXT
	);

	CREATE TABLE IF NOT EXISTS debt_customers (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		account_id INTEGER DEFAULT 1,
		name TEXT NOT NULL,
		created_at TEXT
	);

	CREATE TABLE IF NOT EXISTS debts (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		account_id INTEGER DEFAULT 1,
		customer_id INTEGER DEFAULT 0,
		sale_id INTEGER DEFAULT 0,
		amount REAL DEFAULT 0,
		status TEXT DEFAULT 'open',
		created_at TEXT,
		paid_at TEXT DEFAULT ''
	);

	CREATE TABLE IF NOT EXISTS global_expenses (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		account_id INTEGER DEFAULT 1,
		employee_id INTEGER DEFAULT 0,
		category TEXT,
		type TEXT,
		name TEXT,
		amount REAL DEFAULT 0,
		comment TEXT,
		created_at TEXT
	);

	CREATE TABLE IF NOT EXISTS folders (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		account_id INTEGER DEFAULT 1,
		name TEXT NOT NULL,
		created_at TEXT
	);

	CREATE TABLE IF NOT EXISTS months (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		folder_id INTEGER NOT NULL,
		month TEXT NOT NULL,
		created_at TEXT,
		UNIQUE(folder_id, month)
	);

	CREATE TABLE IF NOT EXISTS items (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		folder_id INTEGER NOT NULL,
		month_id INTEGER NOT NULL,
		name TEXT,
		cost REAL DEFAULT 0,
		price REAL DEFAULT 0,
		qty REAL DEFAULT 0
	);

	CREATE TABLE IF NOT EXISTS user_sessions (
		token TEXT PRIMARY KEY,
		user_id INTEGER NOT NULL,
		created_at TEXT NOT NULL,
		expires_at TEXT NOT NULL
	);

	CREATE TABLE IF NOT EXISTS login_otp_codes (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		user_id INTEGER NOT NULL,
		code TEXT NOT NULL,
		email TEXT NOT NULL,
		expires_at TEXT NOT NULL,
		used_at TEXT,
		attempts INTEGER NOT NULL DEFAULT 0,
		created_at TEXT NOT NULL
	);

	CREATE TABLE IF NOT EXISTS expenses (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		account_id INTEGER DEFAULT 1,
		folder_id INTEGER NOT NULL,
		month_id INTEGER NOT NULL,
		category TEXT NOT NULL,
		type TEXT,
		sub_type TEXT,
		name TEXT,
		qty REAL DEFAULT 0,
		price REAL DEFAULT 0,
		amount REAL DEFAULT 0,
		comment TEXT
	);

	CREATE TABLE IF NOT EXISTS cash_shifts (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		account_id INTEGER DEFAULT 1,
		status TEXT DEFAULT 'open',
		opening_cash REAL DEFAULT 0,
		opened_by TEXT DEFAULT '',
		opened_at TEXT DEFAULT '',
		closed_by TEXT DEFAULT '',
		closed_at TEXT DEFAULT '',
		expected_cash REAL DEFAULT 0,
		counted_cash REAL DEFAULT 0,
		difference REAL DEFAULT 0,
		cash_sales REAL DEFAULT 0,
		cash_in REAL DEFAULT 0,
		cash_out REAL DEFAULT 0,
		note TEXT DEFAULT ''
	);

	CREATE TABLE IF NOT EXISTS cash_movements (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		account_id INTEGER DEFAULT 1,
		shift_id INTEGER DEFAULT 0,
		type TEXT DEFAULT '',
		amount REAL DEFAULT 0,
		note TEXT DEFAULT '',
		created_by TEXT DEFAULT '',
		created_at TEXT DEFAULT ''
	);
	`)

	if err != nil {
		log.Fatal(err)
	}

	migrations := []string{
		`ALTER TABLE receipt_settings ADD COLUMN shop_font TEXT NOT NULL DEFAULT 'sans' CHECK (shop_font IN ('sans', 'serif', 'italic', 'mono'))`,
		`ALTER TABLE receipt_settings ADD COLUMN shop_size TEXT NOT NULL DEFAULT 'medium' CHECK (shop_size IN ('small', 'medium', 'large'))`,
		`ALTER TABLE receipt_settings ADD COLUMN show_brand INTEGER NOT NULL DEFAULT 1 CHECK (show_brand IN (0, 1))`,
		`ALTER TABLE receipt_stations ADD COLUMN printer_name TEXT NOT NULL DEFAULT ''`,
		`ALTER TABLE users ADD COLUMN email TEXT DEFAULT ''`,
		`CREATE TABLE IF NOT EXISTS user_sessions (token TEXT PRIMARY KEY, user_id INTEGER NOT NULL, created_at TEXT NOT NULL, expires_at TEXT NOT NULL)`,
		`ALTER TABLE users ADD COLUMN account_id INTEGER DEFAULT 1`,
		`ALTER TABLE users ADD COLUMN owner_account_id INTEGER DEFAULT 0`,
		`ALTER TABLE users ADD COLUMN workspace_id INTEGER DEFAULT 0`,
		`ALTER TABLE users ADD COLUMN data_account_id INTEGER DEFAULT 0`,
		`ALTER TABLE employees ADD COLUMN account_id INTEGER DEFAULT 1`,
		`ALTER TABLE cards ADD COLUMN account_id INTEGER DEFAULT 1`,
		`ALTER TABLE menu_products ADD COLUMN account_id INTEGER DEFAULT 1`,
		`ALTER TABLE menu_products ADD COLUMN category_id INTEGER DEFAULT 0`,
		`ALTER TABLE menu_products ADD COLUMN cost REAL DEFAULT 0`,
		`ALTER TABLE menu_products ADD COLUMN hidden INTEGER DEFAULT 0`,
		`ALTER TABLE product_categories ADD COLUMN account_id INTEGER DEFAULT 1`,
		`ALTER TABLE product_categories ADD COLUMN type_id INTEGER DEFAULT 0`,
		`ALTER TABLE product_categories ADD COLUMN type TEXT DEFAULT ''`,
		`ALTER TABLE sales ADD COLUMN account_id INTEGER DEFAULT 1`,
		`ALTER TABLE sales ADD COLUMN employee_id INTEGER DEFAULT 0`,
		`ALTER TABLE sales ADD COLUMN employee_name TEXT NOT NULL DEFAULT ''`,
		// В старых чеках сохранился только id. Фиксируем доступные имена
		// до удаления профилей, не перезаписывая уже выданные чеки.
		`UPDATE sales AS s SET employee_name = e.name
			FROM employees AS e
			WHERE s.employee_id = e.id AND s.account_id = e.account_id
			  AND s.employee_id > 0 AND IFNULL(s.employee_name,'') = ''`,
		`ALTER TABLE global_expenses ADD COLUMN account_id INTEGER DEFAULT 1`,
		`ALTER TABLE global_expenses ADD COLUMN employee_id INTEGER DEFAULT 0`,
		// Только расходы из кассы фиксируют смену, имя кассира и ключ повтора.
		`ALTER TABLE global_expenses ADD COLUMN shift_id INTEGER NOT NULL DEFAULT 0`,
		`ALTER TABLE global_expenses ADD COLUMN employee_name TEXT NOT NULL DEFAULT ''`,
		`ALTER TABLE global_expenses ADD COLUMN client_ref TEXT NOT NULL DEFAULT ''`,
		`CREATE UNIQUE INDEX IF NOT EXISTS idx_global_expenses_client_ref ON global_expenses(account_id, client_ref) WHERE client_ref != ''`,
		// Источник оплаты расхода: 'cash' (из кассы) | 'card' (с карты) | 'owner' (личные деньги владельца).
		// 'owner' не трогает кассу, но создаёт долг бизнеса перед владельцем.
		`ALTER TABLE global_expenses ADD COLUMN payment_source TEXT DEFAULT 'cash'`,
		// Расходы из кассы за смену — фиксируем в истории смены (уменьшают ожидаемую наличность).
		`ALTER TABLE cash_shifts ADD COLUMN cash_expenses REAL DEFAULT 0`,
		`CREATE INDEX IF NOT EXISTS idx_cash_shift_open ON cash_shifts(account_id, id) WHERE status = 'open'`,
		`CREATE INDEX IF NOT EXISTS idx_cash_movements_shift ON cash_movements(account_id, shift_id, id)`,
		// Внесения и изъятия без ключа в старых версиях остаются независимыми.
		`ALTER TABLE cash_movements ADD COLUMN employee_id INTEGER NOT NULL DEFAULT 0`,
		`ALTER TABLE cash_movements ADD COLUMN client_ref TEXT NOT NULL DEFAULT ''`,
		`CREATE UNIQUE INDEX IF NOT EXISTS idx_cash_movements_client_ref ON cash_movements(account_id, client_ref) WHERE client_ref != ''`,
		// Движение владельца за смену (вклад +, возврат/изъятие −) — чтобы история сходилась.
		`ALTER TABLE cash_shifts ADD COLUMN owner_cash REAL DEFAULT 0`,
		// Леджер расчётов с владельцем: вклад в кассу (contribution: +касса, +долг),
		// возврат владельцу (reimbursement: −касса, −долг), изъятие прибыли (withdrawal: −касса).
		`CREATE TABLE IF NOT EXISTS owner_ledger (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			account_id INTEGER DEFAULT 1,
			kind TEXT NOT NULL,
			amount REAL DEFAULT 0,
			note TEXT DEFAULT '',
			employee_id INTEGER DEFAULT 0,
			created_at TEXT
		)`,
		// Стартовые балансы (миграция): одна строка на точку — финансовая точка отсчёта
		// при переходе с другой системы. Это НЕ транзакции.
		`CREATE TABLE IF NOT EXISTS opening_balances (
			account_id INTEGER PRIMARY KEY,
			as_of_date TEXT DEFAULT '',
			cash REAL DEFAULT 0,
			bank REAL DEFAULT 0,
			owed_to_owner REAL DEFAULT 0,
			inventory_value REAL DEFAULT 0,
			customer_debts REAL DEFAULT 0,
			supplier_debts REAL DEFAULT 0,
			revenue REAL DEFAULT 0,
			expenses REAL DEFAULT 0,
			note TEXT DEFAULT '',
			updated_at TEXT DEFAULT ''
		)`,
		`ALTER TABLE folders ADD COLUMN account_id INTEGER DEFAULT 1`,
		`ALTER TABLE workspaces ADD COLUMN is_main INTEGER DEFAULT 0`,
		`ALTER TABLE warehouse_items ADD COLUMN account_id INTEGER DEFAULT 1`,
		`ALTER TABLE warehouse_items ADD COLUMN name TEXT DEFAULT ''`,
		`ALTER TABLE warehouse_items ADD COLUMN unit TEXT DEFAULT 'g'`,
		`ALTER TABLE warehouse_items ADD COLUMN quantity REAL DEFAULT 0`,
		`ALTER TABLE warehouse_items ADD COLUMN price REAL DEFAULT 0`,
		`ALTER TABLE warehouse_items ADD COLUMN unit_cost REAL DEFAULT 0`,
		`ALTER TABLE warehouse_items ADD COLUMN supplier TEXT DEFAULT ''`,
		`ALTER TABLE warehouse_items ADD COLUMN expiry_date TEXT DEFAULT ''`,
		`ALTER TABLE warehouse_items ADD COLUMN min_quantity REAL DEFAULT 0`,
		`ALTER TABLE warehouse_items ADD COLUMN note TEXT DEFAULT ''`,
		`ALTER TABLE warehouse_items ADD COLUMN hidden INTEGER DEFAULT 0`,
		`ALTER TABLE warehouse_items ADD COLUMN deleted INTEGER DEFAULT 0`,
		`ALTER TABLE warehouse_items ADD COLUMN deleted_at TEXT DEFAULT ''`,
		`ALTER TABLE warehouse_items ADD COLUMN delete_reason TEXT DEFAULT ''`,
		`ALTER TABLE warehouse_items ADD COLUMN delete_note TEXT DEFAULT ''`,
		`ALTER TABLE warehouse_items ADD COLUMN created_at TEXT DEFAULT ''`,
		`ALTER TABLE warehouse_items ADD COLUMN control_mode TEXT DEFAULT 'exact'`,
		`ALTER TABLE warehouse_items ADD COLUMN loss_percent REAL DEFAULT 0`,
		`ALTER TABLE warehouse_items ADD COLUMN inventory_method TEXT DEFAULT 'fifo'`,
		`ALTER TABLE warehouse_items ADD COLUMN packaging_quantity REAL DEFAULT 1`,
		`ALTER TABLE product_recipes ADD COLUMN input_quantity REAL DEFAULT 0`,
		`ALTER TABLE product_recipes ADD COLUMN input_unit TEXT DEFAULT ''`,
		`ALTER TABLE product_recipes ADD COLUMN conversion_note TEXT DEFAULT ''`,
		`ALTER TABLE product_recipes ADD COLUMN ingredient_name TEXT DEFAULT ''`,
		`ALTER TABLE warehouse_movements ADD COLUMN account_id INTEGER DEFAULT 1`,
		`ALTER TABLE warehouse_movements ADD COLUMN warehouse_item_id INTEGER DEFAULT 0`,
		`ALTER TABLE warehouse_movements ADD COLUMN movement_type TEXT DEFAULT ''`,
		`ALTER TABLE warehouse_movements ADD COLUMN quantity REAL DEFAULT 0`,
		`ALTER TABLE warehouse_movements ADD COLUMN reason TEXT DEFAULT ''`,
		`ALTER TABLE warehouse_movements ADD COLUMN note TEXT DEFAULT ''`,
		`ALTER TABLE warehouse_movements ADD COLUMN created_at TEXT DEFAULT ''`,
		`ALTER TABLE product_recipes ADD COLUMN account_id INTEGER DEFAULT 1`,
		`ALTER TABLE product_recipes ADD COLUMN product_id INTEGER DEFAULT 0`,
		`ALTER TABLE product_recipes ADD COLUMN warehouse_item_id INTEGER DEFAULT 0`,
		`ALTER TABLE product_recipes ADD COLUMN quantity REAL DEFAULT 0`,
		`ALTER TABLE stock_batches ADD COLUMN account_id INTEGER DEFAULT 1`,
		`ALTER TABLE stock_batches ADD COLUMN warehouse_item_id INTEGER DEFAULT 0`,
		`ALTER TABLE stock_batches ADD COLUMN quantity REAL DEFAULT 0`,
		`ALTER TABLE stock_batches ADD COLUMN remaining_quantity REAL DEFAULT 0`,
		`ALTER TABLE stock_batches ADD COLUMN purchase_price REAL DEFAULT 0`,
		`ALTER TABLE stock_batches ADD COLUMN unit_cost REAL DEFAULT 0`,
		`ALTER TABLE stock_batches ADD COLUMN supplier TEXT DEFAULT ''`,
		`ALTER TABLE stock_batches ADD COLUMN expiry_date TEXT DEFAULT ''`,
		`ALTER TABLE stock_batches ADD COLUMN note TEXT DEFAULT ''`,
		`ALTER TABLE stock_batches ADD COLUMN created_at TEXT DEFAULT ''`,
		`ALTER TABLE sale_items ADD COLUMN cost REAL DEFAULT 0`,
		`ALTER TABLE expenses ADD COLUMN account_id INTEGER DEFAULT 1`,
		`ALTER TABLE pending_sales ADD COLUMN addition_refs TEXT NOT NULL DEFAULT '[]'`,
		`ALTER TABLE pending_sale_reservations ADD COLUMN pending_sale_id INTEGER DEFAULT 0`,
		`ALTER TABLE pending_sale_reservations ADD COLUMN account_id INTEGER DEFAULT 1`,
		`ALTER TABLE pending_sale_reservations ADD COLUMN product_id INTEGER DEFAULT 0`,
		`ALTER TABLE pending_sale_reservations ADD COLUMN sale_item_index INTEGER NOT NULL DEFAULT -1`,
		`ALTER TABLE pending_sale_reservations ADD COLUMN warehouse_item_id INTEGER DEFAULT 0`,
		`ALTER TABLE pending_sale_reservations ADD COLUMN batch_id INTEGER DEFAULT 0`,
		`ALTER TABLE pending_sale_reservations ADD COLUMN quantity REAL DEFAULT 0`,
		`ALTER TABLE pending_sale_reservations ADD COLUMN unit_cost REAL DEFAULT 0`,
		`ALTER TABLE pending_sale_reservations ADD COLUMN total_cost REAL DEFAULT 0`,
		`ALTER TABLE pending_sale_reservations ADD COLUMN created_at TEXT DEFAULT ''`,
		`ALTER TABLE employees ADD COLUMN password TEXT DEFAULT ''`,
		`ALTER TABLE employees ADD COLUMN user_id INTEGER NOT NULL DEFAULT 0`,
		`CREATE INDEX IF NOT EXISTS idx_employee_login ON employees(account_id, user_id)`,
		`ALTER TABLE menu_products ADD COLUMN is_extra INTEGER DEFAULT 0`,
		`ALTER TABLE sale_items ADD COLUMN is_extra INTEGER DEFAULT 0`,
		// Настройки аккаунта: оформление (appearance) — общее для всех сотрудников
		`CREATE TABLE IF NOT EXISTS account_settings (account_id INTEGER PRIMARY KEY, appearance TEXT DEFAULT '')`,
		`ALTER TABLE account_settings ADD COLUMN appearance TEXT DEFAULT ''`,
		// Идемпотентность продажи: client_ref от фронта дедуплицирует повторную отправку
		// (ретрай после таймаута / повторный тап), чтобы не создать дубль чека.
		`ALTER TABLE sales ADD COLUMN client_ref TEXT DEFAULT ''`,
		`ALTER TABLE sales ADD COLUMN ledger_month TEXT NOT NULL DEFAULT ''`,
		`ALTER TABLE sales ADD COLUMN voided_at TEXT NOT NULL DEFAULT ''`,
		`ALTER TABLE sales ADD COLUMN voided_by INTEGER NOT NULL DEFAULT 0`,
		`ALTER TABLE sale_items ADD COLUMN ledger_item_id INTEGER`,
		`ALTER TABLE sale_items ADD COLUMN net_total REAL`,
		`CREATE VIEW IF NOT EXISTS active_sales AS SELECT * FROM sales WHERE voided_at = ''`,
		`CREATE INDEX IF NOT EXISTS idx_debts_sale ON debts(account_id, sale_id)`,
		`CREATE UNIQUE INDEX IF NOT EXISTS idx_sales_client_ref ON sales(account_id, client_ref) WHERE client_ref != ''`,
		// Индексы под горячие пути (устраняют full-scan в N+1 списков и джойнах):
		`CREATE INDEX IF NOT EXISTS idx_sale_items_sale ON sale_items(sale_id)`,
		`CREATE INDEX IF NOT EXISTS idx_recipes_product ON product_recipes(product_id, account_id)`,
		`CREATE INDEX IF NOT EXISTS idx_sales_account_created ON sales(account_id, created_at)`,
		// Отмена закупки: общий ключ связывает партии склада с расходом ИИ-закупки,
		// чтобы при отмене закупки списался и товар, и связанный расход.
		`ALTER TABLE stock_batches ADD COLUMN purchase_ref TEXT DEFAULT ''`,
		`ALTER TABLE global_expenses ADD COLUMN purchase_ref TEXT DEFAULT ''`,
		`CREATE INDEX IF NOT EXISTS idx_stock_batches_item ON stock_batches(account_id, warehouse_item_id)`,
		`CREATE INDEX IF NOT EXISTS idx_batches_ref ON stock_batches(account_id, purchase_ref)`,
		// Погашение долгов клиентов: отдельный журнал платежей (частичные, с датой,
		// нал/перевод). Долг гасится платежами; строки debts НЕ переводятся в 'paid',
		// остаток = сумма открытых долгов − сумма платежей. Отмена = удаление платежа.
		`CREATE TABLE IF NOT EXISTS debt_payments (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			account_id INTEGER DEFAULT 1,
			customer_id INTEGER NOT NULL,
			amount REAL DEFAULT 0,
			method TEXT DEFAULT 'cash',
			note TEXT DEFAULT '',
			created_by TEXT DEFAULT '',
			created_at TEXT
		)`,
		`CREATE INDEX IF NOT EXISTS idx_debt_payments_acc ON debt_payments(account_id, customer_id)`,
		// Наличные погашения долгов в открытой смене увеличивают ожидаемую наличность.
		`ALTER TABLE cash_shifts ADD COLUMN debt_cash REAL DEFAULT 0`,
		// Время операций хранится с точностью до секунды. Запоминаем последние
		// ID при открытии, чтобы дважды не учитывать деньги при быстрой пересменке.
		`ALTER TABLE cash_shifts ADD COLUMN sale_start_id INTEGER NOT NULL DEFAULT 0`,
		`ALTER TABLE cash_shifts ADD COLUMN expense_start_id INTEGER NOT NULL DEFAULT 0`,
		`ALTER TABLE cash_shifts ADD COLUMN owner_start_id INTEGER NOT NULL DEFAULT 0`,
		`ALTER TABLE cash_shifts ADD COLUMN debt_payment_start_id INTEGER NOT NULL DEFAULT 0`,
		// «Убрать погашенных» прячет клиента из списка долгов, НЕ удаляя платежи
		// (иначе из кассы/финотчёта пропали бы реальные приходы наличных).
		`ALTER TABLE debt_customers ADD COLUMN archived INTEGER DEFAULT 0`,
		// Мягкое удаление карт: скрываем из выбора, но прошлые продажи по карте
		// сохраняют её название (JOIN по card_id продолжает находить строку).
		`ALTER TABLE cards ADD COLUMN archived INTEGER DEFAULT 0`,
		// Время выбора кассира, граница дня чеков и график работы независимы.
		`ALTER TABLE account_settings ADD COLUMN cashier_reset_time TEXT NOT NULL DEFAULT '07:00'`,
		`ALTER TABLE account_settings ADD COLUMN day_start_hour INTEGER DEFAULT 0`,
		`ALTER TABLE account_settings ADD COLUMN day_start_minute INTEGER NOT NULL DEFAULT 0 CHECK(day_start_minute BETWEEN 0 AND 59)`,
		`ALTER TABLE account_settings ADD COLUMN opens_at TEXT NOT NULL DEFAULT ''`,
		`ALTER TABLE account_settings ADD COLUMN closes_at TEXT NOT NULL DEFAULT ''`,
		// Фото накладной/чека к расходу: храним ПУТЬ к файлу на диске (data/uploads/…),
		// не сам блоб — при SetMaxOpenConns(1) блоб в БД тормозил бы всё.
		`ALTER TABLE global_expenses ADD COLUMN photo_path TEXT DEFAULT ''`,
		// Онлайн-заказы с сайта меню: сайт шлёт заказ на POST /public/orders с ключом
		// приёма (order_intake_key), заказ падает во вкладку «Заказы» в кассе.
		`CREATE TABLE IF NOT EXISTS online_orders (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			account_id INTEGER DEFAULT 1,
			status TEXT DEFAULT 'new',
			customer_name TEXT DEFAULT '',
			customer_phone TEXT DEFAULT '',
			address TEXT DEFAULT '',
			comment TEXT DEFAULT '',
			source TEXT DEFAULT 'site',
			total REAL DEFAULT 0,
			items_json TEXT DEFAULT '[]',
			external_id TEXT DEFAULT '',
			created_at TEXT,
			updated_at TEXT
		)`,
		`ALTER TABLE online_orders ADD COLUMN pending_sale_id INTEGER NOT NULL DEFAULT 0`,
		`CREATE INDEX IF NOT EXISTS idx_online_orders_pending ON online_orders(account_id,pending_sale_id) WHERE pending_sale_id>0`,
		`CREATE INDEX IF NOT EXISTS idx_online_orders_acc_status ON online_orders(account_id, status)`,
		`CREATE UNIQUE INDEX IF NOT EXISTS idx_online_orders_ext ON online_orders(account_id, external_id) WHERE external_id != ''`,
		// Ключ приёма заказов с сайта — по нему публичный эндпоинт понимает, в какую
		// точку класть заказ. Уникален; храним в настройках точки.
		`ALTER TABLE account_settings ADD COLUMN order_intake_key TEXT DEFAULT ''`,
		`CREATE UNIQUE INDEX IF NOT EXISTS idx_account_intake_key ON account_settings(order_intake_key) WHERE order_intake_key != ''`,
		// Старое подключение остаётся резервным для компаний без своей настройки.
		`CREATE TABLE IF NOT EXISTS ai_settings (id INTEGER PRIMARY KEY, api_key TEXT DEFAULT '', model TEXT DEFAULT '', base_url TEXT DEFAULT '', updated_at TEXT DEFAULT '')`,
		aiUsageSchema,
		aiLimitsSchema,
		`CREATE TABLE IF NOT EXISTS ai_account_settings (
			owner_account_id INTEGER PRIMARY KEY,
			api_key TEXT NOT NULL DEFAULT '',
			model TEXT NOT NULL,
			base_url TEXT NOT NULL,
			vpn_mode TEXT NOT NULL DEFAULT 'default',
			vpn_key TEXT NOT NULL DEFAULT '',
			updated_at TEXT NOT NULL
		)`,
	}

	for _, q := range migrations {
		db.Exec(q)
	}

	db.Exec(`UPDATE expenses SET account_id = IFNULL((SELECT account_id FROM folders WHERE folders.id = expenses.folder_id), account_id)`)

	// Если склад был создан старым способом без партий — создаём стартовые партии.
	db.Exec(`
		INSERT INTO stock_batches(account_id, warehouse_item_id, quantity, remaining_quantity, purchase_price, unit_cost, supplier, expiry_date, note, created_at)
		SELECT account_id, id, quantity, quantity, price, unit_cost, supplier, expiry_date, note, created_at
		FROM warehouse_items wi
		WHERE quantity > 0
		  AND NOT EXISTS (
			SELECT 1 FROM stock_batches sb
			WHERE sb.account_id = wi.account_id AND sb.warehouse_item_id = wi.id
		  )
	`)

	// Совместимость со старой версией склада, где были min_qty / stock_batches.
	db.Exec(`UPDATE warehouse_items SET min_quantity = min_qty WHERE min_quantity = 0 AND min_qty IS NOT NULL`)
	db.Exec(`UPDATE warehouse_items SET quantity = (SELECT IFNULL(SUM(qty_remaining), 0) FROM stock_batches WHERE stock_batches.item_id = warehouse_items.id AND stock_batches.account_id = warehouse_items.account_id) WHERE quantity = 0`)
	db.Exec(`UPDATE warehouse_items SET unit_cost = (SELECT CASE WHEN IFNULL(SUM(qty_remaining), 0) > 0 THEN IFNULL(SUM(qty_remaining * unit_cost), 0) / SUM(qty_remaining) ELSE unit_cost END FROM stock_batches WHERE stock_batches.item_id = warehouse_items.id AND stock_batches.account_id = warehouse_items.account_id) WHERE unit_cost = 0`)
	db.Exec(`UPDATE warehouse_items SET price = quantity * unit_cost WHERE price = 0 AND quantity > 0 AND unit_cost > 0`)
	db.Exec(`UPDATE product_recipes SET warehouse_item_id = item_id WHERE warehouse_item_id = 0 AND item_id IS NOT NULL`)
	db.Exec(`UPDATE product_recipes SET input_quantity = quantity WHERE IFNULL(input_quantity, 0) = 0`)
	db.Exec(`UPDATE product_recipes SET input_unit = (SELECT unit FROM warehouse_items WHERE warehouse_items.id = product_recipes.warehouse_item_id AND warehouse_items.account_id = product_recipes.account_id) WHERE IFNULL(input_unit, '') = ''`)
	db.Exec(`UPDATE product_recipes SET quantity = qty WHERE quantity = 0 AND qty IS NOT NULL`)

	db.Exec(`UPDATE users SET role = 'worker' WHERE role = 'workspace'`)

	// Автозаполнение email из username (если username выглядит как email)
	db.Exec(`UPDATE users SET email = username WHERE (email IS NULL OR email = '') AND username LIKE '%@%'`)
}
