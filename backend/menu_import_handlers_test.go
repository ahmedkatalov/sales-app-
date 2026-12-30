package main

import (
	"fmt"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"
)

func menuImportRouter(t *testing.T) *gin.Engine {
	t.Helper()
	r := stockRouter(t) // isolated in-memory SQLite, production schema, one connection
	wsExec(t, db, "UPDATE users SET role='branch_admin' WHERE id=11")
	r.POST("/menu/import", importMenu)
	r.POST("/sales", createSale)
	r.GET("/menu-products", getMenuProducts)
	return r
}

func postImport(t *testing.T, r *gin.Engine, body string) menuImportResult {
	t.Helper()
	var got menuImportResult
	stockRequest(t, r, "POST", "/menu/import?accountId=101", body, 200, &got)
	return got
}

func TestMenuImportPortionsAndDuplicatePolicy(t *testing.T) {
	r := menuImportRouter(t)
	wsExec(t, db, `INSERT INTO menu_products(account_id, type, category, name, price)
			VALUES (202,'Бар','Кофе','Капучино 250 мл',110)`)
	const first = `{"defaultType":"Бар", "categories":[
		{"name":"Кофе","dishes":[{"name":"Капучино 250 мл","price":270.55,"cost":38.125},
			{"name":"Капучино 350 мл","price":300},{"name":"капучино 350   МЛ","price":300}]},
		{"type":"Кухня","name":"Кофе","dishes":[{"name":"Капучино 250 мл","price":250}]}]}`
	if got := postImport(t, r, first); got != (menuImportResult{CreatedCategories: 2, CreatedDishes: 3, SkippedDishes: 1}) {
		t.Fatal(got)
	}
	if got := postImport(t, r, first); got != (menuImportResult{ExistingCategories: 2, SkippedDishes: 4}) {
		t.Fatal(got)
	}
	const update = `{"categories":[{"type":" бАР ","name":" КОФЕ ","dishes":[{"name":"КАПУЧИНО    250 мл",
		"price":299.95,"recipe":[{"name":"Молоко","quantity":170,"unit":"мл"}]}]}]}`
	if got := postImport(t, r, update); got != (menuImportResult{ExistingCategories: 1, SkippedDishes: 1}) {
		t.Fatal(got)
	}
	if wsCount(t, db, "SELECT COUNT(*) FROM menu_products WHERE price=270.55 AND cost=38.125") != 1 {
		t.Fatal("implicit update changed price or cost")
	}
	explicit := `{"updatePrices":true,"fillRecipes":true,` + update[1:]
	if got := postImport(t, r, explicit); got != (menuImportResult{ExistingCategories: 1, UpdatedPrices: 1, FilledRecipes: 1, RecipeRows: 1, PendingLinks: 1}) {
		t.Fatal(got)
	}
	ignored := strings.NewReplacer("299.95", "0", "170", "200").Replace(explicit)
	if got := postImport(t, r, ignored); got != (menuImportResult{ExistingCategories: 1, SkippedDishes: 1}) {
		t.Fatal(got)
	}
	for _, query := range []string{
		"SELECT count(*) FROM menu_products WHERE account_id=202 AND price=110",
		"SELECT count(*) FROM menu_products WHERE account_id=101 AND type='Бар' AND price=299.95 AND cost=38.125",
		"SELECT count(*) FROM menu_products WHERE account_id=101 AND type='Кухня' AND price=250",
		"SELECT count(*) FROM product_recipes WHERE ingredient_name='Молоко' AND quantity=170 AND warehouse_item_id=0",
	} {
		if wsCount(t, db, query) != 1 {
			t.Fatal(query)
		}
	}
	if wsCount(t, db, "SELECT COUNT(*) FROM product_types") != 2 {
		t.Fatal("duplicate product type")
	}
}

func TestMenuImportFIFO(t *testing.T) {
	r := menuImportRouter(t)
	seedCheckoutShift(t, 101)
	wsExec(t, db, `INSERT INTO warehouse_items(id,account_id,name,unit,quantity,unit_cost,price)
		VALUES (32,101,'Молоко','ml',1000,0.12,120),(33,101,'Зерно','g',1000,1.5,1500)`)
	wsExec(t, db, `INSERT INTO stock_batches(account_id,warehouse_item_id,quantity,remaining_quantity,purchase_price,unit_cost,created_at)
		VALUES(101,32,1000,1000,120,0.12,'2026-01-01'),(101,33,1000,1000,1500,1.5,'2026-01-01')`)
	body := `{"defaultType":"Бар","categories":[{"name":"Кофе","dishes":[
		{"name":"Латте 350 мл","price":270.55,"recipe":[
			{"name":"МОЛОКО","quantity":0.25,"unit":"л"},{"name":"Зерно","quantity":0.018,"unit":"кг"}]}]}]}`
	if got := postImport(t, r, body); got != (menuImportResult{CreatedCategories: 1, CreatedDishes: 1, RecipeRows: 2}) {
		t.Fatal(got)
	}
	var menu []MenuProduct
	stockRequest(t, r, "GET", "/menu-products", "", 200, &menu)
	if len(menu) != 1 || menu[0].Cost != 57 || menu[0].Price != 270.55 || len(menu[0].Recipe) != 2 || menu[0].Recipe[0].StorageQuantity != 250 ||
		menu[0].Recipe[0].Quantity != 0.25 || menu[0].Recipe[0].QuantityUnit != "l" || menu[0].Recipe[1].StorageQuantity != 18 {
		t.Fatalf("wrong units or cost: %+v", menu)
	}
	var sale Sale
	check := fmt.Sprintf(`{"paymentType":"cash","items":[{"productId":%d,"price":270.55,"qty":2}]}`, menu[0].ID)
	stockRequest(t, r, "POST", "/sales", check, 200, &sale)
	if sale.Total != 541.10 || sale.Items[0].Cost != 57 ||
		wsCount(t, db, "SELECT quantity FROM warehouse_items WHERE id=32") != 500 ||
		wsCount(t, db, "SELECT quantity FROM warehouse_items WHERE id=33") != 964 {
		t.Fatalf("wrong stock consumption or checkout: %+v", sale)
	}
}

func TestMenuImportUnpricedAndUnverifiedIngredients(t *testing.T) {
	r := menuImportRouter(t)
	wsExec(t, db, `INSERT INTO warehouse_items(account_id,name,unit,packaging_quantity,hidden)
		VALUES(101,'Банан','g',1,0),(101,'Мята','g',1,1),(101,'Масло','g',1,0),
			(101,'МАСЛО','g',1,0),(101,'Вода','ml',500,0),(202,'Сок','ml',1,0)`)
	const body = `{"createWarehouseItems":true,"categories":[{"name":"Десерты","dishes":[
		{"name":"Десерт","recipe":[
			{"name":"Сироп","quantity":30,"unit":"г"},{"name":"Банан","quantity":1,"unit":"шт."},
			{"name":"Мята","quantity":5,"unit":"г"},{"name":"Масло","quantity":5,"unit":"г"},
			{"name":"Вода","quantity":1,"unit":"bottle"},{"name":"Сок","quantity":0.025,"unit":"l"},
			{"name":"Сахар","quantity":0.05,"unit":"kg"}]},
		{"name":"Десерт малый","price":0,"recipe":[{"name":"саХар","quantity":5,"unit":"гр"}]}]}]}`
	if got := postImport(t, r, body); got != (menuImportResult{CreatedCategories: 1, CreatedDishes: 2, RecipeRows: 8, CreatedWarehouseItems: 2, PendingLinks: 4, HiddenDishes: 2}) {
		t.Fatal(got)
	}
	if wsCount(t, db, "SELECT COUNT(*) FROM menu_products WHERE type='Кухня' AND hidden=1") != 2 ||
		wsCount(t, db, "SELECT COUNT(*) FROM product_recipes WHERE warehouse_item_id=0 AND conversion_note='pending_link'") != 4 ||
		wsCount(t, db, "SELECT COUNT(*) FROM product_recipes WHERE ingredient_name='Вода' AND quantity=500") != 1 ||
		wsCount(t, db, `SELECT COUNT(*) FROM warehouse_items w JOIN product_recipes r ON r.warehouse_item_id=w.id
			WHERE w.account_id=101 AND w.quantity=0 AND ((w.name='Сок' AND w.unit='ml' AND r.quantity=25)
				OR (w.name='Сахар' AND w.unit='g' AND r.quantity IN (5,50)))`) != 3 {
		t.Fatal("unpriced menu visible, incorrect links or conversion")
	}
}

func TestMenuImportValidationPermissionsAndRollback(t *testing.T) {
	r := menuImportRouter(t)
	const body = `{"createWarehouseItems":true,"categories":[{"name":"Смузи","dishes":[{"name":"А","price":100},
		{"name":"Б","price":150,"recipe":[{"name":"Лёд","quantity":100,"unit":"гр"}]}]}]}`
	wsExec(t, db, "UPDATE users SET role='worker' WHERE id=11")
	stockRequest(t, r, "POST", "/menu/import", body, 403, nil)
	wsExec(t, db, "UPDATE users SET role='branch_admin' WHERE id=11")
	stockRequest(t, r, "POST", "/menu/import?accountId=202", body, 403, nil)
	for _, invalid := range []string{`{}`, body + "{}", strings.Replace(body, "150", "-1", 1), strings.Replace(body, "150", "1.005", 1),
		strings.Replace(body, "Б", "а", 1), strings.Replace(body, "гр", "горсть", 1), strings.Replace(body, "гр", "", 1),
		strings.Replace(body, `"quantity":100`, `"quantity":0`, 1), strings.Replace(body, `"Б"`, `" "`, 1)} {
		stockRequest(t, r, "POST", "/menu/import", invalid, 400, nil)
	}
	wsExec(t, db, `CREATE TRIGGER reject_recipe BEFORE INSERT ON product_recipes BEGIN SELECT RAISE(ABORT,'test'); END`)
	stockRequest(t, r, "POST", "/menu/import", body, 500, nil)
	for _, table := range []string{"menu_products", "product_categories", "product_types", "product_recipes"} {
		if wsCount(t, db, "SELECT count(*) FROM "+table) != 0 {
			t.Fatal("partial import", table)
		}
	}
	if wsCount(t, db, "SELECT count(*) FROM warehouse_items") != 1 {
		t.Fatal("partial stock import")
	}
}

func TestMenuDuplicateCleanupKeepsOccupiedFolders(t *testing.T) {
	r := menuImportRouter(t)
	r.DELETE("/product-categories/:id", deleteProductCategory)
	wsExec(t, db, "INSERT INTO product_categories(id,account_id,name) VALUES(801,101,'Кофе'),(802,101,'Кофе'),(803,202,'Кофе')")
	wsExec(t, db, "INSERT INTO menu_products(account_id,category_id,name) VALUES(101,801,'Капучино')")
	stockRequest(t, r, "DELETE", "/product-categories/801?emptyOnly=1", "", 409, nil)
	stockRequest(t, r, "DELETE", "/product-categories/802?emptyOnly=1", "", 200, nil)
	stockRequest(t, r, "DELETE", "/product-categories/803?emptyOnly=1", "", 409, nil)
	if wsCount(t, db, "SELECT COUNT(*) FROM product_categories WHERE id IN (801,802,803)") != 2 ||
		wsCount(t, db, "SELECT COUNT(*) FROM menu_products WHERE category_id=801") != 1 {
		t.Fatal("duplicate cleanup changed a non-empty or unrelated folder")
	}
}
