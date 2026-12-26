package main

import (
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
)

// The browser extracts rows from the file. Only this endpoint writes to the
// catalog, in one transaction for the authenticated point.
type importIngredient struct {
	Name     string  `json:"name"`
	Quantity float64 `json:"quantity"`
	Unit     string  `json:"unit"`
}

type importDish struct {
	Name   string             `json:"name"`
	Price  float64            `json:"price"`
	Cost   float64            `json:"cost"`
	Recipe []importIngredient `json:"recipe"`
}

type importCategory struct {
	Name   string       `json:"name"`
	Type   string       `json:"type"`
	Dishes []importDish `json:"dishes"`
}

type importMenuRequest struct {
	DefaultType          string           `json:"defaultType"`
	CreateWarehouseItems bool             `json:"createWarehouseItems"`
	UpdatePrices         bool             `json:"updatePrices"`
	FillRecipes          bool             `json:"fillRecipes"`
	Categories           []importCategory `json:"categories"`
}

type menuImportResult struct {
	CreatedCategories     int `json:"createdCategories"`
	ExistingCategories    int `json:"existingCategories"`
	CreatedDishes         int `json:"createdDishes"`
	SkippedDishes         int `json:"skippedDishes"`
	RecipeRows            int `json:"recipeRows"`
	CreatedWarehouseItems int `json:"createdWarehouseItems"`
	UpdatedPrices         int `json:"updatedPrices"`
	FilledRecipes         int `json:"filledRecipes"`
	HiddenDishes          int `json:"hiddenDishes"`
	PendingLinks          int `json:"pendingLinks"`
}

func normalizeImportUnit(u string) string {
	u = strings.TrimSuffix(strings.ToLower(strings.TrimSpace(u)), ".")
	switch u {
	case "":
		return ""
	case "kg", "кг", "килограмм", "килограмма", "килограммов":
		return "kg"
	case "л", "l", "liter", "литр", "литра", "литров":
		return "l"
	case "gr":
		return "g"
	case "pc":
		return "pcs"
	}
	unit, _, _ := normalizeWarehouseUnit(u, 1, 0)
	return unit
}

// SQLite LOWER does not handle Cyrillic by default. Keep punctuation and
// portion sizes significant, including in ingredient names.
func importName(s string) string { return strings.Join(strings.Fields(s), " ") }
func importKey(s string) string  { return strings.ToLower(importName(s)) }

type importFolderKey struct{ kind, name string }
type importDishKey struct {
	folder importFolderKey
	name   string
}

func (req *importMenuRequest) validate() error {
	req.DefaultType = importName(req.DefaultType)
	if req.DefaultType == "" {
		req.DefaultType = "Кухня"
	}
	seen := make(map[importDishKey]importDish)
	var products, ingredients int
	for i := range req.Categories {
		cat := &req.Categories[i]
		cat.Name, cat.Type = importName(cat.Name), importName(cat.Type)
		if cat.Type == "" {
			cat.Type = req.DefaultType
		}
		if cat.Name == "" || len(cat.Dishes) == 0 {
			return fmt.Errorf("Папка №%d должна содержать название и хотя бы один товар.", i+1)
		}
		for j := range cat.Dishes {
			d := &cat.Dishes[j]
			d.Name = importName(d.Name)
			if d.Name == "" {
				return fmt.Errorf("Папка «%s», строка %d. Заполните название товара.", cat.Name, j+1)
			}
			products++
			ingredients += len(d.Recipe)
			if products > 10000 || ingredients > 100000 {
				return errors.New("За один раз можно загрузить до 10 000 товаров и 100 000 строк состава.")
			}
			if !validCashAmount(d.Price) || d.Cost < 0 || d.Cost > maxSaleCents/100.0 {
				return fmt.Errorf("«%s». Проверьте цену и себестоимость. В цене допустимо до двух знаков после запятой.", d.Name)
			}
			for k := range d.Recipe {
				ing := &d.Recipe[k]
				ing.Name, ing.Unit = importName(ing.Name), normalizeImportUnit(ing.Unit)
				if ing.Name == "" || ing.Unit == "" || ing.Quantity <= 0 || ing.Quantity > 1e12 {
					return fmt.Errorf("«%s», строка состава %d. Проверьте ингредиент, количество и единицу измерения.", d.Name, k+1)
				}
			}
			key := importDishKey{importFolderKey{importKey(cat.Type), importKey(cat.Name)}, importKey(d.Name)}
			if prev, exists := seen[key]; exists && (prev.Price != d.Price || prev.Cost != d.Cost || !slices.Equal(prev.Recipe, d.Recipe)) {
				return fmt.Errorf("«%s» в папке «%s» встречается с разными данными. Уточните названия или объёмы порций.", d.Name, cat.Name)
			}
			seen[key] = *d
		}
	}
	if products == 0 {
		return errors.New("В файле нет товаров для импорта.")
	}
	return nil
}

type importRef struct {
	id   int64
	name string
}
type importProduct struct {
	id        int64
	price     float64
	hasRecipe bool
	ambiguous bool
}
type importStock struct {
	id        int64
	unit      string
	packaging float64
	unitCost  float64
}

type menuImporter struct {
	tx      *sql.Tx
	account int
	now     string
	req     *importMenuRequest
	result  menuImportResult
	kinds   map[string]importRef
	folders map[importFolderKey]importRef
	items   map[importDishKey]importProduct
	stock   map[string]importStock
}

// Finish each query before the next write, including on single-connection
// installations. The indexes also include records created within this import.
func (m *menuImporter) each(query string, read func(*sql.Rows) error) error {
	rows, err := m.tx.Query(query, m.account)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		if err := read(rows); err != nil {
			return err
		}
	}
	return rows.Err()
}

func (m *menuImporter) load() error {
	m.kinds = make(map[string]importRef)
	m.folders = make(map[importFolderKey]importRef)
	m.items = make(map[importDishKey]importProduct)
	m.stock = make(map[string]importStock)
	if err := m.each("SELECT id, name FROM product_types WHERE account_id=? ORDER BY id", func(rows *sql.Rows) error {
		var kind importRef
		if err := rows.Scan(&kind.id, &kind.name); err != nil {
			return err
		}
		key := importKey(kind.name)
		if _, ok := m.kinds[key]; !ok {
			m.kinds[key] = kind
		}
		return nil
	}); err != nil {
		return err
	}
	if err := m.each(`SELECT c.id,c.name,t.name FROM product_categories c
		JOIN product_types t ON t.id=c.type_id AND t.account_id=c.account_id
		WHERE c.account_id=? ORDER BY c.id`, func(rows *sql.Rows) error {
		var folder importRef
		var kind string
		if err := rows.Scan(&folder.id, &folder.name, &kind); err != nil {
			return err
		}
		key := importFolderKey{importKey(kind), importKey(folder.name)}
		if _, ok := m.folders[key]; !ok {
			m.folders[key] = folder
		}
		return nil
	}); err != nil {
		return err
	}
	if err := m.each(`SELECT p.id,p.name,COALESCE(t.name,c.type,p.type,''),COALESCE(c.name,p.category,''),IFNULL(p.price,0),
		EXISTS(SELECT 1 FROM product_recipes r WHERE r.account_id=p.account_id AND r.product_id=p.id)
		FROM menu_products p
		LEFT JOIN product_categories c ON c.account_id=p.account_id AND c.id=p.category_id
		LEFT JOIN product_types t ON t.account_id=c.account_id AND t.id=c.type_id
		WHERE p.account_id=?`, func(rows *sql.Rows) error {
		var p importProduct
		var name, kind, category string
		if err := rows.Scan(&p.id, &name, &kind, &category, &p.price, &p.hasRecipe); err != nil {
			return err
		}
		key := importDishKey{importFolderKey{importKey(kind), importKey(category)}, importKey(name)}
		_, p.ambiguous = m.items[key]
		m.items[key] = p
		return nil
	}); err != nil {
		return err
	}
	return m.each(`SELECT id,name,unit,IFNULL(packaging_quantity,0),IFNULL(unit_cost,0),IFNULL(hidden,0)
		FROM warehouse_items WHERE account_id=? AND IFNULL(deleted,0)=0`, func(rows *sql.Rows) error {
		var item importStock
		var name string
		var hidden bool
		if err := rows.Scan(&item.id, &name, &item.unit, &item.packaging, &item.unitCost, &hidden); err != nil {
			return err
		}
		key := importKey(name)
		if _, repeated := m.stock[key]; repeated || hidden {
			item.id = 0 // reserved name, unsafe to choose one of the matches
		}
		m.stock[key] = item
		return nil
	})
}

func (m *menuImporter) insert(query string, args ...any) (int64, error) {
	res, err := m.tx.Exec(query, args...)
	if err != nil {
		return 0, err
	}
	return res.LastInsertId()
}

func (m *menuImporter) ensureFolder(key importFolderKey, cat importCategory) (importRef, error) {
	if folder, exists := m.folders[key]; exists {
		m.result.ExistingCategories++
		return folder, nil
	}
	kind, exists := m.kinds[key.kind]
	if !exists {
		id, err := m.insert("INSERT INTO product_types(account_id,name,created_at) VALUES(?,?,?)", m.account, cat.Type, m.now)
		if err != nil {
			return importRef{}, err
		}
		kind = importRef{id, cat.Type}
		m.kinds[key.kind] = kind
	}
	id, err := m.insert("INSERT INTO product_categories(account_id,name,type_id,type,created_at) VALUES(?,?,?,?,?)",
		m.account, cat.Name, kind.id, kind.name, m.now)
	if err != nil {
		return importRef{}, err
	}
	folder := importRef{id, cat.Name}
	m.folders[key] = folder
	m.result.CreatedCategories++
	return folder, nil
}

func (m *menuImporter) addRecipe(productID int64, ingredients []importIngredient) error {
	var cost float64
	linked := false
	for _, ing := range ingredients {
		key := importKey(ing.Name)
		unit, _, _ := normalizeWarehouseUnit(ing.Unit, ing.Quantity, 0)
		item, found := m.stock[key]
		if !found && m.req.CreateWarehouseItems {
			id, err := m.insert("INSERT INTO warehouse_items(account_id,name,unit,quantity,created_at) VALUES(?,?,?,0,?)",
				m.account, ing.Name, unit, m.now)
			if err != nil {
				return err
			}
			item = importStock{id: id, unit: unit}
			m.stock[key] = item
			m.result.CreatedWarehouseItems++
		}

		// During mass import, never infer a piece weight from a product name.
		// Retain the original quantity/unit even when the link is pending.
		quantity, note := ing.Quantity, "pending_link"
		canConvertPackage := item.packaging > 0 && item.packaging != 1 &&
			((isPieceUnit(unit) && isBaseWeightOrVolumeUnit(item.unit)) ||
				(isBaseWeightOrVolumeUnit(unit) && isPieceUnit(item.unit)))
		if item.id > 0 && (unit == item.unit || canConvertPackage) {
			var err error
			quantity, note, err = convertRecipeToStorage(m.tx, m.account, int(item.id), ing.Quantity, ing.Unit)
			if err != nil {
				return err
			}
			linked = true
			cost += quantity * item.unitCost
			if math.IsInf(cost, 0) || math.IsNaN(cost) {
				return errors.New("invalid recipe cost")
			}
		} else {
			item.id = 0
			m.result.PendingLinks++
		}

		if _, err := m.tx.Exec(`INSERT INTO product_recipes(account_id,product_id,warehouse_item_id,ingredient_name,
			quantity,input_quantity,input_unit,conversion_note) VALUES(?,?,?,?,?,?,?,?)`,
			m.account, productID, item.id, ing.Name, quantity, ing.Quantity, ing.Unit, note); err != nil {
			return err
		}
		m.result.RecipeRows++
	}
	if linked {
		_, err := m.tx.Exec("UPDATE menu_products SET cost=? WHERE id=? AND account_id=?", cost, productID, m.account)
		return err
	}
	return nil
}

func (m *menuImporter) apply(cat importCategory) error {
	key := importFolderKey{importKey(cat.Type), importKey(cat.Name)}
	folder, err := m.ensureFolder(key, cat)
	if err != nil {
		return err
	}
	for _, dish := range cat.Dishes {
		sku := importDishKey{key, importKey(dish.Name)}
		p, exists := m.items[sku]
		if !exists {
			hidden := dish.Price == 0
			p.id, err = m.insert(`INSERT INTO menu_products(account_id,category_id,name,category,type,price,cost,hidden,created_at)
				VALUES(?,?,?,?,?,?,?,?,?)`, m.account, folder.id, dish.Name, folder.name, m.kinds[key.kind].name,
				dish.Price, dish.Cost, boolToInt(hidden), m.now)
			if err != nil {
				return err
			}
			p.price = dish.Price
			m.result.CreatedDishes++
			if hidden {
				m.result.HiddenDishes++
			}
		}
		changePrice := exists && m.req.UpdatePrices && dish.Price > 0 && dish.Price != p.price
		fill := (!exists || m.req.FillRecipes) && !p.hasRecipe && len(dish.Recipe) > 0
		if p.ambiguous || (exists && !fill && !changePrice) {
			m.result.SkippedDishes++
			continue
		}
		if changePrice {
			if _, err := m.tx.Exec("UPDATE menu_products SET price=? WHERE account_id=? AND id=?", dish.Price, m.account, p.id); err != nil {
				return err
			}
			p.price = dish.Price
			m.result.UpdatedPrices++
		}
		if fill {
			if err := m.addRecipe(p.id, dish.Recipe); err != nil {
				return err
			}
			p.hasRecipe = true
			if exists {
				m.result.FilledRecipes++
			}
		}
		m.items[sku] = p
	}
	return nil
}

func importMenu(c *gin.Context) {
	if !requireManager(c) {
		return
	}
	account := accountID(c)
	if requested := requestedDataAccountID(c); requested > 0 && requested != account {
		c.JSON(http.StatusForbidden, gin.H{"error": "Выберите доступную рабочую точку."})
		return
	}

	var req importMenuRequest
	decoder := json.NewDecoder(http.MaxBytesReader(c.Writer, c.Request.Body, 16<<20))
	if decoder.Decode(&req) != nil || decoder.Decode(new(any)) != io.EOF {
		c.JSON(http.StatusBadRequest, gin.H{"error": "Проверьте данные импорта. Максимальный размер запроса 16 МБ."})
		return
	}
	if err := req.validate(); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}

	fail := func() {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "Не удалось выполнить импорт. Изменения не сохранены."})
	}
	tx, err := db.BeginTx(c.Request.Context(), nil)
	if err != nil {
		fail()
		return
	}
	defer tx.Rollback()
	m := menuImporter{tx: tx, account: account, req: &req, now: time.Now().Format(time.RFC3339)}
	if err := m.load(); err != nil {
		fail()
		return
	}
	for _, cat := range req.Categories {
		if err := m.apply(cat); err != nil {
			fail()
			return
		}
	}
	if err := tx.Commit(); err != nil {
		fail()
		return
	}
	c.JSON(http.StatusOK, m.result)
}
